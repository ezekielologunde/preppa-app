-- Regression checks for the 20261213 security migrations. Everything is rolled back.
-- Sessions are set the way PostgREST sets them today (request.jwt.claims only): setting the
-- legacy request.jwt.claim.role here would hide the very bug these checks exist for.
begin;

do $$
declare
  v_cook uuid := gen_random_uuid();
  v_cust uuid := gen_random_uuid();
  v_kitchen uuid; v_meal uuid; v_fixed uuid; v_choice uuid;
  v_sub_fixed uuid; v_sub_choice uuid; v_cyc_fixed uuid; v_cyc_choice uuid;
  v_request uuid; v_quote uuid; v_booking uuid; v_box uuid; r record; v_n int;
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

  -- a confirmed booking is open work; a box that names the kitchen is a subscriber
  set local session_replication_role = replica;
  insert into public.subscriptions (customer_id, lifecycle, kind) values (v_cust, 'active', 'box') returning id into v_box;
  insert into public.subscription_box_items (subscription_id, meal_id, kitchen_id, qty, unit_price_cents)
    values (v_box, v_meal, v_kitchen, 1, 900);
  set local session_replication_role = origin;
  perform set_config('request.jwt.claims', v_service, true);
  select * into r from public.cook_deletion_blockers(v_kitchen);
  if not r.has_active_orders then raise exception 'REGRESSION: a confirmed booking does not block deletion'; end if;
  if r.active_subscribers <> 3 then raise exception 'REGRESSION: a box customer is not counted (%, expected 3)', r.active_subscribers; end if;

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
  if r.active_subscribers <> 3 then raise exception 'REGRESSION: deletion check counted % subscribers, expected 3', r.active_subscribers; end if;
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
  update public.subscription_cycles set payment_status = 'charging' where id = v_cyc_fixed;
  begin
    perform public.end_subscriptions_for_account(v_cust);
    raise exception 'REGRESSION: plans were ended while a charge was in flight';
  exception when sqlstate 'P0032' then null;
  end;
  update public.subscription_cycles set payment_status = 'pending' where id = v_cyc_fixed;
  if public.end_subscriptions_for_account(v_cust) <> 3 then raise exception 'REGRESSION: not every subscription was ended'; end if;
  select count(*) into v_n from public.subscriptions where customer_id = v_cust and lifecycle::text <> 'cancelled';
  if v_n <> 0 then raise exception 'REGRESSION: a deleted account still has a live subscription'; end if;
  select count(*) into v_n from public.subscription_cycles where subscription_id in (v_sub_fixed, v_sub_choice) and status <> 'skipped';
  if v_n <> 0 then raise exception 'REGRESSION: an unbilled cycle is still open for a deleted account'; end if;

  raise notice 'security_high_fixes: all checks passed';
end $$;

-- Payout release (20261213020000): only work completed more than 48 hours ago can be cashed out.
do $$
declare
  v_cook uuid := gen_random_uuid();
  v_cust uuid := gen_random_uuid();
  v_kitchen uuid; v_order uuid; v_session uuid; v_exp uuid; r record; v_n int; i int;
  -- released, completed an hour ago, never completed, released but refunded
  v_amounts int[] := array[5000, 3000, 2000, 1000];
  v_status text[] := array['completed', 'completed', 'confirmed', 'confirmed'];
  v_age interval[] := array[interval '3 days', interval '1 hour', interval '3 days', interval '3 days'];
