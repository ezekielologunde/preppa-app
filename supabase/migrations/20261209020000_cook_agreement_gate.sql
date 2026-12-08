-- Gate new sales on the Cook Agreement (needs 20261209010000_cook_agreement_record.sql).
--
-- Order of release:
-- 1. The app's accept screen (app/hub/agreement.tsx and the My Hub banner) must be live before this
--    migration is applied: from the moment it runs, every cook without an acceptance is refused new
--    sales and is told to accept in My Hub.
-- 2. Apply this migration. At apply time it notifies the owner of every verified kitchen without a
--    current acceptance (notify_cooks_to_accept_cook_agreement() at the end of this file), naming the
--    earliest selection deadline of that kitchen's open cycles where there is one.
-- 3. Deploy the edge functions changed on this branch after it: subscribe-plan, subscribe-box,
--    create-order, accept-quote-and-deposit, submit-quote and fulfill-plan-request.
--
-- No new money may start for a kitchen whose owner has not accepted the agreement version in force
-- now. Nothing is paused or rewritten: everything returns as soon as the cook accepts. Existing
-- cooks have no acceptance rows, so this blocks them until they accept; that is intended.
--
-- Where the refusal happens, and why it is before any charge:
-- * is_kitchen_orderable(): meals leave the buyer-facing meals policy; subscribe-plan and
--   subscribe-box refuse before their first Stripe call; create_experience_booking() refuses before
--   it inserts the booking, which book-experience needs before it creates a PaymentIntent.
--   is_kitchen_orderable_ignoring_agreement() is the same test without the agreement. A retry of
--   work already created is checked with it alone, so create_experience_booking() and subscribe-plan
--   return the customer's existing booking or active subscription and refuse only new ones.
-- * orders, BEFORE INSERT of an order that is not already paid: create-order inserts the order
--   before it creates the PaymentIntent. Paid inserts (reconcile_paid_pi, reconcile_invoice record
--   money already taken) are never checked.
-- * quotes, BEFORE INSERT of a pending quote, and BEFORE UPDATE that makes a quote pending or changes
--   its amount or deposit. submit-quote upserts, and an upsert runs the BEFORE INSERT trigger even
--   when the quote already exists, so submit-quote refuses every send, including re-sending an
--   unchanged pending quote. Quotes cost nothing; accepting one is gated below.
-- * accept_quote(): before the booking row; accept-quote-and-deposit creates the deposit
--   PaymentIntent only after it returns. A retry that reuses an existing booking is not refused.
-- * subscriptions, BEFORE INSERT with a kitchen: subscribe-plan, after its card setup calls (no
--   charge) and before the first cycle exists.
-- * service_requests, fulfilled_plan_id set or changed: fulfill-plan-request.
-- * advance_cycles(): a new cycle opens as usual and the cook is told early, so a cook who accepts
--   before the selection deadline keeps that delivery. At the selection deadline, the last step
--   before the charge worker bills a cycle, a plan cycle is skipped and a box drops that kitchen's
--   items and releases its capacity; a box left with no items is skipped. Customer and cook are
--   told; nothing is charged. promote_waitlisted_cycles() does not reopen a skipped cycle for such
--   a kitchen, nor for any kitchen once the cycle's selection deadline has passed (the customer was
--   told they were not charged for it).
--
-- Never refused: orders, bookings and cycles already created or charged (including closed cycles
-- awaiting the charge worker and balance charges on accepted bookings), status changes, refunds,
-- cancellations, payouts and messages. None of those paths is touched here.
--
-- Every refusal carries the token cook_agreement_required in its message (SQLSTATE P0016).

-- The orderable test as it stood before this migration (verified, open, payouts enabled).
create or replace function public.is_kitchen_orderable_ignoring_agreement(kid uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1 from kitchens k
    join stripe_accounts sa on sa.kitchen_id = k.id
    where k.id = kid
      and k.verification_status = 'verified'
      and k.availability = 'open'
      and sa.payouts_enabled = true
  );
$function$;

revoke all on function public.is_kitchen_orderable_ignoring_agreement(uuid) from public, anon, authenticated;
grant execute on function public.is_kitchen_orderable_ignoring_agreement(uuid) to service_role;

