-- Regression checks for 20261213010000_security_high_fixes.sql. Everything is rolled back.
-- Sessions are set the way PostgREST sets them today (request.jwt.claims only): setting the
-- legacy request.jwt.claim.role here would hide the very bug these checks exist for.
begin;

do $$
declare
  v_cook uuid := gen_random_uuid();
  v_cust uuid := gen_random_uuid();
  v_kitchen uuid; v_meal uuid; v_fixed uuid; v_choice uuid;
  v_sub_fixed uuid; v_sub_choice uuid; v_cyc_fixed uuid; v_cyc_choice uuid;
  v_request uuid; v_quote uuid; v_booking uuid; r record; v_n int;
  v_service text := '{"role":"service_role"}';
  v_as_cust text;
begin
  v_as_cust := json_build_object('sub', v_cust, 'role', 'authenticated')::text;

  set local session_replication_role = replica;  -- seed without foreign keys or gate triggers
  insert into auth.users (id, email, aud, role) values
    (v_cook, 'sec-cook@example.invalid', 'authenticated', 'authenticated'),
    (v_cust, 'sec-cust@example.invalid', 'authenticated', 'authenticated');
  insert into public.profiles (id, display_name, stripe_customer_id) values
    (v_cook, 'sec cook', null), (v_cust, 'sec customer', 'cus_test_sec')
    on conflict (id) do update set stripe_customer_id = excluded.stripe_customer_id;
  insert into public.kitchens (owner_id, name, slug, verification_status)
    values (v_cook, 'Sec Kitchen', 'sec-kitchen-' || left(v_cook::text, 8), 'verified') returning id into v_kitchen;
  insert into public.meals (kitchen_id, name, price_cents, slug, status, ingredients, allergens, allergen_reviewed_at)
    values (v_kitchen, 'Sec meal', 900, 'sec-meal-' || left(v_cook::text, 8), 'live', 'rice, beans', '{}', now()) returning id into v_meal;
  insert into public.plans (kitchen_id, name, price_cents, status, selection_model, meals_per_delivery, servings)
    values (v_kitchen, 'Fixed', 4000, 'active', 'fixed', 3, 1) returning id into v_fixed;
  insert into public.plans (kitchen_id, name, price_cents, status, selection_model, meals_per_delivery, servings,
                            per_meal_cents, trial_cycles, trial_price_cents)
    values (v_kitchen, 'Choice', 0, 'active', 'customer_choice', 3, 1, 900, 1, 1500) returning id into v_choice;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle, kind)
    values (v_cust, v_kitchen, v_fixed, 'active', 'weekly') returning id into v_sub_fixed;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle, kind, trial_cycles_remaining)
    values (v_cust, v_kitchen, v_choice, 'active', 'trial', 1) returning id into v_sub_choice;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status)
    values (v_sub_fixed, v_kitchen, current_date, current_date + 7, current_date + 7, current_date + 5, now() + interval '2 days', 'selection_open') returning id into v_cyc_fixed;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status)
    values (v_sub_choice, v_kitchen, current_date, current_date + 7, current_date + 7, current_date + 5, now() + interval '2 days', 'selection_open') returning id into v_cyc_choice;
  insert into public.service_requests (customer_id, category, event_date)
    values (v_cust, 'cook_at_home', current_date) returning id into v_request;
  insert into public.quotes (request_id, kitchen_id, amount_cents, deposit_cents)
    values (v_request, v_kitchen, 10000, 3000) returning id into v_quote;
  insert into public.bookings (kitchen_id, customer_id, booking_kind, request_id, quote_id, amount_cents, deposit_cents,
                               service_fee_cents, event_date, status)
    values (v_kitchen, v_cust, 'rfq', v_request, v_quote, 10000, 3000, 0, current_date, 'confirmed')
    returning id into v_booking;
  insert into public.subscription_cycle_items (cycle_id, meal_id, qty) values (v_cyc_fixed, v_meal, 1);
  set local session_replication_role = origin;

  -- 1. the server can start a balance charge
  perform set_config('request.jwt.claims', v_service, true);
  select * into r from public.reserve_balance_charge(v_booking);
  if r.balance_cents is distinct from 7000 then raise exception 'REGRESSION: the server could not reserve the booking balance'; end if;
  perform public.finalize_balance_charge(v_booking, 'pi_test_sec', true);
  if (select balance_charge_status from public.bookings where id = v_booking) <> 'paid' then
    raise exception 'REGRESSION: the server could not record the balance charge';
  end if;

  -- 2. the server can run the deletion checks, and they count lifecycle subscribers
  select * into r from public.cook_deletion_blockers(v_kitchen);
  if r.active_subscribers <> 2 then raise exception 'REGRESSION: deletion check counted % subscribers, expected 2', r.active_subscribers; end if;
  perform set_config('request.jwt.claims', v_as_cust, true);
  begin
    perform public.cook_deletion_blockers(v_kitchen);
    raise exception 'REGRESSION: a stranger can read a kitchen''s deletion checks';
  exception when insufficient_privilege then null;
  end;
  if has_function_privilege('authenticated', 'public.end_subscriptions_for_account(uuid)', 'execute') then
    raise exception 'REGRESSION: signed-in users can end another account''s subscriptions';
  end if;

  -- 3. meal choice
  begin
    perform public.select_meals(v_cyc_fixed, json_build_array(json_build_object('meal_id', v_meal, 'qty', 50))::jsonb);
    raise exception 'REGRESSION: a fixed plan accepted chosen meals';
  exception when sqlstate 'P0030' then null;
  end;
  begin
    perform public.swap_meal(v_cyc_fixed, v_meal, v_meal);
    raise exception 'REGRESSION: a fixed plan accepted a meal swap';
  exception when sqlstate 'P0030' then null;
  end;
  begin
    perform public.select_meals(v_cyc_choice, json_build_array(json_build_object('meal_id', v_meal, 'qty', 4))::jsonb);
    raise exception 'REGRESSION: a trial delivery accepted more portions than the plan includes';
  exception when sqlstate 'P0031' then null;
  end;
  perform public.select_meals(v_cyc_choice, json_build_array(json_build_object('meal_id', v_meal, 'qty', 3))::jsonb);
  select count(*) into v_n from public.subscription_cycle_items
   where cycle_id = v_cyc_choice and qty = 3 and kitchen_id = v_kitchen and unit_price_cents = 900;
  if v_n <> 1 then raise exception 'REGRESSION: a valid trial selection was not saved with kitchen and price'; end if;

  -- 2b. ending the account's plans
  perform set_config('request.jwt.claims', v_service, true);
  if public.end_subscriptions_for_account(v_cust) <> 2 then raise exception 'REGRESSION: not every subscription was ended'; end if;
  select count(*) into v_n from public.subscriptions where customer_id = v_cust and lifecycle::text <> 'cancelled';
  if v_n <> 0 then raise exception 'REGRESSION: a deleted account still has a live subscription'; end if;
  select count(*) into v_n from public.subscription_cycles where subscription_id in (v_sub_fixed, v_sub_choice) and status <> 'skipped';
  if v_n <> 0 then raise exception 'REGRESSION: an unbilled cycle is still open for a deleted account'; end if;

  raise notice 'security_high_fixes: all checks passed';
end $$;

rollback;
