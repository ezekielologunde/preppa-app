-- A kitchen owner must not be able to cancel a paid order without a refund (20261219010000). Rolled back.
begin;

do $$
declare
  v_cook uuid := gen_random_uuid();
  v_cust uuid := gen_random_uuid();
  v_kitchen uuid; v_order uuid; r record; v_failed boolean;
begin
  set local session_replication_role = replica;
  insert into auth.users (id, email, aud, role) values
    (v_cook, 'cc-cook@example.invalid', 'authenticated', 'authenticated'),
    (v_cust, 'cc-cust@example.invalid', 'authenticated', 'authenticated');
  insert into public.kitchens (owner_id, name, slug, verification_status)
    values (v_cook, 'CC Kitchen', 'cc-kitchen-' || left(v_cook::text, 8), 'verified') returning id into v_kitchen;
  insert into public.orders (customer_id, kitchen_id, status, method, pay_status, fulfillment, subtotal_cents, service_fee_cents, total_cents, idempotency_key)
    values (v_cust, v_kitchen, 'confirmed', 'card', 'paid', 'pickup', 4000, 400, 4400, 'cc-' || v_cook::text) returning id into v_order;
  set local session_replication_role = origin;

  for r in
    select * from (values
      ('decline_order(uuid)'), ('advance_order_status(uuid,public.order_status)')
    ) as f(sig)
  loop
    assert not has_function_privilege('authenticated', 'public.' || r.sig, 'execute'), r.sig || ': signed-in users can still run it';
    assert not has_function_privilege('anon', 'public.' || r.sig, 'execute'), r.sig || ': anon can run it';
    assert has_function_privilege('service_role', 'public.' || r.sig, 'execute'), r.sig || ': service_role lost access';
  end loop;

  -- The attack itself, as the cook, the way PostgREST sets the session.
  perform set_config('request.jwt.claims', json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_failed := false;
  begin
    perform public.decline_order(v_order);
  exception when insufficient_privilege then v_failed := true; end;
  assert v_failed, 'cook could cancel a paid order through decline_order';
  v_failed := false;
  begin
    perform public.advance_order_status(v_order, 'cancelled');
  exception when insufficient_privilege then v_failed := true; end;
  assert v_failed, 'cook could cancel a paid order through advance_order_status';
  reset role;

  assert (select status from public.orders where id = v_order) = 'confirmed', 'order status changed';
  raise notice 'cook_cancel_rpcs: ok';
end $$;

rollback;
