-- A customer must be able to skip a plan delivery while the kitchen has spare capacity, and only deliveries
-- skipped for lack of capacity may be reopened (20261219020000). Rolled back.
begin;

do $$
declare
  v_cook uuid := gen_random_uuid();
  v_a uuid := gen_random_uuid(); v_b uuid := gen_random_uuid(); v_c uuid := gen_random_uuid(); v_d uuid := gen_random_uuid(); v_e uuid := gen_random_uuid();
  v_kitchen uuid; v_meal uuid; v_plan uuid;
  v_sub_a uuid; v_sub_b uuid; v_sub_c uuid; v_sub_d uuid; v_sub_e uuid;
  v_cy_a uuid; v_cy_b uuid; v_cy_c uuid; v_cy_d uuid; v_cy_e uuid;
  v_date date := current_date + 8;
  v_prev text; v_status text; v_items int;
begin
  set local session_replication_role = replica;
  insert into auth.users (id, email, aud, role) values
    (v_cook, 'sp-cook@example.invalid', 'authenticated', 'authenticated'),
    (v_a, 'sp-a@example.invalid', 'authenticated', 'authenticated'),
    (v_b, 'sp-b@example.invalid', 'authenticated', 'authenticated'),
    (v_c, 'sp-c@example.invalid', 'authenticated', 'authenticated'),
    (v_d, 'sp-d@example.invalid', 'authenticated', 'authenticated'),
    (v_e, 'sp-e@example.invalid', 'authenticated', 'authenticated');
  insert into public.kitchens (owner_id, name, slug, verification_status)
    values (v_cook, 'SP Kitchen', 'sp-kitchen-' || left(v_cook::text, 8), 'verified') returning id into v_kitchen;
  insert into public.cook_agreement_acceptances (kitchen_id, user_id, version)
    values (v_kitchen, v_cook, public.current_cook_agreement_version());
  insert into public.meals (kitchen_id, name, price_cents, status, slug, ingredients, allergens, allergen_reviewed_at)
    values (v_kitchen, 'SP meal', 2000, 'live', 'sp-meal-' || left(v_cook::text, 8), 'rice, tomato', '{}', now()) returning id into v_meal;
  insert into public.plans (kitchen_id, name, price_cents, status, selection_model, meals_per_delivery, servings)
    values (v_kitchen, 'SP plan', 4000, 'active', 'fixed', 2, 1) returning id into v_plan;
  insert into public.plan_items (plan_id, meal_id, qty) values (v_plan, v_meal, 2);
  insert into public.kitchen_capacity (kitchen_id, delivery_day, max_portions_per_day) values (v_kitchen, '', 2);

  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle) values (v_a, v_kitchen, v_plan, 'active') returning id into v_sub_a;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle) values (v_b, v_kitchen, v_plan, 'active') returning id into v_sub_b;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle) values (v_c, v_kitchen, v_plan, 'active') returning id into v_sub_c;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle) values (v_d, v_kitchen, v_plan, 'active') returning id into v_sub_d;

  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status)
    values (v_sub_a, v_kitchen, v_date, v_date + 6, v_date, v_date - 3, now() + interval '3 days', 'selection_open') returning id into v_cy_a;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status, skipped, payment_status)
    values (v_sub_b, v_kitchen, v_date, v_date + 6, v_date, v_date - 3, now() + interval '3 days', 'skipped', true, 'skipped') returning id into v_cy_b;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status, skipped, payment_status)
    values (v_sub_c, v_kitchen, v_date, v_date + 6, v_date, v_date - 3, now() + interval '3 days', 'skipped', true, 'skipped') returning id into v_cy_c;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle) values (v_e, v_kitchen, v_plan, 'active') returning id into v_sub_e;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status, skipped, payment_status)
    values (v_sub_e, v_kitchen, v_date, v_date + 6, v_date, v_date - 3, now() + interval '3 days', 'skipped', true, 'skipped') returning id into v_cy_e;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status, skipped, payment_status)
    values (v_sub_d, v_kitchen, v_date, v_date + 6, v_date, v_date - 3, now() + interval '3 days', 'skipped', true, 'skipped') returning id into v_cy_d;
  -- A holds the only capacity; B waited for capacity; C skipped on their own; D's kitchen was unverified.
  insert into public.capacity_reservations (kitchen_id, delivery_date, source, source_id, portions) values (v_kitchen, v_date, 'cycle', v_cy_a, 2);
  insert into public.subscription_events (subscription_id, cycle_id, event, to_status, actor) values
    (v_sub_b, v_cy_b, 'capacity_full', 'skipped', 'system'),
    (v_sub_c, v_cy_c, 'cycle_skipped', 'skipped', 'customer'),
    (v_sub_d, v_cy_d, 'kitchen_unverified', 'skipped', 'system'),
    (v_sub_e, v_cy_e, 'cook_agreement_missing', 'skipped', 'system');
  set local session_replication_role = origin;

  -- The customer skips, the way PostgREST sets the session. Before the fix this raised "not open for selection".
  perform set_config('request.jwt.claims', json_build_object('sub', v_a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform public.skip_cycle(v_cy_a);
  reset role;

  select status::text into v_status from public.subscription_cycles where id = v_cy_a;
  assert v_status = 'skipped', 'the customer skip did not stick: ' || v_status;
  select status::text into v_status from public.subscription_cycles where id = v_cy_b;
  select count(*) into v_items from public.subscription_cycle_items where cycle_id = v_cy_b;
  assert v_status = 'selection_open' and v_items > 0, 'the waitlisted customer was not moved in: ' || v_status || ', items ' || v_items;
  select status::text into v_status from public.subscription_cycles where id = v_cy_c;
  assert v_status = 'skipped', 'a customer''s own skip was reopened: ' || v_status;
  select status::text into v_status from public.subscription_cycles where id = v_cy_d;
  assert v_status = 'skipped', 'a skip for an unverified kitchen was reopened: ' || v_status;

  -- E was skipped because the cook had not accepted the Cook Agreement: with room it reopens (as before).
  update public.capacity_reservations set released = true where source_id = v_cy_b;
  perform public.promote_waitlisted_cycles(v_kitchen, v_date);
  select status::text into v_status from public.subscription_cycles where id = v_cy_e;
  assert v_status = 'selection_open', 'a delivery skipped for the Cook Agreement was not reopened: ' || v_status;

  -- Room free again and nobody waitlisted: the customer skips must still stay skipped.
  update public.capacity_reservations set released = true where kitchen_id = v_kitchen;
  perform public.promote_waitlisted_cycles(v_kitchen, v_date);
  update public.capacity_reservations set released = true where kitchen_id = v_kitchen;
  perform public.promote_waitlisted_cycles(v_kitchen, v_date);
  select count(*) into v_items from public.subscription_cycles where id in (v_cy_c, v_cy_d) and status = 'skipped';
  assert v_items = 2, 'a release reopened a deliberate skip';

  -- The system-write switch goes back to what the caller had.
  perform set_config('app.system_write', '', true);
  perform public.promote_waitlisted_cycles(v_kitchen, v_date);
  assert coalesce(current_setting('app.system_write', true), '') = '', 'the switch was left on';
  perform set_config('app.system_write', 'on', true);
  perform public.promote_waitlisted_cycles(v_kitchen, v_date);
  assert current_setting('app.system_write', true) = 'on', 'a caller that had the switch on lost it';

  assert not has_function_privilege('authenticated', 'public.promote_waitlisted_cycles(uuid,date)', 'execute'), 'signed-in users can run promote directly';
  assert not has_function_privilege('anon', 'public.promote_waitlisted_cycles(uuid,date)', 'execute'), 'anon can run promote directly';
end $$;

rollback;
