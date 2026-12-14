-- Security fixes: server calls that were rejected, account deletion, and meal quantities.
-- Payout release is in the next migration.

-- 1. Quoted-booking balance. current_setting('request.jwt.claim.role') is empty on this project,
-- so the server's own call was refused and the balance was never charged. Grants are unchanged.

create or replace function public.reserve_balance_charge(p_booking_id uuid)
returns table(booking_id uuid, balance_cents int, stripe_customer_id text)
language plpgsql security definer set search_path to 'public' as $body$
declare
  v_booking public.bookings%rowtype;
  v_owner uuid;
  v_customer_stripe text;
begin
  perform pg_advisory_xact_lock(hashtext('balance_charge:' || p_booking_id::text));

  select b.* into v_booking
  from public.bookings b where b.id = p_booking_id;

  if v_booking.id is null then
    raise exception 'Booking not found.' using errcode = 'P0020';
  end if;
  select k.owner_id into v_owner from public.kitchens k where k.id = v_booking.kitchen_id;
  if auth.role() is distinct from 'service_role'
     and v_booking.customer_id is distinct from auth.uid() and v_owner is distinct from auth.uid() then
    raise exception 'Not your booking.' using errcode = '42501';
  end if;
  if v_booking.booking_kind <> 'rfq' then
    raise exception 'This booking type has no separate balance.' using errcode = 'P0023';
  end if;
  if v_booking.status not in ('confirmed', 'in_progress') then
    raise exception 'This booking is not ready to be completed.' using errcode = 'P0021';
  end if;
  if v_booking.balance_pi_id is not null or v_booking.balance_charge_status = 'paid' then
    raise exception 'Balance already charged.' using errcode = 'P0022';
  end if;
  if v_booking.balance_charge_status in ('charging', 'ambiguous') then
    raise exception 'Balance charge confirmation is already pending.' using errcode = 'P0025';
  end if;
  if coalesce(v_booking.balance_cents, 0) <= 0 then
    raise exception 'No balance owed.' using errcode = 'P0024';
  end if;

  update public.bookings
     set balance_charge_status = 'charging',
         balance_charge_ambiguous_at = null,
         balance_charge_reconcile_checked_at = null,
         balance_charge_reconcile_attempts = 0
   where id = p_booking_id;

  select p.stripe_customer_id into v_customer_stripe
  from public.profiles p where p.id = v_booking.customer_id;

  booking_id := p_booking_id;
  balance_cents := v_booking.balance_cents;
  stripe_customer_id := v_customer_stripe;
  return next;
end;
$body$;

create or replace function public.finalize_balance_charge(p_booking_id uuid, p_stripe_pi_id text, p_success boolean)
returns void language plpgsql security definer set search_path to 'public' as $body$
declare
  v_booking public.bookings%rowtype;
  v_stripe_fee int;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'finalize_balance_charge is service_role only';
  end if;

  select * into v_booking from public.bookings where id = p_booking_id for update;
  if v_booking.id is null then return; end if;

  if p_success then
    update public.bookings
       set balance_pi_id = p_stripe_pi_id,
           balance_charge_status = 'paid',
           status = 'completed',
           completed_at = coalesce(completed_at, now())
     where id = p_booking_id and balance_pi_id is null
       and balance_charge_status in ('charging', 'ambiguous');

    if found and coalesce(v_booking.balance_cents, 0) > 0
       and not exists (select 1 from public.ledger_entries where booking_id = p_booking_id and kind = 'sale' and memo like 'Balance payment%') then
      insert into public.ledger_entries (kitchen_id, booking_id, kind, amount_cents, memo)
        values (v_booking.kitchen_id, p_booking_id, 'sale', v_booking.balance_cents, 'Balance payment ' || left(p_booking_id::text, 8));
      v_stripe_fee := round(v_booking.balance_cents * 0.029)::int + 30;
      insert into public.ledger_entries (kitchen_id, booking_id, kind, amount_cents, memo)
        values (v_booking.kitchen_id, p_booking_id, 'fee', -v_stripe_fee, 'Stripe processing fee ' || left(p_booking_id::text, 8));
    end if;
  else
    update public.bookings
       set balance_charge_status = 'failed',
           status = 'completed',
           completed_at = coalesce(completed_at, now())
     where id = p_booking_id and balance_pi_id is null
       and balance_charge_status in ('charging', 'ambiguous');
  end if;
