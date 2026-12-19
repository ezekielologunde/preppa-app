-- S12: anon reads only the allowlisted columns of kitchens, reviews, plans and plan_items
-- (20260927005000_anon_column_grants.sql); signed-in users keep the whole row.
do $$
declare
  c record;
begin
  for c in
    select * from (values
      ('kitchens', 'owner_id'), ('kitchens', 'rejection_reason'), ('kitchens', 'suspension_reason'),
      ('kitchens', 'cod_enabled'), ('kitchens', 'approved_at'),
      ('reviews', 'author_id'), ('reviews', 'order_id'), ('reviews', 'booking_id'),
      ('plans', 'stripe_price_id'), ('plans', 'tax_bps'), ('plans', 'interval'), ('plans', 'meals_per_week'),
      ('plans', 'photo_urls'), ('plans', 'service_area'), ('plans', 'updated_at')
    ) v(tbl, col)
  loop
    if has_column_privilege('anon', 'public.' || c.tbl, c.col, 'select') then
      raise exception 'REGRESSION: anon can read %.% again', c.tbl, c.col;
    end if;
  end loop;

  for c in
    select 'kitchens' as tbl, unnest(array['id','name','slug','cuisine','bio','approx_area','approx_lat','approx_lng',
      'avatar_url','cover_url','specialties','years_active','availability','created_at','is_pro','supports_delivery',
      'supports_pickup','verification_status']) as col
    union all select 'reviews', unnest(array['id','kitchen_id','rating','body','created_at'])
    union all select 'plan_items', unnest(array['id','plan_id','meal_id','qty','week_index'])
    -- every plans column the migration grants (27): PLAN_SELECT in src/lib/subscriptions.ts plus created_at
    union all select 'plans', unnest(array['id','kitchen_id','name','description','price_cents','fulfillment','goal',
      'selection_model','meals_per_delivery','servings','per_meal_cents','per_delivery_cents','service_fee_bps',
      'delivery_days','cutoff_hours','lead_time_hours','min_commitment','trial_price_cents','trial_cycles',
      'cadence_weeks','rotating','rotation_weeks','status','cover_url','dietary_tags','allergens','created_at'])
  loop
    if not has_column_privilege('anon', 'public.' || c.tbl, c.col, 'select') then
      raise exception 'REGRESSION: anon lost %.% -- guest browse reads it', c.tbl, c.col;
    end if;
  end loop;

  if not has_column_privilege('authenticated', 'public.kitchens', 'owner_id', 'select') then
    raise exception 'REGRESSION: authenticated lost kitchens.owner_id -- owner lookups are broken';
  end if;
  if has_function_privilege('public', 'public.owned_kitchen_ids()', 'execute')
     or not has_function_privilege('anon', 'public.owned_kitchen_ids()', 'execute') then
    raise exception 'REGRESSION: owned_kitchen_ids() execute grants drifted (anon and authenticated only)';
  end if;
end $$;

-- Regression tests for the 2026-08 stabilization/hardening pass.
--
-- Plain SQL assertions (RAISE EXCEPTION on failure), not pgTAP -- no extra
-- extension dependency, and every check here was validated directly against
-- the live project before being written down, so this file encodes checks
-- already proven true, not aspirational ones.
--
-- Run via: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/regressions.sql
-- (or through `supabase test db` against a local stack with migrations applied)
--
-- Wrapped in one transaction that ALWAYS rolls back at the end -- nothing
-- here persists, so it's safe to point at any environment including a real
-- project, though CI should run it against a fresh local instance.
begin;

do $$
begin
  if has_function_privilege('authenticated', 'public.notify(uuid,text,text,text)', 'execute') then
    raise exception 'REGRESSION: authenticated can call notify() directly -- notification spoofing/spam vector reopened';
  end if;
  if has_function_privilege('anon', 'public.notify(uuid,text,text,text)', 'execute') then
    raise exception 'REGRESSION: anon can call notify() directly';
  end if;
end $$;

-- Customer isolation: these policies are the boundary preventing one signed-in buyer from
-- reading another buyer's orders, payment records, support tickets, or private messages.
do $$
declare v_qual text;
begin
  if exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname in ('orders','order_items','payment_intents','tickets','ticket_messages','message_threads','messages')
      and not c.relrowsecurity
  ) then
    raise exception 'REGRESSION: a customer-data table lost RLS';
  end if;

  select qual into v_qual from pg_policies
  where schemaname = 'public' and tablename = 'orders' and policyname = 'orders_select_party';
  if v_qual is null or v_qual !~ 'customer_id.*auth.uid' or v_qual !~ 'is_kitchen_owner' then
    raise exception 'REGRESSION: orders_select_party no longer restricts reads to the buyer or kitchen owner';
  end if;

  select qual into v_qual from pg_policies
  where schemaname = 'public' and tablename = 'tickets' and policyname = 'tickets_select_own';
  if v_qual is null or v_qual !~ 'reporter_id.*auth.uid' then
    raise exception 'REGRESSION: ticket reads no longer include reporter ownership';
  end if;

  if (select prosrc from pg_proc where oid = 'public.create_ticket(uuid,ticket_category,text,text)'::regprocedure)
     !~ 'customer_id = v_uid or public.is_kitchen_owner' then
    raise exception 'REGRESSION: create_ticket() no longer verifies the caller is an order party';
  end if;
end $$;

-- A taxable create-order insert must satisfy the same total formula used by Stripe.
do $$
declare v_def text;
begin
  select pg_get_constraintdef(oid) into v_def
  from pg_constraint
  where conrelid = 'public.orders'::regclass and conname = 'orders_total_matches';
  if v_def is null or v_def !~ 'tax_cents' then
    raise exception 'REGRESSION: orders_total_matches excludes tax_cents -- taxable checkout inserts will fail';
  end if;
end $$;

-- Food-safety disclosure: new meal publishing must keep ingredients mandatory and require
-- an explicit allergen review; catalog columns must remain public-readable through meals RLS.
do $$
declare v_src text;
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'addresses' and column_name = 'country'
  ) then
    raise exception 'REGRESSION: addresses.country is missing';
  end if;

  if not exists (
    select 1 from information_schema.parameters
    where specific_schema = 'public'
      and specific_name like 'request_prepper_application_%'
      and parameter_name = 'p_address_postal_code'
  ) then
    raise exception 'REGRESSION: prepper applications no longer accept a structured pickup address';
  end if;

  if has_function_privilege(
    'anon',
    'public.request_prepper_application(text,text,text,text,text,text,jsonb,text,text,text[],text,text,numeric,numeric,text,text,text,text,text,text)',
    'execute'
  ) then
    raise exception 'REGRESSION: anon can submit prepper applications';
  end if;

  if not has_function_privilege(
    'authenticated',
    'public.request_prepper_application(text,text,text,text,text,text,jsonb,text,text,text[],text,text,numeric,numeric,text,text,text,text,text,text)',
    'execute'
  ) then
    raise exception 'REGRESSION: authenticated users cannot submit prepper applications';
  end if;

  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'meals' and column_name = 'ingredients'
  ) or not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'meals' and column_name = 'allergens'
  ) or not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'meals' and column_name = 'allergen_reviewed_at'
  ) then
    raise exception 'REGRESSION: meal ingredient/allergen disclosure columns are missing';
  end if;

  select prosrc into v_src from pg_proc
  where oid = 'public.create_meal(text,text,integer,integer,text[],text,text,text[],boolean)'::regprocedure;
  if v_src !~ 'list the meal ingredients' or v_src !~ 'confirm the allergen review' then
    raise exception 'REGRESSION: create_meal() no longer requires ingredient and allergen review';
  end if;
  if has_function_privilege('anon', 'public.create_meal(text,text,integer,integer,text[],text,text,text[],boolean)', 'execute') then
    raise exception 'REGRESSION: anonymous users can publish meals';
  end if;
end $$;

do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc where oid = 'public.update_subscription_delivery_address(uuid,uuid)'::regprocedure;
  if v_src !~ 'customer_id = v_uid' or v_src !~ 'customer_delivery' or v_src !~ 'delivery_address_text' then
    raise exception 'REGRESSION: customers can no longer safely update their subscription delivery address';
  end if;
  if has_function_privilege('anon', 'public.update_subscription_delivery_address(uuid,uuid)', 'execute') then
    raise exception 'REGRESSION: anonymous users can update subscription delivery addresses';
  end if;
  if not exists (
    select 1 from pg_trigger where tgrelid = 'public.subscriptions'::regclass
      and tgname = 'subscriptions_require_delivery_address' and not tgisinternal
  ) then
    raise exception 'REGRESSION: addressless delivery subscriptions can become active';
  end if;
end $$;

-- Ambiguous off-session charges must stay frozen. Resetting one to pending allows the
-- next charge worker run to use a fresh attempt key and can double-charge the customer.
do $$
declare v_advance text; v_mark text;
begin
  select prosrc into v_advance from pg_proc where oid = 'public.advance_cycles()'::regprocedure;
  if v_advance !~ 'ambiguous_stripe_outcome' then
    raise exception 'REGRESSION: advance_cycles() can release ambiguous subscription charges for retry';
  end if;
  if to_regprocedure('public.mark_cycle_charge_ambiguous(uuid)') is null then
    raise exception 'REGRESSION: mark_cycle_charge_ambiguous() is missing';
  end if;
  select prosrc into v_mark from pg_proc where oid = 'public.mark_cycle_charge_ambiguous(uuid)'::regprocedure;
  if v_mark !~ 'payment_status = ''charging''' or v_mark !~ 'stripe_payment_intent_id is null' then
    raise exception 'REGRESSION: ambiguous cycle marker no longer preserves the charging invariant';
  end if;
  if has_function_privilege('authenticated', 'public.mark_cycle_charge_ambiguous(uuid)', 'execute')
     or has_function_privilege('anon', 'public.mark_cycle_charge_ambiguous(uuid)', 'execute') then
    raise exception 'REGRESSION: ambiguous cycle marker is exposed outside service_role';
  end if;
end $$;

