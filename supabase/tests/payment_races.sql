-- Regression checks for 20261214010000_payment_race_fixes.sql. Everything is rolled back.
begin;

-- reconcile_paid_pi is a trigger on the Stripe mirror, which a fresh stack does not have, so the
-- same function is attached to a throwaway table of the same shape.
create temp table race_pi (id text, status text, metadata jsonb) on commit drop;
create trigger race_pi_trg after insert on race_pi for each row execute function public.reconcile_paid_pi();

do $$
declare
  v_cook uuid := gen_random_uuid();
  v_cust uuid := gen_random_uuid();
  v_kitchen uuid; v_request uuid; v_quote uuid; v_ids uuid[] := '{}'; v_id uuid; v_n int; v_sum int;
  b public.bookings%rowtype;
begin
  set local session_replication_role = replica;  -- seed without foreign keys or gate triggers
  insert into auth.users (id, email, aud, role) values
    (v_cook, 'race-cook@example.invalid', 'authenticated', 'authenticated'),
    (v_cust, 'race-cust@example.invalid', 'authenticated', 'authenticated');
  insert into public.profiles (id, display_name) values (v_cook, 'race cook'), (v_cust, 'race customer')
    on conflict (id) do nothing;
  insert into public.kitchens (owner_id, name, slug, verification_status)
    values (v_cook, 'Race Kitchen', 'race-kitchen-' || left(v_cook::text, 8), 'verified') returning id into v_kitchen;
  for i in 1..3 loop
    insert into public.service_requests (customer_id, category, event_date)
      values (v_cust, 'cook_at_home', current_date + i) returning id into v_request;
    insert into public.quotes (request_id, kitchen_id, amount_cents, deposit_cents)
      values (v_request, v_kitchen, 10000, 3000) returning id into v_quote;
    insert into public.bookings (kitchen_id, customer_id, booking_kind, request_id, quote_id, amount_cents,
                                 deposit_cents, service_fee_cents, event_date, status)
      values (v_kitchen, v_cust, 'rfq', v_request, v_quote, 10000, 3000, 0, current_date + i, 'pending_deposit')
      returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;
  set local session_replication_role = origin;
  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);

  -- 1. money arriving for a cancelled booking is credited to nobody and stays visible to the sweep
  perform public.finalize_booking_cancel(v_ids[1], false);
  insert into race_pi values ('pi_race_1', 'succeeded', jsonb_build_object('booking_id', v_ids[1]));
  select * into b from public.bookings where id = v_ids[1];
  select count(*) into v_n from public.ledger_entries where booking_id = v_ids[1];
  if v_n <> 0 then raise exception 'REGRESSION: a cancelled booking was credited (% entries)', v_n; end if;
  if b.confirmed_at is not null or b.status <> 'cancelled' then
    raise exception 'REGRESSION: a late payment changed a cancelled booking';
  end if;

  -- 2. a normal payment still confirms and credits
  insert into race_pi values ('pi_race_2', 'succeeded', jsonb_build_object('booking_id', v_ids[2]));
  select * into b from public.bookings where id = v_ids[2];
  if b.status <> 'confirmed' or b.confirmed_at is null then raise exception 'REGRESSION: a paid booking was not confirmed'; end if;
  select sum(amount_cents) into v_sum from public.ledger_entries where booking_id = v_ids[2] and kind = 'sale';
  if v_sum is distinct from 3000 then raise exception 'REGRESSION: sale credit is %', v_sum; end if;
  perform public.finalize_booking_cancel(v_ids[2], true);
  select sum(amount_cents) into v_sum from public.ledger_entries where booking_id = v_ids[2] and kind = 'refund';
  if v_sum is distinct from -3000 then raise exception 'REGRESSION: refund entry is %', v_sum; end if;

  -- 3. refunded before the payment was ever recorded: nothing to take back, and no false alarm later
  perform public.finalize_booking_cancel(v_ids[3], true);
  select * into b from public.bookings where id = v_ids[3];
  select count(*) into v_n from public.ledger_entries where booking_id = v_ids[3];
  if v_n <> 0 then raise exception 'REGRESSION: the cook was debited for money never credited'; end if;
  if b.status <> 'refunded' or b.confirmed_at is null then raise exception 'REGRESSION: the refund was not recorded'; end if;
  insert into race_pi values ('pi_race_3', 'succeeded', jsonb_build_object('booking_id', v_ids[3]));
  select count(*) into v_n from public.ledger_entries where booking_id = v_ids[3];
  if v_n <> 0 then raise exception 'REGRESSION: a refunded booking was credited afterwards'; end if;

  raise notice 'PASS payment races';
end $$;

rollback;