end;
$body$;


-- 2. Account deletion safety checks. The server call raised 'not your kitchen', the function
-- ignored the error, and every check passed. Subscribers are now counted by lifecycle
-- (the status column is legacy) and confirmed bookings count as open work.
create or replace function public.cook_deletion_blockers(p_kitchen_id uuid)
returns table(has_active_orders boolean, balance_cents integer, active_subscribers integer, is_suspended boolean)
language plpgsql stable security definer set search_path to 'public' as $$
declare
  v_owner uuid;
begin
  select owner_id into v_owner from kitchens where id = p_kitchen_id;
  if v_owner is null then
    raise exception 'kitchen not found' using errcode = 'P0002';
  end if;
  if auth.role() is distinct from 'service_role'
     and v_owner is distinct from auth.uid() and not public.is_admin() then
    raise exception 'not your kitchen' using errcode = '42501';
  end if;

  return query
  select
    exists (select 1 from orders o
             where o.kitchen_id = p_kitchen_id and o.status in ('confirmed','preparing','ready'))
    or exists (select 1 from bookings b
             where b.kitchen_id = p_kitchen_id and b.status in ('confirmed','in_progress')),
    coalesce((select sum(amount_cents) from ledger_entries where kitchen_id = p_kitchen_id), 0)::int,
    (select count(*)::int from subscriptions s
      where (s.kitchen_id = p_kitchen_id
             or exists (select 1 from subscription_box_items bi where bi.subscription_id = s.id and bi.kitchen_id = p_kitchen_id))
        and s.lifecycle::text not in ('draft','cancelled','completed')),
    (select verification_status = 'suspended' from kitchens where id = p_kitchen_id);
end $$;

-- A deleted account can no longer sign in to cancel, so end its plans before deleting it.
-- Cycles that were already charged are still delivered.
create or replace function public.end_subscriptions_for_account(p_user uuid)
returns integer
language plpgsql security definer set search_path to 'public' as $$
declare
  s record;
  v_count integer := 0;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'end_subscriptions_for_account is service_role only' using errcode = '42501';
  end if;

  if exists (select 1 from subscription_cycles c join subscriptions su on su.id = c.subscription_id
              where su.customer_id = p_user and c.payment_status = 'charging' for update of c) then
    raise exception 'A payment is processing.' using errcode = 'P0032';
  end if;

  for s in
    select id, lifecycle from subscriptions
     where customer_id = p_user and lifecycle::text not in ('cancelled','completed')
     for update
  loop
    update subscriptions
       set lifecycle = 'cancelled', cancel_at_cycle_end = true,
           cancellation_scheduled_at = now(), next_cycle_date = null, updated_at = now()
     where id = s.id;
    perform release_capacity('cycle', c.id) from subscription_cycles c
      where c.subscription_id = s.id and c.order_id is null
        and c.status in ('scheduled','selection_open','selection_closed');
    update subscription_cycles
       set status = 'skipped', skipped = true, payment_status = 'skipped',
           subtotal_cents = 0, service_fee_cents = 0, tax_cents = 0, total_cents = 0, updated_at = now()
     where subscription_id = s.id and order_id is null
       and status in ('scheduled','selection_open','selection_closed');
    insert into subscription_events(subscription_id, event, from_status, to_status, actor, meta)
      values (s.id, 'cancel_requested', s.lifecycle::text, 'cancelled', 'system',
              jsonb_build_object('reason', 'account_deleted'));
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;
revoke all on function public.end_subscriptions_for_account(uuid) from public, anon, authenticated;
grant execute on function public.end_subscriptions_for_account(uuid) to service_role;

-- 3. Meal choice. Fixed plans and boxes are not chosen by the customer, and a flat-price trial
-- cannot hold more portions than the plan includes. Choice plans are billed per portion.
create or replace function public.assert_meal_choice(p_cycle_id uuid)
returns void
language plpgsql security definer set search_path to 'public' as $$
declare
  r record;
  v_total bigint;