do $$
declare v_claim text;
begin
  if to_regprocedure('public.claim_ambiguous_cycle_charges(interval,integer)') is null then
    raise exception 'REGRESSION: ambiguous cycle reconciliation claim RPC is missing';
  end if;
  select prosrc into v_claim from pg_proc
  where oid = 'public.claim_ambiguous_cycle_charges(interval,integer)'::regprocedure;
  if v_claim !~ 'for update skip locked' or v_claim !~ 'charge_reconcile_attempts' then
    raise exception 'REGRESSION: ambiguous cycle reconciliation is no longer concurrency-safe';
  end if;
  if has_function_privilege('authenticated', 'public.claim_ambiguous_cycle_charges(interval,integer)', 'execute')
     or has_function_privilege('anon', 'public.claim_ambiguous_cycle_charges(interval,integer)', 'execute') then
    raise exception 'REGRESSION: ambiguous cycle reconciliation claim is exposed outside service_role';
  end if;
  if has_function_privilege('authenticated', 'public.flag_ambiguous_cycle_charge(uuid,text)', 'execute') then
    raise exception 'REGRESSION: ambiguous cycle admin-review marker is exposed to authenticated users';
  end if;
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'subscription_cycles'
      and column_name = 'charge_ambiguous_at' and data_type = 'timestamp with time zone'
  ) then
    raise exception 'REGRESSION: subscription charge ambiguity timestamp is missing';
  end if;
end $$;

-- Order support input remains bounded at the trusted database boundary and cancellation
-- requests retain a dedicated operational category.
do $$
declare v_create text; v_reply text;
begin
  if not exists (
    select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid
    where t.typnamespace = 'public'::regnamespace and t.typname = 'ticket_category'
      and e.enumlabel = 'cancellation'
  ) then raise exception 'REGRESSION: cancellation ticket category is missing'; end if;
  if not exists (select 1 from pg_constraint where conname = 'tickets_subject_length')
    or not exists (select 1 from pg_constraint where conname = 'tickets_body_length')
    or not exists (select 1 from pg_constraint where conname = 'ticket_messages_body_length') then
    raise exception 'REGRESSION: order support length constraints are missing';
  end if;
  select prosrc into v_create from pg_proc where oid = 'public.create_ticket(uuid,ticket_category,text,text)'::regprocedure;
  select prosrc into v_reply from pg_proc where oid = 'public.add_ticket_message(uuid,text,boolean)'::regprocedure;
  if v_create !~ '> 120' or v_create !~ '> 2000' then raise exception 'REGRESSION: create_ticket input limits are missing'; end if;
  if v_reply !~ '> 2000' then raise exception 'REGRESSION: ticket reply input limit is missing'; end if;
end $$;

do $$
declare v_ticket_src text; v_message_src text;
begin
  select prosrc into v_ticket_src from pg_proc where oid = 'public.on_order_ticket_created()'::regprocedure;
  select prosrc into v_message_src from pg_proc where oid = 'public.on_order_ticket_message_created()'::regprocedure;
  if v_ticket_src !~ 'Cancellation request' or v_ticket_src !~ 'role = ''admin''' then
    raise exception 'REGRESSION: new order tickets no longer notify admins';
  end if;
  if v_message_src !~ 'Support replied' or v_message_src !~ 'New support reply' or v_message_src !~ 'Cook replied' then
    raise exception 'REGRESSION: order support replies no longer notify participants';
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'order_ticket_created_notify' and not tgisinternal)
    or not exists (select 1 from pg_trigger where tgname = 'order_ticket_message_created_notify' and not tgisinternal) then
    raise exception 'REGRESSION: order support notification triggers are missing';
  end if;
  if has_function_privilege('authenticated', 'public.on_order_ticket_created()', 'execute')
    or has_function_privilege('authenticated', 'public.on_order_ticket_message_created()', 'execute') then
    raise exception 'REGRESSION: authenticated can execute order support trigger functions directly';
  end if;
end $$;

do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc where oid = 'public.on_order_ticket_status_changed()'::regprocedure;
  if v_src !~ 'Support request' or v_src !~ 'Resolved' or v_src !~ 'Closed' or v_src !~ 'auth.uid\(\) = new.reporter_id' then
    raise exception 'REGRESSION: order support status notifications are incomplete';
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'order_ticket_status_changed_notify' and not tgisinternal) then
    raise exception 'REGRESSION: order support status notification trigger is missing';
  end if;
  if has_function_privilege('authenticated', 'public.on_order_ticket_status_changed()', 'execute') then
    raise exception 'REGRESSION: authenticated can execute support status trigger directly';
  end if;
end $$;

do $$
begin
  if has_function_privilege('authenticated', 'public.kitchen_broadcast_audience(uuid)', 'execute') then
    raise exception 'REGRESSION: authenticated can call kitchen_broadcast_audience() directly -- subscriber-list enumeration leak reopened';
  end if;
  if has_function_privilege('anon', 'public.kitchen_broadcast_audience(uuid)', 'execute') then
    raise exception 'REGRESSION: anon can call kitchen_broadcast_audience() directly';
  end if;
end $$;

do $$
begin
  if has_function_privilege('authenticated', 'public.notify_experience_waitlist(uuid)', 'execute') then
    raise exception 'REGRESSION: authenticated can call notify_experience_waitlist() directly';
  end if;
end $$;