create or replace function public.is_kitchen_orderable(kid uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select public.is_kitchen_orderable_ignoring_agreement(kid)
     and public.has_current_cook_agreement(kid);
$function$;

create or replace function public.require_cook_agreement_for_new_sale()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_kitchen uuid;
begin
  if tg_table_name = 'orders' then
    -- trigger WHEN: insert of an order that is not already paid
    v_kitchen := new.kitchen_id;
  elsif tg_table_name = 'subscriptions' then
    -- trigger WHEN: insert with a kitchen (plan subscriptions; a box has none, its cycles are gated)
    v_kitchen := new.kitchen_id;
  elsif tg_table_name = 'quotes' then
    -- trigger WHEN: the row is pending afterwards. Every INSERT is checked, including an upsert
    -- (INSERT ... ON CONFLICT DO UPDATE) that lands on an existing quote: submit-quote upserts, so
    -- re-sending an unchanged pending quote is refused too. Only a plain UPDATE that keeps the
    -- kitchen and price of a pending quote passes.
    if tg_op = 'UPDATE'
       and old.status = 'pending'
       and old.kitchen_id is not distinct from new.kitchen_id
       and old.amount_cents is not distinct from new.amount_cents
       and old.deposit_cents is not distinct from new.deposit_cents then
      return new;
    end if;
    v_kitchen := new.kitchen_id;
  elsif tg_table_name = 'service_requests' then
    -- trigger WHEN: fulfilled_plan_id is set afterwards
    if tg_op = 'UPDATE' and old.fulfilled_plan_id is not distinct from new.fulfilled_plan_id then
      return new;
    end if;
    select p.kitchen_id into v_kitchen from plans p where p.id = new.fulfilled_plan_id;
  else
    raise exception 'require_cook_agreement_for_new_sale: unexpected table %', tg_table_name;
  end if;

  if v_kitchen is not null and not public.has_current_cook_agreement(v_kitchen) then
    raise exception 'cook_agreement_required: this cook must accept the current Cook Agreement before taking new sales'
      using errcode = 'P0016';
  end if;
  return new;
end $function$;

revoke all on function public.require_cook_agreement_for_new_sale() from public, anon, authenticated;

create trigger orders_require_cook_agreement
  before insert on public.orders
  for each row when (new.pay_status is distinct from 'paid')
  execute function public.require_cook_agreement_for_new_sale();

create trigger quotes_require_cook_agreement
  before insert or update on public.quotes
  for each row when (new.status = 'pending')
  execute function public.require_cook_agreement_for_new_sale();

create trigger subscriptions_require_cook_agreement
  before insert on public.subscriptions
  for each row when (new.kitchen_id is not null)
  execute function public.require_cook_agreement_for_new_sale();

create trigger service_requests_require_cook_agreement
  before insert or update of fulfilled_plan_id on public.service_requests
  for each row when (new.fulfilled_plan_id is not null)
  execute function public.require_cook_agreement_for_new_sale();

-- accept_quote: unchanged from 20260808213511 except for the agreement check.
CREATE OR REPLACE FUNCTION public.accept_quote(p_quote_id uuid)
 RETURNS TABLE(booking_id uuid, out_request_id uuid, out_kitchen_id uuid, amount_cents integer, deposit_cents integer, service_fee_cents integer, event_date date, address_text text, lat double precision, lng double precision, reused boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_quote record;
  v_request record;
  v_idem text;
  v_existing record;
  v_booking_id uuid;
  v_service_fee integer;
  v_deposit integer;
  v_total integer;
  v_is_member boolean;
  v_kitchen_status verification_status;
begin
  select quotes.id, quotes.request_id, quotes.kitchen_id, quotes.amount_cents, quotes.deposit_cents, quotes.status
    into v_quote from quotes where quotes.id = p_quote_id;
  if v_quote.id is null then
    raise exception 'Quote not found.' using errcode = 'P0010';
  end if;

  select service_requests.id, service_requests.customer_id, service_requests.event_date,
         service_requests.address_text, service_requests.lat, service_requests.lng
    into v_request from service_requests where service_requests.id = v_quote.request_id;
  if v_request.id is null or v_request.customer_id is distinct from auth.uid() then
    raise exception 'Not your request.' using errcode = '42501';
  end if;

  v_idem := 'bk_' || p_quote_id::text;

  select bookings.id, bookings.amount_cents, bookings.deposit_cents, bookings.service_fee_cents,
         bookings.request_id, bookings.kitchen_id, bookings.event_date, bookings.address_text,
         bookings.lat, bookings.lng
    into v_existing from bookings where bookings.idempotency_key = v_idem;
  if v_existing.id is not null then
    booking_id := v_existing.id; out_request_id := v_existing.request_id; out_kitchen_id := v_existing.kitchen_id;
    amount_cents := v_existing.amount_cents; deposit_cents := v_existing.deposit_cents;
    service_fee_cents := v_existing.service_fee_cents; event_date := v_existing.event_date;
    address_text := v_existing.address_text; lat := v_existing.lat; lng := v_existing.lng;
    reused := true;
    return next;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtext('accept_quote:' || v_quote.request_id::text));

  select status into v_quote.status from quotes where id = p_quote_id;
  if v_quote.status <> 'pending' then
    raise exception 'This quote can no longer be accepted.' using errcode = 'P0011';
  end if;

  if exists (
    select 1 from bookings b
    where b.request_id = v_quote.request_id and b.booking_kind = 'rfq' and b.status <> 'cancelled'
  ) then
    raise exception 'This request already has an active booking.' using errcode = 'P0012';
  end if;

  select verification_status into v_kitchen_status from kitchens where id = v_quote.kitchen_id;
  if v_kitchen_status is distinct from 'verified' then
    raise exception 'This cook is not accepting bookings right now.' using errcode = 'P0015';
  end if;

  if not public.kitchen_payouts_enabled(v_quote.kitchen_id) then
    raise exception 'This cook has not finished payout setup yet.' using errcode = 'P0013';
  end if;

  -- New quoted work needs the cook's acceptance of the current Cook Agreement. This runs before the
  -- booking row exists and before accept-quote-and-deposit creates any PaymentIntent.
  if not public.has_current_cook_agreement(v_quote.kitchen_id) then
    raise exception 'cook_agreement_required: this cook must accept the current Cook Agreement before taking new bookings'
      using errcode = 'P0016';
  end if;

  select public.is_prepplus_member(auth.uid()) into v_is_member;
  v_service_fee := round(v_quote.amount_cents * (case when v_is_member then 0 else 1500 end) / 10000.0);
  v_deposit := v_quote.deposit_cents + v_service_fee;
  v_total := v_quote.amount_cents + v_service_fee;

  insert into bookings (
    request_id, quote_id, kitchen_id, customer_id, amount_cents, deposit_cents, service_fee_cents,
    status, booking_kind, event_date, idempotency_key, address_text, lat, lng
  ) values (
    v_quote.request_id, p_quote_id, v_quote.kitchen_id, auth.uid(), v_total, v_deposit, v_service_fee,
    'pending_deposit', 'rfq', v_request.event_date, v_idem, v_request.address_text, v_request.lat, v_request.lng
  ) returning id into v_booking_id;

  update quotes set status = 'accepted' where id = p_quote_id;
  update quotes set status = 'expired' where request_id = v_quote.request_id and id <> p_quote_id and status = 'pending';

  booking_id := v_booking_id; out_request_id := v_quote.request_id; out_kitchen_id := v_quote.kitchen_id;
  amount_cents := v_total; deposit_cents := v_deposit; service_fee_cents := v_service_fee;
  event_date := v_request.event_date; address_text := v_request.address_text; lat := v_request.lat; lng := v_request.lng;
  reused := false;
  return next;
end;
$function$;

revoke all on function public.accept_quote(uuid) from public, anon;
grant execute on function public.accept_quote(uuid) to authenticated;

-- create_experience_booking: unchanged from 20260925187000 except that the agreement is checked after
-- the reuse of the customer's active booking, so a retry after a lost payment response still gets
-- its booking back. The other orderable conditions are checked first, exactly as before.
create or replace function public.create_experience_booking(p_experience uuid, p_session uuid, p_guests integer)
returns jsonb language plpgsql security definer set search_path to 'public' as $body$
declare v_cust uuid := auth.uid(); e experiences; s experience_sessions; v_used int; v_amount int; v_fee int; v_hold int; v_bid uuid; v_existing bookings;
begin
  if v_cust is null then raise exception 'auth required'; end if;
  select * into e from experiences where id = p_experience;
  if e.id is null or e.status <> 'published' then raise exception 'experience not available'; end if;
  if not public.is_kitchen_orderable_ignoring_agreement(e.kitchen_id) then raise exception 'This kitchen is not taking bookings right now.'; end if;
  select * into s from experience_sessions where id = p_session for update;
  if s.id is null or s.experience_id <> p_experience then raise exception 'session not found'; end if;
  if s.status <> 'open' then raise exception 'session not open'; end if;
  if s.starts_at <= now() then raise exception 'session already started'; end if;
  if s.capacity is null or s.capacity < 1 then raise exception 'bad capacity'; end if;
  if p_guests < e.min_guests or p_guests > e.max_guests then raise exception 'guests out of range'; end if;
  if e.price_model = 'flat' then
    if e.price_cents is null then raise exception 'flat experience missing price'; end if;
    if p_guests > s.capacity then raise exception 'party exceeds capacity'; end if;
    v_amount := e.price_cents; v_hold := s.capacity;
  else
    if e.per_person_cents is null then raise exception 'experience missing price'; end if;
    v_amount := e.per_person_cents * p_guests; v_hold := p_guests;
  end if;
  v_fee := round(v_amount * coalesce(e.service_fee_bps, 1500) / 10000.0)::int;
  select * into v_existing from bookings
   where customer_id = v_cust and session_id = p_session
     and status in ('pending_deposit','confirmed','in_progress','completed')
   order by created_at desc limit 1;
  if v_existing.id is not null then
    -- The first attempt's amount and seat hold are immutable. Its Stripe idempotency key is
    -- booking-scoped, so changing guests here would make the saved booking disagree with the
    -- PaymentIntent that a retry must recover.
    return jsonb_build_object('bookingId',v_existing.id,'amountCents',v_existing.amount_cents,'deduped',true,
      'alreadyPaid',v_existing.status in ('confirmed','in_progress','completed'));
  end if;
  -- A new booking needs the cook's acceptance of the current Cook Agreement.
  if not public.has_current_cook_agreement(e.kitchen_id) then raise exception 'This kitchen is not taking bookings right now.'; end if;
  select coalesce(sum(r.guests),0) into v_used
    from experience_seat_reservations r join bookings b on b.id=r.booking_id
   where r.session_id=p_session and r.released_at is null
     and (b.status in ('confirmed','in_progress','completed') or (b.status='pending_deposit' and r.created_at>now()-interval '15 minutes'));
  if v_used+v_hold>s.capacity then return jsonb_build_object('full',true); end if;
  insert into bookings(kitchen_id,customer_id,booking_kind,experience_id,session_id,guests,amount_cents,deposit_cents,service_fee_cents,event_date,status,idempotency_key)
    values(e.kitchen_id,v_cust,'experience',p_experience,p_session,p_guests,v_amount,v_amount,v_fee,s.starts_at::date,'pending_deposit','exp_'||replace(gen_random_uuid()::text,'-',''))
    returning id into v_bid;
  insert into experience_seat_reservations(session_id,booking_id,guests) values(p_session,v_bid,v_hold);
  return jsonb_build_object('bookingId',v_bid,'amountCents',v_amount,'alreadyPaid',false);
end $body$;

-- advance_cycles: unchanged from 20260925183000 except for the agreement notices when a cycle opens
-- and the agreement checks at closeout.
CREATE OR REPLACE FUNCTION public.advance_cycles()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  s record; pl record; c record;
  v_delivery date; v_deadline timestamptz; v_cycle uuid; v_res uuid; v_portions int;
  v_subtotal int; v_fee int; v_tax int; v_total int; v_qty int; v_disc int; v_k uuid;
  v_member boolean; v_week_idx int; v_verified boolean; v_dropped boolean;
begin
  perform set_config('app.system_write', 'on', true);

  update subscription_cycles
     set payment_status='pending', updated_at=now()
   where payment_status='charging' and stripe_payment_intent_id is null
     and last_payment_error is distinct from 'ambiguous_stripe_outcome'
     and updated_at < now() - interval '15 minutes';

  update subscriptions
     set lifecycle='active', paused_cycles_remaining=null, pause_until=null,
         next_cycle_date=greatest(coalesce(next_cycle_date,current_date),current_date), updated_at=now()
   where lifecycle='paused' and pause_until is not null and pause_until <= current_date;

  -- (2) materialize next cycle
  for s in
    select sub.* from subscriptions sub
    where sub.lifecycle='active' and sub.next_cycle_date is not null
      and sub.next_cycle_date <= current_date + 10
      and not exists (select 1 from subscription_cycles c2 where c2.subscription_id=sub.id
                      and c2.status in ('scheduled','selection_open','selection_closed','charged'))
  loop
    v_delivery := s.next_cycle_date;

    if s.kind = 'box' then
      v_deadline := (v_delivery::timestamp - make_interval(hours => 48));
      insert into subscription_cycles(subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date,
          billing_date, selection_deadline, status, is_box)
        values(s.id, null, v_delivery, v_delivery + (7*coalesce(s.cadence_weeks,1) - 1),
               v_delivery, v_deadline::date, v_deadline, 'selection_open', true)
        on conflict (subscription_id, cycle_start) do nothing returning id into v_cycle;
      if v_cycle is null then continue; end if;
      -- snapshot the standing box selection onto the cycle (fresh kitchen_id + price from meals)
      insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
        select v_cycle, bi.meal_id, bi.qty, m.kitchen_id, m.price_cents
        from subscription_box_items bi join meals m on m.id=bi.meal_id
        where bi.subscription_id = s.id
        on conflict (cycle_id, meal_id) do nothing;
      -- reserve capacity per kitchen; drop any full OR no-longer-verified kitchen's items
      -- (drop-and-reprice) -- a kitchen can be suspended after a customer subscribed, and the
      -- box loop previously kept billing/crediting it every cycle with no re-check.
      for v_k in select distinct kitchen_id from subscription_cycle_items where cycle_id=v_cycle loop
        select coalesce(sum(qty),0) into v_portions from subscription_cycle_items where cycle_id=v_cycle and kitchen_id=v_k;
        select (verification_status = 'verified') into v_verified from kitchens where id = v_k;
        if not coalesce(v_verified, false) then
          delete from subscription_cycle_items where cycle_id=v_cycle and kitchen_id=v_k;
          insert into subscription_events(subscription_id, cycle_id, event, actor, meta)
            values(s.id, v_cycle, 'box_kitchen_unverified', 'system', jsonb_build_object('kitchen_id', v_k, 'delivery_date', v_delivery));
        elsif reserve_capacity(v_k, v_delivery, v_portions, 'cycle', v_cycle) is null then
          delete from subscription_cycle_items where cycle_id=v_cycle and kitchen_id=v_k;
          insert into subscription_events(subscription_id, cycle_id, event, actor, meta)
            values(s.id, v_cycle, 'box_kitchen_full', 'system', jsonb_build_object('kitchen_id', v_k, 'delivery_date', v_delivery));
          perform notify(s.customer_id, 'box_kitchen_full',
            'A cook in your box is full',
            'One kitchen in your weekly box reached capacity for ' || to_char(v_delivery, 'Mon DD') || ' — its items were dropped from that delivery and your total was adjusted.');
        elsif not public.has_current_cook_agreement(v_k) then
          -- Kept for now: the cook can still accept before the selection deadline, where closeout
          -- below drops the items if they have not. Only the cook is told at this point.
          perform notify((select k.owner_id from kitchens k where k.id = v_k), 'cook_agreement_required',
            'Accept the updated Cook Agreement',
            'A customer''s weekly box for ' || to_char(v_delivery, 'Mon DD') || ' includes your dishes. Accept the updated Cook Agreement in My Hub before ' || to_char(v_deadline, 'Mon DD') || ' or they will be left out and the customer will not be charged for them.');
        end if;
      end loop;
      insert into subscription_events(subscription_id, cycle_id, event, to_status, actor)
        values(s.id, v_cycle, 'cycle_opened', 'selection_open', 'cron');
      update subscriptions set next_cycle_date = v_delivery + (7*coalesce(s.cadence_weeks,1)), updated_at=now() where id=s.id;
      continue;
    end if;

    -- non-box (plan-backed) path
    select * into pl from plans where id=s.plan_id;
    v_deadline := (v_delivery::timestamp - make_interval(hours => coalesce(pl.cutoff_hours,48)));
    insert into subscription_cycles(subscription_id,kitchen_id,cycle_start,cycle_end,delivery_date,
        billing_date,selection_deadline,status)
      values(s.id, s.kitchen_id, v_delivery, v_delivery + (7*coalesce(s.cadence_weeks,1) - 1),
             v_delivery, v_deadline::date, v_deadline, 'selection_open')
      on conflict (subscription_id, cycle_start) do nothing returning id into v_cycle;
    if v_cycle is null then continue; end if;

    select (verification_status = 'verified') into v_verified from kitchens where id = s.kitchen_id;
    if not coalesce(v_verified, false) then
      -- Kitchen was suspended/unverified after this customer subscribed -- stop accruing new
      -- paid cycles for it (mirrors the capacity_full skip below; no charge, no items, retries
      -- next cycle in case the kitchen gets reinstated. If it never does, the subscription just
      -- keeps skipping silently-to-the-customer's-wallet -- an admin should still cancel it,
      -- this only stops new money from moving).
      update subscription_cycles set status='skipped', skipped=true, payment_status='skipped', total_cents=0, updated_at=now() where id=v_cycle;
      insert into subscription_events(subscription_id,cycle_id,event,to_status,actor,meta)
        values(s.id, v_cycle, 'kitchen_unverified', 'skipped', 'system', jsonb_build_object('delivery_date', v_delivery));
      perform notify(s.customer_id, 'cycle_skipped',
        'This week''s delivery was skipped',
        coalesce(pl.name, 'Your meal plan') || ' is temporarily unavailable for ' || to_char(v_delivery, 'Mon DD') || ' — you were not charged.');
      update subscriptions set next_cycle_date = v_delivery + (7*coalesce(s.cadence_weeks,1)), updated_at=now() where id=s.id;
      continue;
    end if;

    v_portions := coalesce(pl.meals_per_delivery,1) * coalesce(pl.servings,1);
    v_res := reserve_capacity(s.kitchen_id, v_delivery, v_portions, 'cycle', v_cycle);
    if v_res is null then
      update subscription_cycles set status='skipped', skipped=true, payment_status='skipped', total_cents=0, updated_at=now() where id=v_cycle;
      insert into subscription_events(subscription_id,cycle_id,event,to_status,actor,meta)
        values(s.id, v_cycle, 'capacity_full', 'skipped', 'system', jsonb_build_object('delivery_date', v_delivery, 'portions', v_portions));
      perform notify(s.customer_id, 'cycle_skipped',
        'This week''s delivery was skipped',
        coalesce(pl.name, 'Your meal plan') || ' is at capacity for ' || to_char(v_delivery, 'Mon DD') || ' — you were not charged. Delivery resumes next cycle.');
    else
      if pl.selection_model='fixed' then
        v_week_idx := 0;
        if coalesce(pl.rotating,false) and coalesce(pl.rotation_weeks,1) > 1 and s.billing_anchor is not null then
          v_week_idx := (((v_delivery - s.billing_anchor) / (7*coalesce(s.cadence_weeks,1)))::int) % pl.rotation_weeks;
        end if;
        insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
          select v_cycle, pi.meal_id, pi.qty, s.kitchen_id, m.price_cents from plan_items pi join meals m on m.id=pi.meal_id
          where pi.plan_id=pl.id and pi.week_index = v_week_idx
          on conflict (cycle_id, meal_id) do nothing;
        if not exists (select 1 from subscription_cycle_items where cycle_id=v_cycle) and v_week_idx <> 0 then
          insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
            select v_cycle, pi.meal_id, pi.qty, s.kitchen_id, m.price_cents from plan_items pi join meals m on m.id=pi.meal_id
            where pi.plan_id=pl.id and pi.week_index = 0
            on conflict (cycle_id, meal_id) do nothing;
        end if;
      end if;
      insert into subscription_events(subscription_id,cycle_id,event,to_status,actor)
        values(s.id, v_cycle, 'cycle_opened', 'selection_open', 'cron');
      if not public.has_current_cook_agreement(s.kitchen_id) then
        -- The cycle stays open: the cook can still accept before the selection deadline, where
        -- closeout below skips it if they have not. Only the cook is told at this point.
        perform notify((select k.owner_id from kitchens k where k.id = s.kitchen_id), 'cook_agreement_required',
          'Accept the updated Cook Agreement',
          'The ' || to_char(v_delivery, 'Mon DD') || ' delivery of ' || coalesce(pl.name, 'your meal plan') || ' will be skipped and the customer not charged unless you accept the updated Cook Agreement in My Hub before ' || to_char(v_deadline, 'Mon DD') || '.');
      end if;
    end if;
    update subscriptions set next_cycle_date = v_delivery + (7*coalesce(s.cadence_weeks,1)), updated_at=now() where id=s.id;
  end loop;

  -- (3) closeout: snapshot amount at the deadline
  for c in
    select cy.* from subscription_cycles cy
    where cy.status='selection_open' and now() >= cy.selection_deadline and not cy.skipped
  loop
    select * into s from subscriptions where id=c.subscription_id;
    v_member := is_prepplus_member(s.customer_id);  -- PrepPlus: waive Preppa's fee, locked at snapshot

    if c.is_box then
      v_dropped := false;
      for v_k in select distinct kitchen_id from subscription_cycle_items where cycle_id=c.id loop
        if not public.has_current_cook_agreement(v_k) then
          v_dropped := true;
          delete from subscription_cycle_items where cycle_id=c.id and kitchen_id=v_k;
          -- this kitchen no longer cooks for the delivery; no promote_waitlisted_cycles(): it cannot sell
          update capacity_reservations set released = true
           where kitchen_id = v_k and source = 'cycle' and source_id = c.id and not released;
          insert into subscription_events(subscription_id, cycle_id, event, actor, meta)
            values(s.id, c.id, 'box_kitchen_agreement_missing', 'system', jsonb_build_object('kitchen_id', v_k, 'delivery_date', c.delivery_date));
          perform notify(s.customer_id, 'box_kitchen_unavailable',
            'A cook in your box is unavailable',
            'One kitchen in your weekly box is unavailable for ' || to_char(c.delivery_date, 'Mon DD') || '. Its items were dropped from that delivery and your total was adjusted.');
          perform notify((select k.owner_id from kitchens k where k.id = v_k), 'cook_agreement_required',
            'Accept the updated Cook Agreement',
            'Your dishes were left out of a customer''s weekly box for ' || to_char(c.delivery_date, 'Mon DD') || ' because you have not accepted the updated Cook Agreement. Accept it in My Hub to start selling again.');
        end if;
      end loop;
      if v_dropped and not exists (select 1 from subscription_cycle_items where cycle_id=c.id) then
        -- Nothing left to deliver. Skip it like a plan cycle: a selection_closed cycle with total 0 is
        -- never claimed by the charge worker and blocks the next cycle from being created.
        update subscription_cycles
           set status='skipped', skipped=true, payment_status='skipped',
               subtotal_cents=0, discount_cents=0, service_fee_cents=0, tax_cents=0, total_cents=0, updated_at=now()
         where id=c.id;
        insert into subscription_events(subscription_id,cycle_id,event,from_status,to_status,actor,meta)
          values(s.id, c.id, 'cook_agreement_missing', 'selection_open', 'skipped', 'system', jsonb_build_object('delivery_date', c.delivery_date));
        perform notify(s.customer_id, 'cycle_skipped',
          'This week''s box was skipped',
          'Your weekly box for ' || to_char(c.delivery_date, 'Mon DD') || ' was skipped because its cooks are unavailable. You were not charged.');
        continue;
      end if;
      select coalesce(sum(unit_price_cents * qty),0) into v_subtotal from subscription_cycle_items where cycle_id=c.id;
      v_disc  := round(v_subtotal * coalesce(s.discount_bps,0) / 10000.0)::int;
      v_fee   := round(v_subtotal * (case when v_member then 0 else coalesce(s.service_fee_bps,1500) end) / 10000.0)::int;
      v_total := v_subtotal - v_disc + v_fee;
      update subscription_cycles
         set subtotal_cents=v_subtotal, discount_cents=v_disc, service_fee_cents=v_fee, tax_cents=0,
             total_cents=v_total, fee_waived=v_member, status='selection_closed', updated_at=now()
       where id=c.id;
      insert into subscription_events(subscription_id,cycle_id,event,from_status,to_status,actor,meta)
        values(s.id, c.id, 'selection_closed', 'selection_open', 'selection_closed', 'cron',
               jsonb_build_object('total_cents', v_total, 'discount_cents', v_disc, 'fee_waived', v_member));
      continue;
    end if;

    select * into pl from plans where id=s.plan_id;
    if not public.has_current_cook_agreement(c.kitchen_id) then
      -- The amount is fixed here and the charge worker bills it next, so this is the last point a
      -- renewal can be stopped. The reservation is released without promote_waitlisted_cycles():
      -- this kitchen cannot sell, so there is nobody to promote.
      update subscription_cycles
         set status='skipped', skipped=true, payment_status='skipped',
             subtotal_cents=0, service_fee_cents=0, tax_cents=0, total_cents=0, updated_at=now()
       where id=c.id;
      update capacity_reservations set released = true where source = 'cycle' and source_id = c.id and not released;
      insert into subscription_events(subscription_id,cycle_id,event,from_status,to_status,actor,meta)
        values(s.id, c.id, 'cook_agreement_missing', 'selection_open', 'skipped', 'system', jsonb_build_object('delivery_date', c.delivery_date));
      perform notify(s.customer_id, 'cycle_skipped',
        'This week''s delivery was skipped',
        coalesce(pl.name, 'Your meal plan') || ' is temporarily unavailable for ' || to_char(c.delivery_date, 'Mon DD') || '. You were not charged.');
      perform notify((select k.owner_id from kitchens k where k.id = c.kitchen_id), 'cook_agreement_required',
        'A renewal was skipped',
        'The ' || to_char(c.delivery_date, 'Mon DD') || ' delivery of ' || coalesce(pl.name, 'your meal plan') || ' was skipped and the customer was not charged, because you have not accepted the updated Cook Agreement. Accept it in My Hub to start selling again.');
      continue;
    end if;

    if not exists (select 1 from subscription_cycle_items where cycle_id=c.id) then
      insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
        select c.id, pi.meal_id, pi.qty, s.kitchen_id, m.price_cents from plan_items pi join meals m on m.id=pi.meal_id where pi.plan_id=pl.id and pi.week_index=0
        on conflict (cycle_id, meal_id) do nothing;
    end if;

    if coalesce(s.trial_cycles_remaining,0) > 0 and pl.trial_price_cents is not null then
      v_subtotal := pl.trial_price_cents; v_fee := 0; v_tax := 0; v_total := pl.trial_price_cents;
      update subscriptions set trial_cycles_remaining = trial_cycles_remaining - 1 where id=s.id;
    else
      if pl.selection_model = 'fixed' then
        v_subtotal := coalesce(pl.price_cents,0);
      elsif pl.per_meal_cents is not null then
        select coalesce(sum(ci.qty),0) into v_qty from subscription_cycle_items ci where ci.cycle_id=c.id;
        v_subtotal := pl.per_meal_cents * v_qty;
      else
        select coalesce(sum(m.price_cents * ci.qty),0) into v_subtotal
          from subscription_cycle_items ci join meals m on m.id=ci.meal_id where ci.cycle_id=c.id;
      end if;
      v_subtotal := v_subtotal + coalesce(pl.per_delivery_cents,0);
      v_fee := round(v_subtotal * (case when v_member then 0 else coalesce(pl.service_fee_bps,1000) end) / 10000.0)::int;
      v_tax := round(v_subtotal * coalesce(pl.tax_bps,0) / 10000.0)::int;
      v_total := v_subtotal + v_fee + v_tax;
    end if;

    update subscription_cycles
       set subtotal_cents=v_subtotal, service_fee_cents=v_fee, tax_cents=v_tax, total_cents=v_total,
           fee_waived=v_member, status='selection_closed', updated_at=now()
     where id=c.id;
    insert into subscription_events(subscription_id,cycle_id,event,from_status,to_status,actor,meta)
      values(s.id, c.id, 'selection_closed', 'selection_open', 'selection_closed', 'cron', jsonb_build_object('total_cents', v_total, 'fee_waived', v_member));
  end loop;

  update subscriptions sub set lifecycle='cancelled', updated_at=now()
   where sub.lifecycle='cancellation_scheduled'
     and not exists (select 1 from subscription_cycles c3 where c3.subscription_id=sub.id
                     and c3.status in ('scheduled','selection_open','selection_closed','charged'));
end $function$;

-- promote_waitlisted_cycles: unchanged from 20260809032154 except for the agreement check and the
-- selection deadline: a cycle skipped past its deadline stays skipped. Its customer was told they were
-- not charged, and reopening it would let the next closeout bill it at once.
CREATE OR REPLACE FUNCTION public.promote_waitlisted_cycles(p_kitchen uuid, p_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  cy record; s record; pl record; v_portions int; v_res uuid; v_week_idx int;
begin
  -- A kitchen without a current Cook Agreement acceptance cannot take new cycles; reopening one
  -- here would only be skipped again at closeout after telling the customer a spot opened.
  if not public.has_current_cook_agreement(p_kitchen) then return; end if;

  -- FIFO: oldest-skipped-first, only plan-backed (non-box) cycles for this kitchen/date.
  for cy in
    select * from subscription_cycles
    where kitchen_id = p_kitchen and delivery_date = p_date and status = 'skipped' and not is_box
      and selection_deadline > now()
    order by created_at asc
  loop
    select * into s from subscriptions where id = cy.subscription_id;
    if s.lifecycle <> 'active' then continue; end if;  -- don't promote a cancelled/paused/suspended sub
    select * into pl from plans where id = s.plan_id;
    v_portions := coalesce(pl.meals_per_delivery,1) * coalesce(pl.servings,1);
    v_res := reserve_capacity(p_kitchen, p_date, v_portions, 'cycle', cy.id);
    if v_res is null then exit; end if;  -- still full -- FIFO order means nobody later fits either

    v_week_idx := 0;
    if coalesce(pl.rotating,false) and coalesce(pl.rotation_weeks,1) > 1 and s.billing_anchor is not null then
      v_week_idx := (((p_date - s.billing_anchor) / (7*coalesce(s.cadence_weeks,1)))::int) % pl.rotation_weeks;
    end if;
    if pl.selection_model = 'fixed' then
      insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
        select cy.id, pi.meal_id, pi.qty, s.kitchen_id, m.price_cents from plan_items pi join meals m on m.id=pi.meal_id
        where pi.plan_id=pl.id and pi.week_index = v_week_idx
        on conflict (cycle_id, meal_id) do nothing;
      if not exists (select 1 from subscription_cycle_items where cycle_id=cy.id) and v_week_idx <> 0 then
        insert into subscription_cycle_items(cycle_id, meal_id, qty, kitchen_id, unit_price_cents)
          select cy.id, pi.meal_id, pi.qty, s.kitchen_id, m.price_cents from plan_items pi join meals m on m.id=pi.meal_id
          where pi.plan_id=pl.id and pi.week_index = 0
          on conflict (cycle_id, meal_id) do nothing;
      end if;
    end if;

    update subscription_cycles
       set status = 'selection_open', skipped = false, payment_status = 'pending', updated_at = now()
     where id = cy.id;
    insert into subscription_events(subscription_id, cycle_id, event, from_status, to_status, actor, meta)
      values(s.id, cy.id, 'capacity_opened', 'skipped', 'selection_open', 'system', jsonb_build_object('delivery_date', p_date));
    perform notify(s.customer_id, 'capacity_opened',
      'A spot opened up!',
      coalesce(pl.name, 'Your meal plan') || ' has room again for ' || to_char(p_date, 'Mon DD') || ' — you''re back in for this delivery.');
  end loop;
end $function$;

revoke execute on function public.promote_waitlisted_cycles(uuid, date) from public, anon, authenticated;

-- Tell the owner of every verified kitchen without a current acceptance, once. Where the kitchen has
-- an open cycle (a plan cycle, or a box cycle holding its dishes) whose selection deadline is still
-- ahead, the earliest deadline is named: accepting after it skips that delivery. Kept as a function
-- so a later migration that publishes a new version can call it again. Returns the number notified.
create or replace function public.notify_cooks_to_accept_cook_agreement()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  r record;
  v_n integer := 0;
begin
  for r in
    select k.owner_id,
           (select min(cy.selection_deadline) from subscription_cycles cy
             where cy.status = 'selection_open' and not cy.skipped and cy.selection_deadline > now()
               and (cy.kitchen_id = k.id
                    or exists (select 1 from subscription_cycle_items ci where ci.cycle_id = cy.id and ci.kitchen_id = k.id))
           ) as deadline
    from kitchens k
    where k.verification_status = 'verified'
      and not public.has_current_cook_agreement(k.id)
  loop
    perform notify(r.owner_id, 'cook_agreement_required',
      'Accept the updated Cook Agreement',
      'The Cook Agreement has been updated. Accept it in My Hub to keep taking new orders, quotes, bookings and subscribers.'
      || case when r.deadline is null then ''
              else ' A delivery you cook for closes on ' || to_char(r.deadline, 'Mon DD')
                   || ': accept before then or it will be skipped and the customer not charged.' end);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $function$;

revoke all on function public.notify_cooks_to_accept_cook_agreement() from public, anon, authenticated;

select public.notify_cooks_to_accept_cook_agreement();
