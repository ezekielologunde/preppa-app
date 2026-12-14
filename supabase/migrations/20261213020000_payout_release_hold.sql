-- Cooks are paid only for work that is done. Before this, money could be cashed out as soon as
-- the customer paid, and a later refund came out of Preppa's own balance.

-- When is an order's or booking's money released to the cook?
--   p_completed    the order or booking is marked completed (the cook can set this)
--   p_completed_at when that happened (null while it is not completed)
create or replace function public.funds_released(p_completed boolean, p_completed_at timestamptz)
returns boolean
language sql stable set search_path to 'public'
as $$
  -- Owner's rule (2026-12-13): 48 hours after completion, so a customer has time to complain
  -- before the money leaves. Unknown completion time means not released.
  select coalesce(p_completed and p_completed_at <= now() - interval '48 hours', false)
$$;

-- Money in the ledger that belongs to work not yet released. Summed per order or booking and never
-- below zero, so a refunded one cannot free up another's money.
create or replace function public.kitchen_held_cents(p_kitchen_id uuid)
returns integer
language sql stable security definer set search_path to 'public'
as $$
  select coalesce(sum(greatest(t.net, 0)), 0)::integer
  from (
    select sum(l.amount_cents) as net
    from ledger_entries l
    left join orders o on o.id = l.order_id
    left join bookings b on b.id = l.booking_id
    where l.kitchen_id = p_kitchen_id
      and (l.order_id is not null or l.booking_id is not null)
      -- A cancelled one can leave money the cook keeps (a late-cancellation fee); it is released
      -- on the same delay, counted from the cancellation.
      and not public.funds_released(
        coalesce(o.status in ('completed','cancelled'), b.status in ('completed','cancelled'), false),
        case when o.status in ('completed','cancelled') then o.updated_at
             when b.status = 'completed' then b.completed_at
             when b.status = 'cancelled' then b.cancelled_at end)
    group by coalesce(l.order_id, l.booking_id)
  ) t
$$;
revoke all on function public.kitchen_held_cents(uuid) from public, anon, authenticated;

create or replace function public.reserve_payout(p_kitchen_id uuid)
returns table(payout_id uuid, amount_cents integer, stripe_account_id text)
language plpgsql
security definer
set search_path to 'public'
as $body$
declare
  v_owner uuid;
  v_status verification_status;
  v_stripe_account_id text;
  v_payouts_enabled boolean;
  v_available integer;
  v_pending integer;
  v_payout_id uuid;
begin
  select owner_id, verification_status into v_owner, v_status from kitchens where id = p_kitchen_id;
  if v_owner is null or v_owner is distinct from auth.uid() then
    raise exception 'not your kitchen' using errcode = '42501';
  end if;
  if v_status <> 'verified' then
    raise exception 'This kitchen cannot cash out right now.' using errcode = 'P0014';
  end if;

  perform pg_advisory_xact_lock(hashtext('payout:' || p_kitchen_id::text));

  select sa.stripe_account_id, sa.payouts_enabled into v_stripe_account_id, v_payouts_enabled
  from stripe_accounts sa where sa.kitchen_id = p_kitchen_id;
  if v_stripe_account_id is null or not coalesce(v_payouts_enabled, false) then
    raise exception 'Finish payout setup first.' using errcode = 'P0001';
  end if;

  select coalesce(sum(p.amount_cents), 0) into v_pending
  from payouts p where p.kitchen_id = p_kitchen_id and p.status in ('pending', 'needs_review');

  v_available := kitchen_balance_cents(p_kitchen_id) - v_pending - kitchen_held_cents(p_kitchen_id);
  if v_available <= 0 then
    raise exception 'Nothing to cash out yet.' using errcode = 'P0002';
  end if;

  insert into payouts (kitchen_id, amount_cents, status, source)
  values (p_kitchen_id, v_available, 'pending', 'manual')
  returning id into v_payout_id;

  return query select v_payout_id, v_available, v_stripe_account_id;
end;
$body$;

create or replace function public.claim_auto_payouts(p_limit integer default 50)
returns table(payout_id uuid, kitchen_id uuid, amount_cents integer, stripe_account_id text, owner_id uuid)
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  r record;
  v_pending integer;
  v_available integer;
  v_payout_id uuid;