-- The legitimate wrappers around the two locked-down functions above must
-- keep working -- this guards against a future "fix" that revokes too much.
do $$
begin
  if not has_function_privilege('authenticated', 'public.my_broadcast_audience_count()', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to my_broadcast_audience_count() -- broadcast audience preview is broken';
  end if;
  if not has_function_privilege('authenticated', 'public.send_kitchen_broadcast(text,text)', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to send_kitchen_broadcast() -- kitchen broadcast feature is broken';
  end if;
end $$;

-- reconcile_paid_invoice and reconcile_paid_pi must stay symmetric
-- (service_role/postgres only) -- one was historically broader than the
-- other and got tightened to match.
do $$
declare v_invoice_acl aclitem[]; v_pi_acl aclitem[];
begin
  select proacl into v_invoice_acl from pg_proc where oid = 'public.reconcile_paid_invoice'::regproc;
  select proacl into v_pi_acl from pg_proc where oid = 'public.reconcile_paid_pi'::regproc;
  if v_invoice_acl is distinct from v_pi_acl then
    raise exception 'REGRESSION: reconcile_paid_invoice and reconcile_paid_pi grants have drifted apart again (invoice=%, pi=%)', v_invoice_acl, v_pi_acl;
  end if;
end $$;

-- No RLS policy in public should call auth.uid()/auth.jwt()/auth.role() bare
-- -- every call must be wrapped in a scalar subquery so Postgres evaluates
-- it once per query instead of once per row (auth_rls_initplan fix).
do $$
declare v_count int;
begin
  select count(*) into v_count
  from pg_policies
  where schemaname = 'public'
    and (
      (qual is not null and qual ~ '(?<!SELECT )auth\.(uid|jwt|role)\(\)')
      or
      (with_check is not null and with_check ~ '(?<!SELECT )auth\.(uid|jwt|role)\(\)')
    );
  if v_count > 0 then
    raise exception 'REGRESSION: % RLS polic(y/ies) in public call auth.uid()/jwt()/role() unwrapped again (auth_rls_initplan)', v_count;
  end if;
end $$;

-- No table should have multiple PERMISSIVE policies effectively applying to
-- the same role for the same command (multiple_permissive_policies) --
-- Postgres ORs them all together and evaluates every predicate per row.
do $$
declare v_count int;
begin
  with expanded as (
    select tablename, cmd,
      (roles && '{public,authenticated}'::name[]) as applies_to_authenticated,
      (roles && '{public,anon}'::name[]) as applies_to_anon
    from pg_policies
    where schemaname = 'public' and permissive = 'PERMISSIVE'
  ),
  stacked as (
    select tablename, cmd from expanded where applies_to_authenticated group by tablename, cmd having count(*) > 1
    union all
    select tablename, cmd from expanded where applies_to_anon group by tablename, cmd having count(*) > 1
  )
  select count(*) into v_count from stacked;
  if v_count > 0 then
    raise exception 'REGRESSION: % table/command pair(s) have stacked permissive policies again (multiple_permissive_policies)', v_count;
  end if;
end $$;

-- kitchen_public must stay security_invoker so it can never silently bypass
-- RLS on `kitchens` if either the view or the underlying policy changes.
do $$
declare v_opts text[];
begin
  select reloptions into v_opts from pg_class where oid = 'public.kitchen_public'::regclass;
  if v_opts is null or not ('security_invoker=true' = any(v_opts)) then
    raise exception 'REGRESSION: public.kitchen_public lost security_invoker=true';
  end if;
end $$;

-- The one-time manual-repair backup table must stay gone.
do $$
begin
  if to_regclass('public.data_repair_backup_20260710') is not null then
    raise exception 'REGRESSION: public.data_repair_backup_20260710 exists again -- should have been dropped as dead';
  end if;
end $$;

-- is_kitchen_owner() must keep checking verification_status, not just
-- owner_id -- a suspended/rejected owner should not retain access via this
-- helper (used by messaging + financial-summary RPCs).
do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc where oid = 'public.is_kitchen_owner(uuid)'::regprocedure;
  if v_src !~* 'verification_status' then
    raise exception 'REGRESSION: is_kitchen_owner() no longer checks verification_status';
  end if;
end $$;

-- Automated payout reconciliation: needs_review must exist, keep its money reserved, and
-- stay off-limits to normal clients; kitchen_balance_cents must use the supported
-- service-role check (not the deprecated JWT-claim one) so the reconciler/auto-payout
-- sweep don't silently see balance=0.
do $$
begin
  if not exists (
    select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid
    where t.typname = 'payout_status' and e.enumlabel = 'needs_review'
  ) then
    raise exception 'REGRESSION: payout_status is missing the needs_review value';
  end if;
end $$;

do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc where oid = 'public.reserve_payout(uuid)'::regprocedure;
  if v_src !~ 'needs_review' then
    raise exception 'REGRESSION: reserve_payout() no longer reserves funds for needs_review payouts';
  end if;
  select prosrc into v_src from pg_proc where oid = 'public.kitchen_balance_cents(uuid)'::regprocedure;
  if v_src ~ 'request\.jwt\.claim\.role' then
    raise exception 'REGRESSION: kitchen_balance_cents() reverted to the deprecated request.jwt.claim.role check';
  end if;
  if v_src !~ 'auth\.role\(\)' then
    raise exception 'REGRESSION: kitchen_balance_cents() lost its service-role branch entirely';
  end if;
end $$;

do $$
begin
  if has_function_privilege('authenticated', 'public.claim_stale_payouts(interval,integer)', 'execute') then
    raise exception 'REGRESSION: authenticated can call claim_stale_payouts() directly';
  end if;
  if has_function_privilege('authenticated', 'public.reconcile_payout(uuid,text,text,text)', 'execute') then
    raise exception 'REGRESSION: authenticated can call reconcile_payout() directly -- a client could fabricate a paid outcome';
  end if;
  if has_function_privilege('authenticated', 'public.notify_admins(text,text,text)', 'execute') then
    raise exception 'REGRESSION: authenticated can call notify_admins() directly -- admin notification spam vector';
  end if;
  if not has_function_privilege('authenticated', 'public.admin_resolve_payout(uuid,text,text,text)', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to admin_resolve_payout() -- admin payout resolution is broken (it self-gates via is_admin())';
  end if;
end $$;

-- Automatic payout sweep: cooks must be able to opt out, and the worker-only claim RPC
-- must stay off-limits to normal clients (it inserts real payouts rows with no per-call
-- ownership check — it trusts its own eligibility query instead).
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'stripe_accounts' and column_name = 'auto_payout_enabled'
  ) then
    raise exception 'REGRESSION: stripe_accounts.auto_payout_enabled is missing -- cooks can no longer opt out of automatic payouts';
  end if;
  if has_function_privilege('authenticated', 'public.claim_auto_payouts(integer)', 'execute') then
    raise exception 'REGRESSION: authenticated can call claim_auto_payouts() directly';
  end if;
  if not has_function_privilege('authenticated', 'public.set_payout_preferences(uuid,boolean,integer)', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to set_payout_preferences() -- cooks can no longer manage auto-payout settings';
  end if;
end $$;

-- Payout history/summary RPCs must stay reachable by cooks and keep hiding the raw
-- stripe_transfer_id (my_payouts doesn't select it at all).
do $$
begin
  if not has_function_privilege('authenticated', 'public.my_payouts(uuid,integer)', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to my_payouts() -- payout history is broken';
  end if;
  if not has_function_privilege('authenticated', 'public.my_payout_summary(uuid)', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to my_payout_summary() -- the money screen summary is broken';
  end if;
end $$;

-- Onboarding hardening: cooks are notified on approve/reject, the deprecated JWT-claim
-- service-role check must not have crept back into either function, and the cert-status
-- admin RPC must exist and stay off-limits to non-admin clients (it self-gates via is_admin(),
-- so it's granted broadly to authenticated -- only the negative anon/public check matters here).
do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc where oid = 'public.approve_kitchen(uuid)'::regprocedure;
  if v_src !~ 'notify\(' then
    raise exception 'REGRESSION: approve_kitchen() no longer notifies the applicant';
  end if;
  if v_src ~ 'request\.jwt\.claim\.role' then
    raise exception 'REGRESSION: approve_kitchen() reverted to the deprecated request.jwt.claim.role check';
  end if;
  select prosrc into v_src from pg_proc where oid = 'public.reject_kitchen(uuid,text)'::regprocedure;
  if v_src !~ 'notify\(' then
    raise exception 'REGRESSION: reject_kitchen() no longer notifies the applicant';
  end if;
  if v_src ~ 'request\.jwt\.claim\.role' then
    raise exception 'REGRESSION: reject_kitchen() reverted to the deprecated request.jwt.claim.role check';
  end if;
end $$;

do $$
begin
  if has_function_privilege('anon', 'public.admin_set_cert_status(uuid,text,date)', 'execute') then
    raise exception 'REGRESSION: anon can call admin_set_cert_status() directly';
  end if;
  if has_function_privilege('anon', 'public.nudge_stripe_onboarding()', 'execute') then
    raise exception 'REGRESSION: anon can call nudge_stripe_onboarding() directly';
  end if;
  if has_function_privilege('authenticated', 'public.nudge_stripe_onboarding()', 'execute') then
    raise exception 'REGRESSION: authenticated can call nudge_stripe_onboarding() directly';
  end if;
end $$;

do $$
begin
  if has_function_privilege('anon', 'public.admin_dashboard_metrics(int)', 'execute') then
    raise exception 'REGRESSION: anon can call admin_dashboard_metrics() directly';
  end if;
  if not has_function_privilege('authenticated', 'public.admin_dashboard_metrics(int)', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to admin_dashboard_metrics() -- it self-gates via is_admin(), the launch dashboard is broken';
  end if;
  if (select count(*) from public.admin_dashboard_metrics()) <> 0 then
    raise exception 'REGRESSION: admin_dashboard_metrics() returned rows for a non-admin caller in this test session';
  end if;
end $$;

do $$
begin
  if has_function_privilege('authenticated', 'public.detect_system_health_issues()', 'execute') then
    raise exception 'REGRESSION: authenticated can call detect_system_health_issues() directly -- worker-only RPC exposed';
  end if;
  if has_function_privilege('anon', 'public.detect_system_health_issues()', 'execute') then
    raise exception 'REGRESSION: anon can call detect_system_health_issues() directly';
  end if;
  -- Guarded no-op locally/CI (no pg_cron/pg_net there) -- just confirm it doesn't raise.
  perform public.detect_system_health_issues();
end $$;

do $$
begin
  if has_function_privilege('authenticated', 'public.prune_cron_job_run_details(int)', 'execute') then
    raise exception 'REGRESSION: authenticated can call prune_cron_job_run_details() directly -- worker-only RPC exposed';
  end if;
  if has_function_privilege('anon', 'public.prune_cron_job_run_details(int)', 'execute') then
    raise exception 'REGRESSION: anon can call prune_cron_job_run_details() directly';
  end if;
  -- Guarded no-op locally/CI (no pg_cron there) -- just confirm it doesn't raise.
  perform public.prune_cron_job_run_details();
end $$;

do $$
declare v_src text;
begin
  select prosrc into v_src
  from pg_proc
  where oid = 'public.admin_set_cert_status(uuid,text,date)'::regprocedure;
  if v_src !~ 'reviewed.*p_expires is null' then
    raise exception 'REGRESSION: reviewed certificate no longer requires an expiration date';
  end if;
  if v_src !~ 'reviewed.*p_expires < current_date' then
    raise exception 'REGRESSION: expired certificate can be marked reviewed';
  end if;
  if v_src !~ 'case when p_status = ''unverified'' then null' then
    raise exception 'REGRESSION: unverified certificate can retain a stale expiration date';
  end if;
end $$;

-- Cook order detail must expose the customer id needed by the relationship-gated
-- messaging RPC, while remaining unavailable to anonymous callers.
do $$
declare v_result text;
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'orders'
      and column_name = 'delivery_address_text'
      and data_type = 'text'
  ) then
    raise exception 'REGRESSION: orders.delivery_address_text is missing';
  end if;

  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'orders'
      and column_name = 'delivery_instructions'
      and data_type = 'text'
  ) then
    raise exception 'REGRESSION: orders.delivery_instructions is missing';
  end if;

  select pg_get_function_result('public.kitchen_order_detail(uuid)'::regprocedure) into v_result;
  if v_result !~ 'buyer_id uuid' then
    raise exception 'REGRESSION: kitchen_order_detail() no longer returns buyer_id -- cook-to-customer order messaging is broken';
  end if;
  if v_result !~ 'delivery_address_text text' then
    raise exception 'REGRESSION: kitchen_order_detail() no longer returns the delivery address snapshot';
  end if;
  if v_result !~ 'delivery_instructions text' then
    raise exception 'REGRESSION: kitchen_order_detail() no longer returns customer delivery instructions';
  end if;
  if v_result !~ 'pay_status text' then
    raise exception 'REGRESSION: kitchen_order_detail() no longer returns authoritative payment status';
  end if;
  if has_function_privilege('anon', 'public.kitchen_order_detail(uuid)', 'execute') then
    raise exception 'REGRESSION: anon can call kitchen_order_detail() directly';
  end if;
  if not has_function_privilege('authenticated', 'public.kitchen_order_detail(uuid)', 'execute') then
    raise exception 'REGRESSION: authenticated lost access to kitchen_order_detail()';
  end if;
end $$;

do $$
declare v_src text;
begin
  select pg_get_functiondef('public.update_order_status(uuid,text)'::regprocedure) into v_src;
  if v_src !~ 'pay_status.*paid' then
    raise exception 'REGRESSION: update_order_status() no longer blocks unpaid fulfillment';
  end if;
  if v_src !~ 'delivery_address_text' then
    raise exception 'REGRESSION: update_order_status() no longer blocks delivery fulfillment without an address';
  end if;
end $$;

do $$
declare v_src text;
begin
  select pg_get_functiondef('public.admin_set_in_home_vetting(uuid,boolean,text)'::regprocedure) into v_src;
  if v_src !~ 'backgroundCheck' or v_src !~ 'insuranceExpiresAt' or v_src !~ 'current_date' then
    raise exception 'REGRESSION: in-home approval no longer requires background-check and current insurance evidence';
  end if;
end $$;

do $$
declare v_src text;
begin
  select pg_get_functiondef('public.admin_set_experience_status(uuid,text)'::regprocedure) into v_src;
  if v_src !~ 'starts_at > now' or v_src !~ 'status = ''pending''' or v_src !~ 'check_rate_limit' then
    raise exception 'REGRESSION: experience moderation no longer requires a pending record, future session, and rate limit';
  end if;
end $$;

do $$
declare v_src text;
begin
  if to_regprocedure('public.finalize_order_cancel(uuid,boolean,text)') is null then
    raise exception 'REGRESSION: reason-aware finalize_order_cancel() is missing';
  end if;
  select prosrc into v_src from pg_proc where oid = 'public.finalize_order_cancel(uuid,boolean,text)'::regprocedure;
  if v_src !~ 'v_reason' or v_src !~ 'Reason:' then
    raise exception 'REGRESSION: order cancellation reason is no longer included in the customer notification';
  end if;
  if has_function_privilege('authenticated', 'public.finalize_order_cancel(uuid,boolean,text)', 'execute') then
    raise exception 'REGRESSION: authenticated can call service-only finalize_order_cancel()';
  end if;
end $$;

-- Disclosure editing: cooks must be able to backfill ingredients/allergens on existing meals,
-- the gate must stay (ingredients + explicit review), anon must never call it, and
-- update_meal() must not wipe the description when the caller omits it.
do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc
  where oid = 'public.set_meal_disclosure(uuid,text,text[],boolean)'::regprocedure;
  if v_src !~ 'list the meal ingredients' or v_src !~ 'confirm the allergen review' or v_src !~ 'is_active_kitchen_owner' then
    raise exception 'REGRESSION: set_meal_disclosure() lost its ingredient/review/ownership checks';
  end if;
  if has_function_privilege('anon', 'public.set_meal_disclosure(uuid,text,text[],boolean)', 'execute') then
    raise exception 'REGRESSION: anonymous users can edit meal disclosures';
  end if;
  if (select prosrc from pg_proc where oid = 'public.update_meal(uuid,text,text,integer,integer,text[],text)'::regprocedure)
     !~ 'p_description is null then description' then
    raise exception 'REGRESSION: update_meal() wipes the description when it is omitted';
  end if;
  if not exists (
    select 1 from pg_proc p, unnest(p.proargnames) n where p.oid = 'public.my_meals()'::regprocedure and n = 'allergen_reviewed_at'
  ) then
    raise exception 'REGRESSION: my_meals() no longer returns disclosure status';
  end if;
end $$;

do $$
begin
  if (select count(*) from pg_constraint where conrelid = 'public.meals'::regclass and conname = any(array[
    'meals_public_name_length', 'meals_public_description_length', 'meals_public_price_range',
    'meals_public_serves_range', 'meals_public_ingredients_length', 'meals_public_tags_count',
    'meals_public_allergens_allowlist'
  ])) <> 7 or not exists (
    select 1 from pg_constraint where conrelid = 'public.meals'::regclass
      and conname = 'meals_public_name_length'
      and pg_get_constraintdef(oid) ~ 'char_length.*120'
  ) or not exists (
    select 1 from pg_constraint where conrelid = 'public.meals'::regclass
      and conname = 'meals_public_price_range'
      and pg_get_constraintdef(oid) ~ '100000000'
  ) or not exists (
    select 1 from pg_constraint where conrelid = 'public.meals'::regclass
      and conname = 'meals_public_ingredients_length'
      and pg_get_constraintdef(oid) ~ '5000'
  ) then
    raise exception 'REGRESSION: public meal input limits are no longer enforced at the database';
  end if;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.reviews'::regclass
      and conname = 'reviews_body_length'
      and pg_get_constraintdef(oid) ~ 'char_length\(body\) <= 2000'
  ) then
    raise exception 'REGRESSION: review body length is no longer bounded at the database';
  end if;
end $$;

do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc
  where oid = 'public.admin_ticket_detail(uuid)'::regprocedure;
  if v_src !~ 'author_kind' or v_src !~ 'reporter_id' or v_src !~ '''cook''' then
    raise exception 'REGRESSION: admin ticket detail no longer distinguishes reporter and cook messages';
  end if;
end $$;

-- RFQ balance collection must retain an ambiguous Stripe outcome and serialize claims.
do $$
declare v_reserve text; v_finalize text; v_claim text;
begin
  select prosrc into v_reserve from pg_proc where oid = 'public.reserve_balance_charge(uuid)'::regprocedure;
  select prosrc into v_finalize from pg_proc where oid = 'public.finalize_balance_charge(uuid,text,boolean)'::regprocedure;
  select prosrc into v_claim from pg_proc where oid = 'public.claim_ambiguous_balance_charges(interval,integer)'::regprocedure;
  if v_reserve !~ 'balance_charge_status = ''charging''' or v_reserve !~ '''charging'', ''ambiguous''' then
    raise exception 'REGRESSION: booking balance reservation no longer persists or respects an active charge claim';
  end if;
  if v_finalize !~ 'balance_charge_status = ''paid''' or v_finalize !~ 'balance_charge_status = ''failed''' then
    raise exception 'REGRESSION: booking balance finalization no longer records the authoritative outcome';
  end if;
  if v_claim !~ 'for update skip locked' or v_claim !~ 'balance_charge_reconcile_attempts' then
    raise exception 'REGRESSION: ambiguous booking balance reconciliation is no longer concurrency-safe';
  end if;
  if has_function_privilege('authenticated', 'public.reserve_balance_charge(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.mark_balance_charge_ambiguous(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.claim_ambiguous_balance_charges(interval,integer)', 'execute') then
    raise exception 'REGRESSION: booking balance service RPCs are exposed to authenticated users';
  end if;
  if not exists (
    select 1 from pg_constraint where conrelid = 'public.bookings'::regclass
      and conname = 'bookings_balance_charge_status_check'
      and pg_get_constraintdef(oid) ~ 'ambiguous'
  ) then
    raise exception 'REGRESSION: booking balance charge states are no longer constrained';
  end if;
  if not exists (
    select 1 from pg_proc p, unnest(p.proargnames) n
    where p.oid = 'public.admin_booking_detail(uuid)'::regprocedure and n = 'balance_charge_status'
  ) then
    raise exception 'REGRESSION: admin booking detail no longer exposes balance charge status';
  end if;
end $$;

do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc where oid = 'public.create_experience_booking(uuid,uuid,integer)'::regprocedure;
  if v_src !~ 'confirmed.*in_progress.*completed' or v_src !~ 'alreadyPaid' then
    raise exception 'REGRESSION: experience booking no longer reuses an existing active customer booking';
  end if;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_indexes where schemaname='public' and tablename='subscriptions'
      and indexname='subscriptions_one_active_plan_per_customer'
      and indexdef ~ 'customer_id, plan_id' and indexdef ~ 'cancelled' and indexdef ~ 'completed'
  ) then
    raise exception 'REGRESSION: concurrent active plan subscription guard is missing';
  end if;
end $$;

do $$
declare v_src text;
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'subscriptions' and column_name = 'delivery_address_text'
  ) or not exists (
    select 1 from pg_trigger
    where tgrelid = 'public.orders'::regclass and tgname = 'orders_snapshot_subscription_address' and not tgisinternal
  ) then
    raise exception 'REGRESSION: subscription delivery address snapshots are not wired into cycle orders';
  end if;
  select prosrc into v_src from pg_proc where oid = 'public.snapshot_subscription_order_address()'::regprocedure;
  if v_src !~ 'delivery subscription has no address snapshot' or v_src !~ 'subscription_cycles' then
    raise exception 'REGRESSION: generated delivery orders can lose their subscription address snapshot';
  end if;
  if has_function_privilege('authenticated', 'public.snapshot_subscription_order_address()', 'execute') then
    raise exception 'REGRESSION: subscription address trigger function is client-executable';
  end if;
end $$;

-- Private chat attachments must remain non-public, have no direct client write path, and
-- permit signed reads only when the caller belongs to the path's conversation.
do $$
declare v_policy text; v_trigger text; v_sender text;
begin
  if not exists (
    select 1 from storage.buckets
    where id = 'message-attachments' and public = false and file_size_limit = 8388608
  ) then
    raise exception 'REGRESSION: private message attachment bucket is missing or public';
  end if;
  if exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and roles && array['anon'::name, 'authenticated'::name]
      and cmd in ('INSERT', 'UPDATE', 'ALL')
      and (coalesce(qual, '') ~ 'message-attachments' or coalesce(with_check, '') ~ 'message-attachments')
  ) then
    raise exception 'REGRESSION: clients can write directly to private message attachments';
  end if;
  select coalesce(qual, '') into v_policy
  from pg_policies
  where schemaname = 'storage' and tablename = 'objects'
    and policyname = 'message_attachments_read_participant' and cmd = 'SELECT';
  if v_policy !~ 'message_threads' or v_policy !~ 'customer_id' or v_policy !~ 'is_kitchen_owner' then
    raise exception 'REGRESSION: message attachment reads are no longer participant scoped';
  end if;
  select prosrc into v_trigger from pg_proc where oid = 'public.on_message_insert()'::regprocedure;
  if v_trigger !~ 'new.kind = ''image''' or v_trigger !~ '''Photo''' then
    raise exception 'REGRESSION: private attachment paths can leak into message previews';
  end if;
  select prosrc into v_sender from pg_proc where oid = 'public.send_message_attachment(uuid,text)'::regprocedure;
  if v_sender !~ 'trusted_msg_kind' or v_sender !~ 'invalid attachment path' or v_sender !~ 'message_blocks' then
    raise exception 'REGRESSION: attachment send RPC lost path, participant, or block validation';
  end if;
  select prosrc into v_trigger from pg_proc where oid = 'public.enforce_message_kind()'::regprocedure;
  if v_trigger !~ '''image''' or v_trigger !~ 'trusted_msg_kind' then
    raise exception 'REGRESSION: direct image-message inserts are no longer rejected';
  end if;
  if has_function_privilege('anon', 'public.send_message_attachment(uuid,text)', 'execute') then
    raise exception 'REGRESSION: anonymous users can send message attachments';
  end if;
end $$;

-- Admin sign-up summary (20261206190000): admin-only, counts only, bounded, zero-filled.
do $$
declare
  v_admin uuid := gen_random_uuid();
  v_user1 uuid := gen_random_uuid();
  v_user2 uuid := gen_random_uuid();
  v_today date := (pg_catalog.now() at time zone 'America/Chicago')::date;
  v_n int;
  v_first date;
  v_today_accounts bigint;
begin
  if has_function_privilege('anon', 'public.admin_signup_summary(int)', 'execute')
     or has_function_privilege('anon', 'public.admin_recent_signups(int)', 'execute') then
    raise exception 'REGRESSION: anon can call the admin sign-up functions directly';
  end if;
  if not has_function_privilege('authenticated', 'public.admin_signup_summary(int)', 'execute')
     or not has_function_privilege('authenticated', 'public.admin_recent_signups(int)', 'execute') then
    raise exception 'REGRESSION: authenticated lost the admin sign-up functions -- they self-gate via is_admin(), the dashboard card is broken';
  end if;
  -- counts and names only: the declared result types are the guarantee, not a text search
  if pg_get_function_result('public.admin_signup_summary(int)'::regprocedure)
     <> 'TABLE(day date, new_accounts bigint, new_waitlist bigint, new_cook_applications bigint)' then
    raise exception 'REGRESSION: admin_signup_summary() result shape changed';
  end if;
  if pg_get_function_result('public.admin_recent_signups(int)'::regprocedure)
     <> 'TABLE(user_id uuid, display_name text, role text, created_at timestamp with time zone)' then
    raise exception 'REGRESSION: admin_recent_signups() result shape changed (it must never return email)';
  end if;

  -- no session: not an admin, zero rows from both
  if (select count(*) from public.admin_signup_summary(14)) <> 0 or (select count(*) from public.admin_recent_signups(8)) <> 0 then
    raise exception 'REGRESSION: the admin sign-up functions returned rows for a non-admin caller';
  end if;

  insert into auth.users (id, email, aud, role, raw_user_meta_data) values
    (v_admin, 'signup-admin@example.invalid', 'authenticated', 'authenticated', '{"display_name": "signup admin"}'::jsonb),
    (v_user1, 'signup-user1@example.invalid', 'authenticated', 'authenticated', '{"display_name": "signup user one"}'::jsonb),
    (v_user2, 'signup-user2@example.invalid', 'authenticated', 'authenticated', '{"display_name": "signup user two"}'::jsonb);
  insert into public.profiles (id, display_name) values (v_admin, 'signup admin') on conflict (id) do nothing;
  insert into public.profiles (id, display_name) values (v_user1, 'signup user one') on conflict (id) do nothing;
  insert into public.profiles (id, display_name) values (v_user2, 'signup user two') on conflict (id) do nothing;
  perform pg_catalog.set_config('app.privileged', 'on', true);
  update public.profiles set role = 'admin' where id = v_admin;

  -- a non-admin session still gets nothing
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_user1, 'role', 'authenticated')::text, true);
  if (select count(*) from public.admin_signup_summary(14)) <> 0 or (select count(*) from public.admin_recent_signups(8)) <> 0 then
    raise exception 'REGRESSION: a signed-in non-admin can read the sign-up summary';
  end if;

  -- an admin session: bounded, zero-filled, newest first, includes today
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_admin, 'role', 'authenticated')::text, true);
  select count(*) into v_n from public.admin_signup_summary(1000);
  if v_n <> 90 then raise exception 'REGRESSION: admin_signup_summary(1000) returned % rows, expected the 90-day cap', v_n; end if;
  select count(*) into v_n from public.admin_signup_summary(0);
  if v_n <> 1 then raise exception 'REGRESSION: admin_signup_summary(0) returned % rows, expected 1', v_n; end if;
  select count(*) into v_n from public.admin_signup_summary(-5);
  if v_n <> 1 then raise exception 'REGRESSION: admin_signup_summary(-5) returned % rows, expected 1', v_n; end if;
  select count(*) into v_n from public.admin_signup_summary(null);
  if v_n <> 14 then raise exception 'REGRESSION: admin_signup_summary(null) returned % rows, expected 14', v_n; end if;
  select s.day, s.new_accounts into v_first, v_today_accounts from public.admin_signup_summary(14) s order by s.day desc limit 1;
  if v_first <> v_today then raise exception 'REGRESSION: the first summary day is %, expected today (Central) %', v_first, v_today; end if;
  if v_today_accounts < 3 then raise exception 'REGRESSION: today shows % new accounts, expected at least the 3 created here', v_today_accounts; end if;
  select count(*) into v_n from public.admin_recent_signups(1000);
  if v_n > 50 then raise exception 'REGRESSION: admin_recent_signups(1000) returned % rows, expected at most 50', v_n; end if;
  select count(*) into v_n from public.admin_recent_signups(2);
  if v_n <> 2 then raise exception 'REGRESSION: admin_recent_signups(2) returned % rows, expected 2', v_n; end if;

  perform pg_catalog.set_config('request.jwt.claims', '', true);
