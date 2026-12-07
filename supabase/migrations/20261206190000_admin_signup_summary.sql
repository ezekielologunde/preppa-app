-- Admin sign-up visibility: new accounts, waitlist entries and cook (kitchen) applications per day.
-- Counts only, no emails or names, so the dashboard card never exposes personal data. Days are
-- Central time (the owner's day), newest first, zero-filled so a quiet day shows as 0, not a gap.
-- Self-gated with is_admin() like every admin read RPC: a non-admin gets zero rows.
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
  )
  select d.d,
         (select count(*) from public.profiles p where (p.created_at at time zone 'America/Chicago')::date = d.d),
         (select count(*) from public.waitlist w where (w.created_at at time zone 'America/Chicago')::date = d.d),
         (select count(*) from public.kitchens k where (k.created_at at time zone 'America/Chicago')::date = d.d)
  from days d
  where public.is_admin()
  order by d.d desc;
$$;

revoke execute on function public.admin_signup_summary(int) from public, anon;
grant execute on function public.admin_signup_summary(int) to authenticated, service_role;
comment on function public.admin_signup_summary(int) is 'Admin-only daily sign-up counts (accounts, waitlist, kitchen applications), Central time, max 90 days.';
