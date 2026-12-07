-- Admin sign-up visibility: new accounts, waitlist entries and cook applications per day, plus
-- the newest accounts. Counts and display names only, never emails, so the dashboard cannot
-- expose the personal data held in waitlist and auth. Days are Central time (the owner's day),
-- newest first, zero-filled so a quiet day shows 0, not a gap. Both functions self-gate with
-- is_admin() like every admin read RPC: a non-admin gets zero rows.
--
-- Cook applications count verifications of kind 'kitchen' (one row per application, including a
-- rejected cook who re-applies), not kitchens.created_at, which never moves on re-apply.
create or replace function public.admin_signup_summary(p_days int default 14)
returns table(day date, new_accounts bigint, new_waitlist bigint, new_cook_applications bigint)
language sql
stable
security definer
set search_path to 'public'
as $$
  with span as (
    select greatest(1, least(coalesce(p_days, 14), 90)) as n,
           (now() at time zone 'America/Chicago')::date as today
  ),
  days as (
    select (span.today - g)::date as d from span, generate_series(0, (select n - 1 from span)) as g
  ),
  win as (
    select ((span.today - (span.n - 1))::timestamp at time zone 'America/Chicago') as from_ts from span
  ),
  acc as (
    select (p.created_at at time zone 'America/Chicago')::date as d, count(*) as c
    from public.profiles p, win where p.created_at >= win.from_ts group by 1
  ),
  wl as (
    select (w.created_at at time zone 'America/Chicago')::date as d, count(*) as c
    from public.waitlist w, win where w.created_at >= win.from_ts group by 1
  ),
  ap as (
    select (v.created_at at time zone 'America/Chicago')::date as d, count(*) as c
    from public.verifications v, win where v.kind = 'kitchen' and v.created_at >= win.from_ts group by 1
  )
  select d.d, coalesce(acc.c, 0), coalesce(wl.c, 0), coalesce(ap.c, 0)
  from days d
  left join acc on acc.d = d.d
  left join wl on wl.d = d.d
  left join ap on ap.d = d.d
  where public.is_admin()
  order by d.d desc;
$$;

create or replace function public.admin_recent_signups(p_limit int default 8)
returns table(user_id uuid, display_name text, role text, created_at timestamptz)
language sql
stable
security definer
set search_path to 'public'
as $$
  select p.id, p.display_name, p.role::text, p.created_at
  from public.profiles p
  where public.is_admin()
  order by p.created_at desc
  limit greatest(1, least(coalesce(p_limit, 8), 50));
$$;

revoke execute on function public.admin_signup_summary(int) from public, anon;
grant execute on function public.admin_signup_summary(int) to authenticated, service_role;
revoke execute on function public.admin_recent_signups(int) from public, anon;
grant execute on function public.admin_recent_signups(int) to authenticated, service_role;
comment on function public.admin_signup_summary(int) is 'Admin-only daily sign-up counts (accounts, waitlist, kitchen applications), Central time, max 90 days.';
comment on function public.admin_recent_signups(int) is 'Admin-only newest accounts (display name, role, date), max 50.';