begin
  select s.kind::text as kind, p.selection_model, p.trial_price_cents,
         coalesce(s.trial_cycles_remaining, 0) as trials_left,
         coalesce(p.meals_per_delivery, 1) * coalesce(p.servings, 1) as portions
    into r
    from subscription_cycles c
    join subscriptions s on s.id = c.subscription_id
    left join plans p on p.id = s.plan_id
   where c.id = p_cycle_id;
  if r.selection_model is distinct from 'customer_choice' or r.kind = 'box' then
    raise exception 'The meals in this plan are set by the cook.' using errcode = 'P0030';
  end if;
  if r.trials_left > 0 and r.trial_price_cents is not null then
    select coalesce(sum(qty), 0) into v_total from subscription_cycle_items where cycle_id = p_cycle_id;
    if v_total > r.portions then
      raise exception 'A trial delivery holds up to % portions.', r.portions using errcode = 'P0031';
    end if;
  end if;
end $$;
revoke all on function public.assert_meal_choice(uuid) from public, anon, authenticated;

create or replace function select_meals(p_cycle_id uuid, p_items jsonb)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_sub uuid; v_kitchen uuid; rec record;
begin
  select subscription_id, kitchen_id into v_sub, v_kitchen from subscription_cycles where id = p_cycle_id for update;
  if v_sub is null then raise exception 'cycle not found'; end if;
  if not owns_subscription(v_sub) then raise exception 'not authorized'; end if;
  delete from subscription_cycle_items where cycle_id = p_cycle_id;   -- window enforced by trigger
  for rec in select (e->>'meal_id')::uuid as meal_id, coalesce((e->>'qty')::int,1) as qty
             from jsonb_array_elements(p_items) e loop
    if not exists (select 1 from meals m where m.id = rec.meal_id and m.kitchen_id = v_kitchen and m.status = 'live') then
      raise exception 'meal % not offered by this kitchen', rec.meal_id;
    end if;
    insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
      select p_cycle_id, m.id, rec.qty, v_kitchen, m.price_cents from meals m where m.id = rec.meal_id
      on conflict (cycle_id, meal_id) do update set qty = excluded.qty;
  end loop;
  perform assert_meal_choice(p_cycle_id);
  insert into subscription_events(subscription_id, cycle_id, event, actor)
    values (v_sub, p_cycle_id, 'meals_selected', 'customer');
end $$;

create or replace function swap_meal(p_cycle_id uuid, p_from_meal uuid, p_to_meal uuid)
returns void language plpgsql security definer set search_path to 'public' as $$
declare v_sub uuid; v_kitchen uuid; v_qty int;
begin
  select subscription_id, kitchen_id into v_sub, v_kitchen from subscription_cycles where id = p_cycle_id for update;
  if v_sub is null then raise exception 'cycle not found'; end if;
  if not owns_subscription(v_sub) then raise exception 'not authorized'; end if;
  if not exists (select 1 from meals m where m.id = p_to_meal and m.kitchen_id = v_kitchen and m.status = 'live') then
    raise exception 'meal % not offered by this kitchen', p_to_meal;
  end if;
  select qty into v_qty from subscription_cycle_items where cycle_id = p_cycle_id and meal_id = p_from_meal;
  if v_qty is null then raise exception 'meal % not in this cycle', p_from_meal; end if;
  delete from subscription_cycle_items where cycle_id = p_cycle_id and meal_id = p_from_meal;
  insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
    select p_cycle_id, m.id, v_qty, v_kitchen, m.price_cents from meals m where m.id = p_to_meal
    on conflict (cycle_id, meal_id) do update set qty = subscription_cycle_items.qty + excluded.qty;
  perform assert_meal_choice(p_cycle_id);
  insert into subscription_events(subscription_id, cycle_id, event, actor, meta)
    values (v_sub, p_cycle_id, 'meal_swapped', 'customer', jsonb_build_object('from', p_from_meal, 'to', p_to_meal));
end $$;