begin
  for r in
    select k.id as kitchen_id, k.owner_id, sa.stripe_account_id, sa.auto_payout_min_cents
    from kitchens k
    join stripe_accounts sa on sa.kitchen_id = k.id
    where k.verification_status = 'verified'
      and sa.payouts_enabled
      and sa.auto_payout_enabled
      and (sa.last_auto_payout_at is null or sa.last_auto_payout_at < now() - interval '6 days')
      and not exists (
        select 1 from payouts p where p.kitchen_id = k.id and p.status in ('pending', 'needs_review')
      )
    order by sa.last_auto_payout_at nulls first
    limit greatest(1, least(coalesce(p_limit, 50), 200))
  loop
    perform pg_advisory_xact_lock(hashtext('payout:' || r.kitchen_id::text));

    -- Re-check inside the lock: another payout (manual or auto) may have started since the
    -- outer query ran.
    select coalesce(sum(p.amount_cents), 0) into v_pending
    from payouts p where p.kitchen_id = r.kitchen_id and p.status in ('pending', 'needs_review');
    if v_pending > 0 then
      continue;
    end if;

    v_available := kitchen_balance_cents(r.kitchen_id) - kitchen_held_cents(r.kitchen_id);
    if v_available < r.auto_payout_min_cents then
      update stripe_accounts set last_auto_payout_at = now() where stripe_accounts.kitchen_id = r.kitchen_id;
      continue;
    end if;

    insert into payouts (kitchen_id, amount_cents, status, source)
    values (r.kitchen_id, v_available, 'pending', 'auto')
    returning id into v_payout_id;

    update stripe_accounts set last_auto_payout_at = now() where stripe_accounts.kitchen_id = r.kitchen_id;

    payout_id := v_payout_id;
    kitchen_id := r.kitchen_id;
    amount_cents := v_available;
    stripe_account_id := r.stripe_account_id;
    owner_id := r.owner_id;
    return next;
  end loop;
end;
$$;

-- The cook's screens show what can actually be cashed out.
create or replace function public.my_payout_summary(p_kitchen_id uuid)
returns table(available_cents integer, pending_cents integer, paid_total_cents integer)
language sql stable security definer set search_path to 'public'
as $$
  select
    greatest(0, kitchen_balance_cents(p_kitchen_id) - coalesce((select sum(amount_cents) from payouts where kitchen_id = p_kitchen_id and status in ('pending', 'needs_review')), 0)
      - kitchen_held_cents(p_kitchen_id))::int,
    coalesce((select sum(amount_cents) from payouts where kitchen_id = p_kitchen_id and status in ('pending', 'needs_review')), 0)::int,
    coalesce((select sum(amount_cents) from payouts where kitchen_id = p_kitchen_id and status = 'paid'), 0)::int
  where is_kitchen_owner(p_kitchen_id);
$$;
create or replace function public.kitchen_dashboard_summary()
returns table(
  available_cents integer, today_cents integer, today_orders integer,
  week_cents integer, pending_orders integer
)
language plpgsql
stable
security definer
set search_path to 'public'
as $body$
declare
  v_kitchen uuid;
begin
  select id into v_kitchen from kitchens where owner_id = auth.uid() order by created_at desc limit 1;
  if v_kitchen is null then
    available_cents := 0; today_cents := 0; today_orders := 0; week_cents := 0; pending_orders := 0;
    return next;
    return;
  end if;

  select greatest(0, coalesce(sum(amount_cents), 0) - kitchen_held_cents(v_kitchen))::int
    into available_cents from ledger_entries where kitchen_id = v_kitchen;
  select coalesce(sum(amount_cents), 0)::int into today_cents from ledger_entries
    where kitchen_id = v_kitchen and amount_cents > 0 and created_at >= date_trunc('day', now());
  select coalesce(sum(amount_cents), 0)::int into week_cents from ledger_entries
    where kitchen_id = v_kitchen and amount_cents > 0 and created_at >= now() - interval '7 days';
  select count(*)::int into today_orders from orders
    where kitchen_id = v_kitchen and status <> 'cancelled' and created_at >= date_trunc('day', now());
  select count(*)::int into pending_orders from orders
    where kitchen_id = v_kitchen and status = 'confirmed';

  return next;
end;
$body$;