end $$;

-- Clients never write kitchens, meals, plans or plan_items directly (20261208210000): a signed-in
-- user could otherwise create a kitchen that is already 'verified'. The application function, the
-- supported way in, must still work and must create a 'pending' kitchen.
do $$
declare
  v_user uuid := gen_random_uuid();
  v_kitchen uuid;
  t text;
  p text;
  stmt text;
begin
  foreach t in array array['kitchens', 'meals', 'plans', 'plan_items'] loop
    foreach p in array array['anon', 'authenticated'] loop
      if has_table_privilege(p, 'public.' || t, 'insert, delete, truncate')
         or has_any_column_privilege(p, 'public.' || t, 'insert, update') then
        raise exception 'REGRESSION: % can write % directly again', p, t;
      end if;
    end loop;
  end loop;
  if exists (select 1 from pg_policies where schemaname = 'public'
             and tablename in ('kitchens', 'meals', 'plans', 'plan_items') and cmd <> 'SELECT') then
    raise exception 'REGRESSION: a write policy is back on a listing table';
  end if;

  insert into auth.users (id, email, aud, role, raw_user_meta_data) values
    (v_user, 'direct-write@example.invalid', 'authenticated', 'authenticated', '{"display_name": "direct write"}'::jsonb);
  insert into public.profiles (id, display_name) values (v_user, 'direct write') on conflict (id) do nothing;
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  set local role authenticated;

  foreach stmt in array array[
    format('insert into public.kitchens (owner_id, name, slug, verification_status, availability) values (%L, %L, %L, %L, %L)',
           v_user, 'self verified', 'self-verified-probe', 'verified', 'open'),
    'update public.kitchens set name = name',
    'update public.meals set allergen_reviewed_at = now()',
    'update public.plans set status = status',
    'delete from public.plan_items'
  ] loop
    begin
      execute stmt;
      raise exception 'REGRESSION: a signed-in user ran: %', stmt;
    exception when insufficient_privilege then
      null;
    end;
  end loop;

  v_kitchen := public.request_prepper_application(
    p_kitchen_name => 'Direct Write Kitchen', p_food_handler_cert => 'TEST-123',
    p_agreement_version => '2026-12-draft-3',
    p_address_line1 => '1 Test Street', p_address_city => 'Testville', p_address_region => 'AL',
    p_address_postal_code => '35000', p_address_country => 'US');
  reset role;

  if (select verification_status::text from public.kitchens where id = v_kitchen) is distinct from 'pending' then
    raise exception 'REGRESSION: an application no longer creates a pending kitchen';
  end if;
  perform pg_catalog.set_config('request.jwt.claims', '', true);