begin
  set local session_replication_role = replica;
  insert into auth.users (id, email, aud, role) values
    (v_cook, 'pay-cook@example.invalid', 'authenticated', 'authenticated'),
    (v_cust, 'pay-cust@example.invalid', 'authenticated', 'authenticated');
  insert into public.profiles (id, display_name) values (v_cook, 'pay cook'), (v_cust, 'pay customer') on conflict (id) do nothing;
  insert into public.kitchens (owner_id, name, slug, verification_status)
    values (v_cook, 'Pay Kitchen', 'pay-kitchen-' || left(v_cook::text, 8), 'verified') returning id into v_kitchen;
  insert into public.stripe_accounts (kitchen_id, stripe_account_id, payouts_enabled, auto_payout_enabled, auto_payout_min_cents)
    values (v_kitchen, 'acct_test_sec', true, true, 2000);
  for i in 1..4 loop
    insert into public.orders (customer_id, kitchen_id, method, subtotal_cents, total_cents, idempotency_key, status, updated_at)
      values (v_cust, v_kitchen, 'card', v_amounts[i], v_amounts[i], gen_random_uuid()::text,
              v_status[i]::order_status, now() - v_age[i])
      returning id into v_order;
    insert into public.ledger_entries (kitchen_id, order_id, kind, amount_cents) values (v_kitchen, v_order, 'sale', v_amounts[i]);
    if i = 4 then  -- refunded, with the fee left against the cook
      insert into public.ledger_entries (kitchen_id, order_id, kind, amount_cents)
        values (v_kitchen, v_order, 'refund', -1000), (v_kitchen, v_order, 'fee', -200);
    end if;
  end loop;
  set local session_replication_role = origin;

  -- balance 5000 + 3000 + 2000 - 200 = 9800; held 3000 + 2000; the refunded order's -200 frees nothing
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  select * into r from public.my_payout_summary(v_kitchen);
  if r.available_cents <> 4800 then raise exception 'REGRESSION: the money screen offers %, expected 4800', r.available_cents; end if;
  select * into r from public.kitchen_dashboard_summary();
  if r.available_cents <> 4800 then raise exception 'REGRESSION: the hub offers %, expected 4800', r.available_cents; end if;
  if has_function_privilege('authenticated', 'public.kitchen_held_cents(uuid)', 'execute') then
    raise exception 'REGRESSION: signed-in users can call kitchen_held_cents';
  end if;
  begin
    select * into r from public.reserve_payout(v_kitchen);
    if r.amount_cents <> 4800 then raise exception 'REGRESSION: cash out paid %, expected 4800', r.amount_cents; end if;
    raise exception 'undo' using errcode = 'P0099';
  exception when sqlstate 'P0099' then null;
  end;

  perform set_config('request.jwt.claims', '{"role":"service_role"}', true);
  select c.amount_cents into v_n from public.claim_auto_payouts(200) c where c.kitchen_id = v_kitchen;
  if v_n is distinct from 4800 then raise exception 'REGRESSION: the weekly payout claimed %, expected 4800', v_n; end if;

  if public.funds_released(true, now() - interval '47 hours') or not public.funds_released(true, now() - interval '49 hours')
     or public.funds_released(true, null) or public.funds_released(false, now() - interval '9 days') then
    raise exception 'REGRESSION: the 48-hour release rule changed';
  end if;

  -- cancelled booking money is released 48 hours after the cancellation
  set local session_replication_role = replica;
  insert into public.experiences (kitchen_id, title) values (v_kitchen, 'Sec class') returning id into v_exp;
  insert into public.experience_sessions (experience_id, kitchen_id, starts_at, duration_min, capacity, status)
    values (v_exp, v_kitchen, now() - interval '5 days', 120, 8, 'open') returning id into v_session;
  insert into public.bookings (kitchen_id, customer_id, booking_kind, experience_id, session_id, guests, amount_cents,
                               deposit_cents, service_fee_cents, event_date, status, cancelled_at)
    values (v_kitchen, v_cust, 'experience', v_exp, v_session, 2, 700, 700, 0, current_date - 9,
            'cancelled', now() - interval '3 days') returning id into v_order;
  insert into public.ledger_entries (kitchen_id, booking_id, kind, amount_cents) values (v_kitchen, v_order, 'sale', 700);
  if public.kitchen_held_cents(v_kitchen) <> 5000 then raise exception 'REGRESSION: a cancellation fee is held forever'; end if;

  -- a finished experience is completed by the job
  update public.bookings set status = 'confirmed', cancelled_at = null where id = v_order;
  set local session_replication_role = origin;
  perform public.complete_past_experiences();
  if (select status from public.bookings where id = v_order) <> 'completed' then
    raise exception 'REGRESSION: a past experience was not completed';
  end if;
  if public.kitchen_held_cents(v_kitchen) <> 5000 then raise exception 'REGRESSION: a long-finished experience is still held'; end if;

  -- a plan order cannot be completed before its delivery date
  set local session_replication_role = replica;
  insert into public.subscription_cycles (subscription_id, kitchen_id, order_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status)
    select gen_random_uuid(), v_kitchen, o.id, current_date, current_date + 7, current_date + 7, current_date, now(), 'order_created'
      from public.orders o where o.kitchen_id = v_kitchen and o.status = 'confirmed' limit 1
    returning order_id into v_order;
  set local session_replication_role = origin;
  begin
    update public.orders set status = 'completed' where id = v_order;
    raise exception 'REGRESSION: a plan order was completed before delivery';
  exception when sqlstate 'P0033' then null;
  end;

  raise notice 'payout release: all checks passed';
end $$;

rollback;
