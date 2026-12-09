-- Stripe API 2025-03-31 moved subscription.current_period_end to
-- subscription.items.data[].current_period_end. The mirror's generated column still reads the old
-- place, so it is null for events in the new shape, and the two membership sync triggers overwrote
-- the stored renewal date with null.
--
-- Both functions now read the old column first and fall back to the item, and keep a stored date
-- when an event carries none. Only function bodies change: triggers, grants and tables stay.
--
-- invoice.subscription moved too, but the only reader is reconcile_paid_invoice, which serves the
-- retired create-subscription path (and reconcile_invoice already refuses its trigger context).
-- It is deliberately left unchanged so that this migration does not reactivate it.

create or replace function public.sync_prepplus_membership()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid uuid;
  v_interval text;
  v_price text;
  v_period_end bigint;
begin
  if coalesce(new.metadata->>'kind','') <> 'prepplus' then
    return new;
  end if;
  v_uid := nullif(new.metadata->>'customer_uid','')::uuid;
  if v_uid is null then return new; end if;

  -- best-effort price/interval from the first item (top-level status columns are authoritative)
  v_price    := new.items->'data'->0->'price'->>'id';
  v_interval := new.items->'data'->0->'price'->'recurring'->>'interval';
  v_period_end := coalesce(new.current_period_end, nullif(new.items->'data'->0->>'current_period_end', '')::bigint);

  insert into public.memberships as m (
    customer_id, stripe_subscription_id, stripe_price_id, plan_interval, status,
    current_period_end, cancel_at_period_end, updated_at
  ) values (
    v_uid, new.id, v_price, v_interval, new.status,
    to_timestamp(v_period_end),
    coalesce(new.cancel_at_period_end, false), now()
  )
  on conflict (customer_id) do update set
    stripe_subscription_id = excluded.stripe_subscription_id,
    stripe_price_id        = coalesce(excluded.stripe_price_id, m.stripe_price_id),
    plan_interval          = coalesce(excluded.plan_interval, m.plan_interval),
    status                 = excluded.status,
    current_period_end     = coalesce(excluded.current_period_end, m.current_period_end),
    cancel_at_period_end   = excluded.cancel_at_period_end,
    updated_at             = now()
  -- only track the customer's CURRENT subscription; ignore stale mirrors of an older (re-subscribed
  -- away) subscription. trial_consumed is intentionally never touched here (edge-fn owns it).
  where m.stripe_subscription_id = excluded.stripe_subscription_id;

  return new;
exception when others then
  return new; -- never break Stripe sync (mirrors reconcile_paid_pi discipline)
end
$function$;

create or replace function public.sync_cook_pro_membership()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_kid uuid;
  v_interval text;
  v_price text;
  v_period_end bigint;
begin
  if coalesce(new.metadata->>'kind','') <> 'cook_pro' then
    return new;
  end if;
  v_kid := nullif(new.metadata->>'kitchen_id','')::uuid;
  if v_kid is null then return new; end if;

  v_price    := new.items->'data'->0->'price'->>'id';
  v_interval := new.items->'data'->0->'price'->'recurring'->>'interval';
  v_period_end := coalesce(new.current_period_end, nullif(new.items->'data'->0->>'current_period_end', '')::bigint);

  insert into public.cook_memberships as m (
    kitchen_id, stripe_subscription_id, stripe_price_id, plan_interval, status,
    current_period_end, cancel_at_period_end, updated_at
  ) values (
    v_kid, new.id, v_price, v_interval, new.status,
    to_timestamp(v_period_end),
    coalesce(new.cancel_at_period_end, false), now()
  )
  on conflict (kitchen_id) do update set
    stripe_subscription_id = excluded.stripe_subscription_id,
    stripe_price_id        = coalesce(excluded.stripe_price_id, m.stripe_price_id),
    plan_interval          = coalesce(excluded.plan_interval, m.plan_interval),
    status                 = excluded.status,
    current_period_end     = coalesce(excluded.current_period_end, m.current_period_end),
    cancel_at_period_end   = excluded.cancel_at_period_end,
    updated_at             = now()
  where m.stripe_subscription_id = excluded.stripe_subscription_id;

  update public.kitchens set is_pro = public.is_cook_pro_member(v_kid) where id = v_kid;
  return new;
exception when others then
  return new; -- never break Stripe sync
end
$function$;