end $$;

-- Cook Agreement (20261209010000 record, 20261209020000 gate): a kitchen whose owner has not
-- accepted the version in force takes no new money. Each gated path is refused and then allowed
-- once the cook accepts; work already placed or charged keeps going; the rpcs refuse what the
-- contract says. Three phases: nothing accepted, accepted, then a newer version is published.
do $$
declare
  v_cook uuid := gen_random_uuid();
  v_cust uuid := gen_random_uuid();
  v_cust2 uuid := gen_random_uuid();
  v_applicant uuid := gen_random_uuid();
  v_current text;
  v_k uuid; v_meal uuid; v_plan uuid; v_plan2 uuid; v_req uuid; v_req_plan uuid; v_quote uuid;
  v_exp uuid; v_sess uuid; v_order uuid; v_sub uuid; v_sub2 uuid; v_box uuid; v_box2 uuid;
  v_open uuid; v_open2 uuid; v_closed uuid; v_boxcycle uuid;
  v_applied uuid; v_booking uuid; v_version text;
  v_early uuid; v_box2cycle uuid; v_waitlisted uuid; v_exp_booking uuid; v_n_cycle uuid;
  v_n int; v_rec record; v_json jsonb; v_tables text[];
begin
  -- contract and grants
  v_current := public.current_cook_agreement_version();
  if v_current is distinct from '2026-12-draft-3'
     or (select text_sha256 from public.cook_agreement_versions where version = v_current)
        is distinct from 'f22b27e7c0f4881ca9d500cc08e320b6e790f9bb7b1393f3264645e2061f68ef' then
    raise exception 'REGRESSION: the current Cook Agreement version or its text hash drifted from src/lib/cookAgreement.ts';
  end if;
  if has_function_privilege('anon', 'public.my_cook_agreement_status()', 'execute')
     or has_function_privilege('anon', 'public.accept_cook_agreement(text)', 'execute')
     or not has_function_privilege('authenticated', 'public.my_cook_agreement_status()', 'execute')
     or not has_function_privilege('authenticated', 'public.accept_cook_agreement(text)', 'execute') then
    raise exception 'REGRESSION: the cook agreement rpcs are not authenticated-only';
  end if;
  if has_function_privilege('authenticated', 'public.has_current_cook_agreement(uuid)', 'execute')
     or has_function_privilege('anon', 'public.has_current_cook_agreement(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.require_cook_agreement_for_new_sale()', 'execute')
     or has_function_privilege('authenticated', 'public.is_kitchen_orderable_ignoring_agreement(uuid)', 'execute')
     or has_function_privilege('anon', 'public.is_kitchen_orderable_ignoring_agreement(uuid)', 'execute') then
    raise exception 'REGRESSION: internal cook agreement helpers are exposed to clients';
  end if;
  -- subscribe-plan (service role) checks it before returning an existing subscription
  if not has_function_privilege('service_role', 'public.is_kitchen_orderable_ignoring_agreement(uuid)', 'execute') then
    raise exception 'REGRESSION: subscribe-plan cannot run is_kitchen_orderable_ignoring_agreement()';
  end if;
  if has_table_privilege('authenticated', 'public.cook_agreement_acceptances', 'insert, update, delete, truncate')
     or has_table_privilege('service_role', 'public.cook_agreement_acceptances', 'insert, update, delete, truncate')
     or has_table_privilege('anon', 'public.cook_agreement_acceptances', 'select')
     or has_table_privilege('authenticated', 'public.cook_agreement_versions', 'insert, update, delete, truncate') then
    raise exception 'REGRESSION: a client role can write the cook agreement record';
  end if;
  -- the gate sits only where a new sale starts: never on payouts, refunds, messages or bookings
  select array_agg(c.relname::text order by c.relname) into v_tables
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  where t.tgfoid = 'public.require_cook_agreement_for_new_sale()'::regprocedure;
  if v_tables is distinct from array['orders', 'quotes', 'service_requests', 'subscriptions'] then
    raise exception 'REGRESSION: the cook agreement sale gate moved to other tables: %', v_tables;
  end if;

  -- fixtures: a verified, open kitchen with payouts, a live meal, two plans, an experience session,
  -- two customers and an applicant with no kitchen
  insert into auth.users (id, email, aud, role, raw_user_meta_data) values
    (v_cook, 'agreement-cook@example.invalid', 'authenticated', 'authenticated', '{"display_name": "agreement cook"}'::jsonb),
    (v_cust, 'agreement-customer@example.invalid', 'authenticated', 'authenticated', '{"display_name": "agreement customer"}'::jsonb),
    (v_cust2, 'agreement-customer2@example.invalid', 'authenticated', 'authenticated', '{"display_name": "agreement customer two"}'::jsonb),
    (v_applicant, 'agreement-applicant@example.invalid', 'authenticated', 'authenticated', '{"display_name": "agreement applicant"}'::jsonb);
  insert into public.profiles (id, display_name) values
    (v_cook, 'agreement cook'), (v_cust, 'agreement customer'), (v_cust2, 'agreement customer two'),
    (v_applicant, 'agreement applicant')
  on conflict (id) do nothing;
  perform pg_catalog.set_config('app.privileged', 'on', true);
  insert into public.kitchens (owner_id, name, slug, availability, verification_status)
  values (v_cook, 'Agreement Kitchen', 'agreement-kitchen-' || substr(v_cook::text, 1, 8), 'open', 'verified')
  returning id into v_k;
  insert into public.stripe_accounts (kitchen_id, stripe_account_id, charges_enabled, payouts_enabled)
  values (v_k, 'acct_agreement_' || substr(v_cook::text, 1, 8), true, true);
  insert into public.meals (kitchen_id, name, slug, price_cents, status, ingredients, allergen_reviewed_at)
  values (v_k, 'Agreement meal', 'agreement-meal', 1200, 'live', 'rice', now()) returning id into v_meal;
  insert into public.plans (kitchen_id, name, price_cents, status, fulfillment)
  values (v_k, 'Agreement plan', 5000, 'active', 'pickup') returning id into v_plan;
  insert into public.plans (kitchen_id, name, price_cents, status, fulfillment)
  values (v_k, 'Agreement plan two', 5000, 'active', 'pickup') returning id into v_plan2;
  insert into public.plan_items (plan_id, meal_id, qty) values (v_plan, v_meal, 1), (v_plan2, v_meal, 1);
  insert into public.experiences (kitchen_id, title, status, price_model, per_person_cents)
  values (v_k, 'Agreement class', 'published', 'per_person', 3000) returning id into v_exp;
  insert into public.experience_sessions (experience_id, kitchen_id, starts_at, capacity)
  values (v_exp, v_k, now() + interval '7 days', 8) returning id into v_sess;
  perform pg_catalog.set_config('app.privileged', '', true);
  insert into public.service_requests (customer_id, category, event_date)
  values (v_cust, 'private_dinner', current_date + 14) returning id into v_req;
  insert into public.service_requests (customer_id, category, event_date)
  values (v_cust, 'meal_plan', current_date + 14) returning id into v_req_plan;
  -- a box is not refused at sign-up (it has no single kitchen); its cycles are gated below
  insert into public.subscriptions (customer_id, kind, lifecycle, status, fulfillment, billing_anchor, next_cycle_date)
  values (v_cust, 'box', 'active', 'active', 'pickup', current_date + 30, current_date + 30) returning id into v_box;
  insert into public.subscriptions (customer_id, kind, lifecycle, status, fulfillment, billing_anchor, next_cycle_date)
  values (v_cust2, 'box', 'active', 'active', 'pickup', current_date + 3, current_date + 3) returning id into v_box2;
  insert into public.subscription_box_items (subscription_id, meal_id, kitchen_id, qty, unit_price_cents)
  values (v_box, v_meal, v_k, 2, 1200), (v_box2, v_meal, v_k, 2, 1200);

  -- ===== phase 1: the cook has accepted nothing (every existing cook right after the migration)
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select count(*) into v_n from public.my_cook_agreement_status()
  where kitchen_id = v_k and current_version = v_current and accepted = false;
  reset role;
  if v_n <> 1 then raise exception 'REGRESSION: my_cook_agreement_status() does not report the unaccepted kitchen'; end if;

  if public.has_current_cook_agreement(v_k) or public.is_kitchen_orderable(v_k) then
    raise exception 'REGRESSION: a kitchen without a current Cook Agreement acceptance is orderable';
  end if;
  if not public.is_kitchen_orderable_ignoring_agreement(v_k) then
    raise exception 'REGRESSION: is_kitchen_orderable_ignoring_agreement() depends on the Cook Agreement';
  end if;
  perform pg_catalog.set_config('request.jwt.claims', '', true);
  set local role anon;
  select count(*) into v_n from public.meals where id = v_meal;
  reset role;
  if v_n <> 0 then raise exception 'REGRESSION: buyers see meals of a kitchen without a current Cook Agreement acceptance'; end if;

  begin
    insert into public.orders (customer_id, kitchen_id, method, pay_status, subtotal_cents, service_fee_cents, total_cents, idempotency_key)
    values (v_cust, v_k, 'card', 'unpaid', 1000, 100, 1100, 'agreement-unpaid-1');
    raise exception 'REGRESSION: a new unpaid order was created for a kitchen without a current Cook Agreement acceptance';
  exception when sqlstate 'P0016' then
    if sqlerrm !~ 'cook_agreement_required' then raise exception 'REGRESSION: order refusal lost its token: %', sqlerrm; end if;
  end;
  -- money already taken is always recorded (reconcile_paid_pi and reconcile_invoice insert paid orders)
  insert into public.orders (customer_id, kitchen_id, status, method, pay_status, subtotal_cents, service_fee_cents, total_cents, idempotency_key)
  values (v_cust, v_k, 'confirmed', 'card', 'paid', 1000, 100, 1100, 'agreement-paid-1');

  begin
    insert into public.quotes (request_id, kitchen_id, amount_cents, deposit_cents) values (v_req, v_k, 2000, 500);
    raise exception 'REGRESSION: a new quote was created for a kitchen without a current Cook Agreement acceptance';
  exception when sqlstate 'P0016' then
    if sqlerrm !~ 'cook_agreement_required' then raise exception 'REGRESSION: quote refusal lost its token: %', sqlerrm; end if;
  end;

  begin
    insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle, status, kind, fulfillment, billing_anchor, next_cycle_date)
    values (v_cust, v_k, v_plan, 'active', 'active', 'weekly', 'pickup', current_date + 3, current_date + 3);
    raise exception 'REGRESSION: a new plan subscription was created for a kitchen without a current Cook Agreement acceptance';
  exception when sqlstate 'P0016' then
    if sqlerrm !~ 'cook_agreement_required' then raise exception 'REGRESSION: subscription refusal lost its token: %', sqlerrm; end if;
  end;

  begin
    update public.service_requests set fulfilled_plan_id = v_plan, status = 'accepted' where id = v_req_plan;
    raise exception 'REGRESSION: a plan request was fulfilled by a kitchen without a current Cook Agreement acceptance';
  exception when sqlstate 'P0016' then
    if sqlerrm !~ 'cook_agreement_required' then raise exception 'REGRESSION: plan-request refusal lost its token: %', sqlerrm; end if;
  end;

  begin
    perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform public.create_experience_booking(v_exp, v_sess, 2);
    raise exception 'REGRESSION: an experience was booked from a kitchen without a current Cook Agreement acceptance';
  exception when others then
    if sqlerrm !~ 'not taking bookings' then raise; end if;
  end;

  -- rpc refusals: no kitchen, an outdated or missing version; no direct writes
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_applicant, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select count(*) into v_n from public.my_cook_agreement_status();
  reset role;
  if v_n <> 0 then raise exception 'REGRESSION: my_cook_agreement_status() returns rows for a user with no kitchen'; end if;
  begin
    set local role authenticated;
    perform public.accept_cook_agreement(v_current);
    raise exception 'REGRESSION: accept_cook_agreement() accepted for a user with no kitchen';
  exception when others then
    if sqlerrm <> 'no_kitchen' then raise; end if;
  end;
  foreach v_version in array array['2026-07-v1', null] loop
    begin
      set local role authenticated;
      v_applied := public.request_prepper_application(
        p_kitchen_name => 'Agreement Applicant Kitchen', p_food_handler_cert => 'TEST-123',
        p_agreement_version => v_version,
        p_address_line1 => '1 Test Street', p_address_city => 'Testville', p_address_region => 'AL',
        p_address_postal_code => '35000', p_address_country => 'US');
      raise exception 'REGRESSION: an application with Cook Agreement version % was accepted', coalesce(v_version, 'NULL');
    exception when others then
      if sqlerrm <> 'agreement_version_outdated' then raise; end if;
    end;
  end loop;
  set local role authenticated;
  v_applied := public.request_prepper_application(
    p_kitchen_name => 'Agreement Applicant Kitchen', p_food_handler_cert => 'TEST-123',
    p_agreement_version => v_current,
    p_address_line1 => '1 Test Street', p_address_city => 'Testville', p_address_region => 'AL',
    p_address_postal_code => '35000', p_address_country => 'US');
  select count(*) into v_n from public.my_cook_agreement_status()
  where kitchen_id = v_applied and current_version = v_current and accepted;
  reset role;
  if v_n <> 1 or (select count(*) from public.cook_agreement_acceptances
                  where kitchen_id = v_applied and user_id = v_applicant and version = v_current) <> 1 then
    raise exception 'REGRESSION: an application no longer records the Cook Agreement acceptance';
  end if;

  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  foreach v_version in array array['2026-07-v1', null] loop
    begin
      set local role authenticated;
      perform public.accept_cook_agreement(v_version);
      raise exception 'REGRESSION: accept_cook_agreement() took version %', coalesce(v_version, 'NULL');
    exception when others then
      if sqlerrm <> 'agreement_version_outdated' then raise; end if;
    end;
  end loop;
  begin
    set local role authenticated;
    insert into public.cook_agreement_acceptances (kitchen_id, user_id, version) values (v_k, v_cook, v_current);
    raise exception 'REGRESSION: a cook wrote their own Cook Agreement acceptance';
  exception when insufficient_privilege then
    null;
  end;
  reset role;
  if public.has_current_cook_agreement(v_k) then
    raise exception 'REGRESSION: a refused acceptance was recorded';
  end if;

  -- ===== phase 2: the cook accepts; every gated path opens
  set local role authenticated;
  perform public.accept_cook_agreement(v_current);
  perform public.accept_cook_agreement(v_current);  -- a repeat is a no-op
  select count(*) into v_n from public.cook_agreement_acceptances where kitchen_id = v_k;  -- owner reads own rows
  reset role;
  if v_n <> 1 or (select count(*) from public.audit_log where entity_id = v_k and action = 'cook_agreement_accepted') <> 1 then
    raise exception 'REGRESSION: accept_cook_agreement() did not record exactly one acceptance and audit row';
  end if;
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select count(*) into v_n from public.cook_agreement_acceptances where kitchen_id = v_k;
  reset role;
  if v_n <> 0 then raise exception 'REGRESSION: another user can read a kitchen''s Cook Agreement acceptances'; end if;
  begin
    update public.cook_agreement_acceptances set accepted_at = accepted_at where kitchen_id = v_k;
    raise exception 'REGRESSION: a Cook Agreement acceptance was changed';
  exception when others then
    if sqlerrm !~ 'append-only' then raise; end if;
  end;

  if not public.has_current_cook_agreement(v_k) or not public.is_kitchen_orderable(v_k) then
    raise exception 'REGRESSION: accepting the current Cook Agreement did not make the kitchen orderable';
  end if;
  perform pg_catalog.set_config('request.jwt.claims', '', true);
  set local role anon;
  select count(*) into v_n from public.meals where id = v_meal;
  reset role;
  if v_n <> 1 then raise exception 'REGRESSION: an accepted kitchen''s live meal is hidden from buyers'; end if;

  insert into public.orders (customer_id, kitchen_id, method, pay_status, subtotal_cents, service_fee_cents, total_cents, idempotency_key)
  values (v_cust, v_k, 'card', 'unpaid', 1000, 100, 1100, 'agreement-unpaid-2') returning id into v_order;
  insert into public.quotes (request_id, kitchen_id, amount_cents, deposit_cents) values (v_req, v_k, 2000, 500)
  returning id into v_quote;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle, status, kind, fulfillment, billing_anchor, next_cycle_date)
  values (v_cust, v_k, v_plan, 'active', 'active', 'weekly', 'pickup', current_date + 3, current_date + 3) returning id into v_sub;
  insert into public.subscriptions (customer_id, kitchen_id, plan_id, lifecycle, status, kind, fulfillment, billing_anchor, next_cycle_date)
  values (v_cust, v_k, v_plan2, 'active', 'active', 'weekly', 'pickup', current_date + 30, current_date + 30) returning id into v_sub2;
  update public.service_requests set fulfilled_plan_id = v_plan, status = 'accepted' where id = v_req_plan;
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
  set local role authenticated;
  v_json := public.create_experience_booking(v_exp, v_sess, 2);
  reset role;
  if v_json ->> 'bookingId' is null then raise exception 'REGRESSION: an accepted kitchen''s experience cannot be booked'; end if;
  v_exp_booking := (v_json ->> 'bookingId')::uuid;

  -- cycles opened while the cook was current: one past its selection deadline, one closed and
  -- awaiting the charge worker, a box cycle past its deadline holding capacity, and a plan cycle
  -- skipped for capacity (waitlisted)
  perform pg_catalog.set_config('app.system_write', 'on', true);
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status)
  values (v_sub2, v_k, current_date + 1, current_date + 7, current_date + 1, current_date, now() - interval '1 hour', 'selection_open')
  returning id into v_open;
  perform public.reserve_capacity(v_k, current_date + 1, 1, 'cycle', v_open);
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline,
                                          status, subtotal_cents, service_fee_cents, total_cents)
  values (v_sub2, v_k, current_date - 6, current_date, current_date, current_date, now() - interval '2 days', 'selection_closed', 5000, 500, 5500)
  returning id into v_closed;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status, is_box)
  values (v_box, null, current_date + 1, current_date + 7, current_date + 1, current_date, now() - interval '1 hour', 'selection_open', true)
  returning id into v_boxcycle;
  insert into public.subscription_cycle_items (cycle_id, meal_id, qty, kitchen_id, unit_price_cents) values (v_boxcycle, v_meal, 2, v_k, 1200);
  perform public.reserve_capacity(v_k, current_date + 1, 2, 'cycle', v_boxcycle);
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline,
                                          status, skipped, payment_status, total_cents)
  values (v_sub2, v_k, current_date + 4, current_date + 10, current_date + 4, current_date + 2, now() + interval '2 days',
          'skipped', true, 'skipped', 0)
  returning id into v_waitlisted;
  -- a real waitlisted cycle always carries this event; promote_waitlisted_cycles reopens only capacity and Cook Agreement skips
  insert into public.subscription_events (subscription_id, cycle_id, event, to_status, actor) values (v_sub2, v_waitlisted, 'capacity_full', 'skipped', 'system');

  -- ===== phase 3: a newer version is published; the cook is no longer current
  insert into public.cook_agreement_versions (version, text_sha256, effective_at)
  values ('agreement-test-next', repeat('0', 64), now() - interval '1 second');
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select count(*) into v_n from public.my_cook_agreement_status()
  where kitchen_id = v_k and current_version = 'agreement-test-next' and not accepted;
  begin
    perform public.accept_cook_agreement(v_current);
    raise exception 'REGRESSION: accept_cook_agreement() took a superseded version';
  exception when others then
    if sqlerrm <> 'agreement_version_outdated' then raise; end if;
  end;
  reset role;
  if v_n <> 1 or public.is_kitchen_orderable(v_k) then
    raise exception 'REGRESSION: a new Cook Agreement version did not require re-acceptance';
  end if;

  begin
    update public.quotes set amount_cents = 2500 where id = v_quote;
    raise exception 'REGRESSION: a quote was revised by a cook without a current Cook Agreement acceptance';
  exception when sqlstate 'P0016' then
    if sqlerrm !~ 'cook_agreement_required' then raise exception 'REGRESSION: quote revision refusal lost its token: %', sqlerrm; end if;
  end;
  update public.quotes set note = 'same price' where id = v_quote;  -- a plain update that keeps the price passes
  -- submit-quote upserts; the upsert runs the BEFORE INSERT trigger, so re-sending the same pending
  -- quote is refused as well (intended: every send from submit-quote needs a current acceptance)
  begin
    insert into public.quotes (request_id, kitchen_id, amount_cents, deposit_cents, note, status)
    values (v_req, v_k, 2000, 500, 'same price', 'pending')
    on conflict (request_id, kitchen_id) do update
      set amount_cents = excluded.amount_cents, deposit_cents = excluded.deposit_cents, note = excluded.note, status = excluded.status;
    raise exception 'REGRESSION: submit-quote''s upsert re-sent a quote for a cook without a current Cook Agreement acceptance';
  exception when sqlstate 'P0016' then
    if sqlerrm !~ 'cook_agreement_required' then raise exception 'REGRESSION: quote re-send refusal lost its token: %', sqlerrm; end if;
  end;

  -- a retry of the customer's existing experience booking gets it back; a new booking is refused
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
  begin
    set local role authenticated;
    v_json := public.create_experience_booking(v_exp, v_sess, 2);
    reset role;
  exception when others then
    raise exception 'REGRESSION: a retry of an existing experience booking was refused after the Cook Agreement changed: %', sqlerrm;
  end;
  if (v_json ->> 'bookingId')::uuid is distinct from v_exp_booking or not coalesce((v_json ->> 'deduped')::boolean, false) then
    raise exception 'REGRESSION: a retry did not get back the existing experience booking (%)', v_json;
  end if;
  begin
    perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust2, 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform public.create_experience_booking(v_exp, v_sess, 2);
    raise exception 'REGRESSION: a new experience booking was made after the Cook Agreement changed';
  exception when others then
    if sqlerrm !~ 'not taking bookings' then raise; end if;
  end;
  reset role;
  -- the reuse path still requires the other orderable conditions, as before
  perform pg_catalog.set_config('app.privileged', 'on', true);
  update public.kitchens set availability = 'paused' where id = v_k;
  perform pg_catalog.set_config('app.privileged', '', true);
  begin
    perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform public.create_experience_booking(v_exp, v_sess, 2);
    raise exception 'REGRESSION: a paused kitchen''s experience booking was returned';
  exception when others then
    if sqlerrm !~ 'not taking bookings' then raise; end if;
  end;
  reset role;
  perform pg_catalog.set_config('app.privileged', 'on', true);
  update public.kitchens set availability = 'open' where id = v_k;
  perform pg_catalog.set_config('app.privileged', '', true);

  begin
    perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform * from public.accept_quote(v_quote);
    raise exception 'REGRESSION: a quote was accepted from a cook without a current Cook Agreement acceptance';
  exception when sqlstate 'P0016' then
    if sqlerrm !~ 'cook_agreement_required' then raise exception 'REGRESSION: accept_quote refusal lost its token: %', sqlerrm; end if;
  end;
  reset role;
  begin
    insert into public.orders (customer_id, kitchen_id, method, pay_status, subtotal_cents, service_fee_cents, total_cents, idempotency_key)
    values (v_cust, v_k, 'card', 'unpaid', 1000, 100, 1100, 'agreement-unpaid-3');
    raise exception 'REGRESSION: a new order was created after the Cook Agreement changed';
  exception when sqlstate 'P0016' then
    null;
  end;

  -- renewals: a cycle opening now stays open with its items (the cook can still accept before its
  -- selection deadline) and only the cook is told; at the deadline a plan cycle is skipped, a box
  -- drops the kitchen's items and capacity and is skipped once empty; a cycle already closed for
  -- charging is left alone
  perform public.advance_cycles();
  select * into v_rec from public.subscription_cycles where subscription_id = v_sub and cycle_start = current_date + 3;
  if v_rec.id is null or v_rec.status <> 'selection_open' or v_rec.skipped then
    raise exception 'REGRESSION: a renewal was skipped before its selection deadline for the Cook Agreement (%)', v_rec.status;
  end if;
  v_early := v_rec.id;
  select c.id into v_box2cycle from public.subscription_cycles c where c.subscription_id = v_box2;
  if v_box2cycle is null or (select status from public.subscription_cycles where id = v_box2cycle) <> 'selection_open'
     or not exists (select 1 from public.subscription_cycle_items where cycle_id = v_box2cycle and kitchen_id = v_k) then
    raise exception 'REGRESSION: a new box cycle dropped a kitchen before its selection deadline for the Cook Agreement';
  end if;
  if exists (select 1 from public.notifications where user_id = v_cust2 and kind in ('box_kitchen_unavailable', 'cycle_skipped'))
     or (select count(*) from public.notifications where user_id = v_cook and kind = 'cook_agreement_required') < 4 then
    raise exception 'REGRESSION: opening a cycle for a cook without a current acceptance did not tell only the cook';
  end if;
  select * into v_rec from public.subscription_cycles where id = v_open;
  if v_rec.status <> 'skipped' or v_rec.total_cents <> 0
     or exists (select 1 from public.capacity_reservations where source = 'cycle' and source_id = v_open and not released) then
    raise exception 'REGRESSION: a cycle past its deadline was closed for charging without a current Cook Agreement acceptance (%)', v_rec.status;
  end if;
  if not exists (select 1 from public.subscription_events where cycle_id = v_open and event = 'cook_agreement_missing')
     or not exists (select 1 from public.notifications where user_id = v_cust and kind = 'cycle_skipped') then
    raise exception 'REGRESSION: a renewal skipped for the Cook Agreement did not tell the customer';
  end if;
  select * into v_rec from public.subscription_cycles where id = v_closed;
  if v_rec.status <> 'selection_closed' or v_rec.total_cents <> 5500 or v_rec.payment_status <> 'pending' then
    raise exception 'REGRESSION: a cycle already closed for charging was changed by the Cook Agreement gate';
  end if;
  if exists (select 1 from public.subscription_cycle_items where cycle_id = v_boxcycle)
     or not exists (select 1 from public.subscription_events where cycle_id = v_boxcycle and event = 'box_kitchen_agreement_missing') then
    raise exception 'REGRESSION: a box cycle kept a kitchen without a current Cook Agreement acceptance at closeout';
  end if;
  select * into v_rec from public.subscription_cycles where id = v_boxcycle;
  if v_rec.status <> 'skipped' or v_rec.payment_status <> 'skipped' or v_rec.total_cents <> 0 then
    raise exception 'REGRESSION: a box cycle emptied by the Cook Agreement gate was left % (payment %), which stalls the subscription', v_rec.status, v_rec.payment_status;
  end if;
  if exists (select 1 from public.capacity_reservations
             where kitchen_id = v_k and source = 'cycle' and source_id = v_boxcycle and not released) then
    raise exception 'REGRESSION: a kitchen dropped from a box at closeout kept its capacity reservation';
  end if;
  perform public.promote_waitlisted_cycles(v_k, current_date + 4);
  if (select status from public.subscription_cycles where id = v_waitlisted) <> 'skipped' then
    raise exception 'REGRESSION: a skipped cycle was reopened for a kitchen without a current Cook Agreement acceptance';
  end if;

  -- the apply-time notice (notify_cooks_to_accept_cook_agreement, run by the gate migration) reaches
  -- the cook and names the earliest selection deadline still ahead among the cycles they cook for
  select count(*) into v_n from public.notifications where user_id = v_cook and kind = 'cook_agreement_required';
  -- two statements: one statement cannot see rows inserted by a function it calls
  if public.notify_cooks_to_accept_cook_agreement() < 1 then
    raise exception 'REGRESSION: the apply-time Cook Agreement notice was sent to nobody';
  end if;
  if (select count(*) from public.notifications where user_id = v_cook and kind = 'cook_agreement_required') <> v_n + 1
     or not exists (select 1 from public.notifications where user_id = v_cook and kind = 'cook_agreement_required'
                    and body like '%closes on ' || to_char((select min(selection_deadline) from public.subscription_cycles
                                                            where id in (v_early, v_box2cycle)), 'Mon DD') || ':%') then
    raise exception 'REGRESSION: the apply-time Cook Agreement notice did not reach the cook with their earliest open deadline';
  end if;
  if has_function_privilege('authenticated', 'public.notify_cooks_to_accept_cook_agreement()', 'execute')
     or has_function_privilege('anon', 'public.notify_cooks_to_accept_cook_agreement()', 'execute') then
    raise exception 'REGRESSION: clients can send the Cook Agreement notice';
  end if;

  -- never blocked while the cook is not current: cancelling, refunding and recording paid money
  update public.orders set status = 'cancelled' where id = v_order;
  update public.orders set pay_status = 'refunded' where idempotency_key = 'agreement-paid-1' and customer_id = v_cust;
  insert into public.orders (customer_id, kitchen_id, status, method, pay_status, subtotal_cents, service_fee_cents, total_cents, idempotency_key)
  values (v_cust, v_k, 'confirmed', 'card', 'paid', 1000, 100, 1100, 'agreement-paid-2');
  update public.subscriptions set lifecycle = 'paused' where id = v_sub2;
  update public.subscriptions set lifecycle = 'active' where id = v_sub2;

  -- the cook accepts the new version: everything reopens
  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cook, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform public.accept_cook_agreement('agreement-test-next');
  reset role;
  update public.quotes set amount_cents = 2500 where id = v_quote;
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline, status)
  values (v_sub2, v_k, current_date + 2, current_date + 8, current_date + 2, current_date, now() - interval '1 hour', 'selection_open')
  returning id into v_open2;
  -- the cycles opened in phase 3 reach their selection deadline after the cook accepted
  update public.subscription_cycles set selection_deadline = now() - interval '1 minute' where id in (v_early, v_box2cycle);
  -- the box whose cycle was skipped at closeout is due again
  update public.subscriptions set next_cycle_date = current_date + 8 where id = v_box;
  perform public.advance_cycles();
  if (select status from public.subscription_cycles where id = v_early) <> 'selection_closed'
     or (select total_cents from public.subscription_cycles where id = v_early) <> 5500 then
    raise exception 'REGRESSION: a renewal opened before the cook accepted was not billed although they accepted before its deadline';
  end if;
  if (select status from public.subscription_cycles where id = v_open2) <> 'selection_closed'
     or (select total_cents from public.subscription_cycles where id = v_open2) <> 5500 then
    raise exception 'REGRESSION: an accepted cook''s cycle was not closed for charging';
  end if;
  if (select status from public.subscription_cycles where id = v_box2cycle) <> 'selection_closed'
     or not exists (select 1 from public.subscription_cycle_items where cycle_id = v_box2cycle and kitchen_id = v_k) then
    raise exception 'REGRESSION: box items kept until the deadline were dropped although the cook accepted before it';
  end if;
  if not exists (select 1 from public.subscription_cycles
                 where subscription_id = v_box and cycle_start = current_date + 8 and status = 'selection_open') then
    raise exception 'REGRESSION: a box whose cycle the Cook Agreement gate emptied got no new cycle after the cook accepted';
  end if;
  -- an older waitlisted cycle for the same delivery whose selection deadline has passed stays
  -- skipped: its customer was told they were not charged, and the next closeout would bill it
  insert into public.subscription_cycles (subscription_id, kitchen_id, cycle_start, cycle_end, delivery_date, billing_date, selection_deadline,
                                          status, skipped, payment_status, total_cents, created_at)
  values (v_sub, v_k, current_date + 4, current_date + 10, current_date + 4, current_date - 1, now() - interval '1 hour',
          'skipped', true, 'skipped', 0, now() - interval '1 day')
  returning id into v_n_cycle;
  perform public.promote_waitlisted_cycles(v_k, current_date + 4);
  if (select status from public.subscription_cycles where id = v_n_cycle) <> 'skipped' then
    raise exception 'REGRESSION: a skipped cycle was reopened after its selection deadline had passed';
  end if;
  if (select status from public.subscription_cycles where id = v_waitlisted) <> 'selection_open' then
    raise exception 'REGRESSION: a skipped cycle was not reopened after the cook accepted';
  end if;

  perform pg_catalog.set_config('request.jwt.claims', pg_catalog.json_build_object('sub', v_cust, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select * into v_rec from public.accept_quote(v_quote);
  reset role;
  if v_rec.booking_id is null or v_rec.reused then raise exception 'REGRESSION: an accepted cook''s quote cannot be accepted'; end if;
  v_booking := v_rec.booking_id;

  -- a booking already placed stays recoverable after yet another version, and can be cancelled
  insert into public.cook_agreement_versions (version, text_sha256, effective_at)
  values ('agreement-test-later', repeat('1', 64), now() - interval '500 milliseconds');
  set local role authenticated;
  select * into v_rec from public.accept_quote(v_quote);
  reset role;
  if v_rec.booking_id is distinct from v_booking or not v_rec.reused then
    raise exception 'REGRESSION: an existing booking could not be recovered after the Cook Agreement changed';
  end if;
  update public.bookings set status = 'cancelled' where id = v_booking;
  update public.quotes set status = 'withdrawn' where id = v_quote;
  perform pg_catalog.set_config('request.jwt.claims', '', true);
end $$;

rollback;

select 'all regression checks passed' as result;
