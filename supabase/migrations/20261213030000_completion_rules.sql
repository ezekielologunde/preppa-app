-- Completion now decides when a cook is paid, so it has to happen, and not too early.

-- 1. Nothing ever completed an experience booking. Complete them once the session has ended.
create or replace function public.complete_past_experiences()
returns integer
language plpgsql security definer set search_path to 'public'
as $$
declare v_count integer;
begin
  update bookings b
     set status = 'completed', completed_at = s.starts_at + make_interval(mins => s.duration_min)
    from experience_sessions s
   where s.id = b.session_id and b.booking_kind = 'experience' and b.status = 'confirmed'
     and s.status <> 'cancelled' and s.starts_at + make_interval(mins => s.duration_min) <= now();
  get diagnostics v_count = row_count;
  return v_count;
end $$;
revoke all on function public.complete_past_experiences() from public, anon, authenticated;
grant execute on function public.complete_past_experiences() to service_role;

do $$
begin
  if to_regnamespace('cron') is not null then
    perform cron.unschedule('complete-past-experiences') where exists (select 1 from cron.job where jobname = 'complete-past-experiences');
    perform cron.schedule('complete-past-experiences', '*/15 * * * *', 'select public.complete_past_experiences()');
  end if;
end $$;

-- 2. A meal-plan or box order cannot be completed before its delivery date. Twelve hours back
-- from UTC keeps the date from turning early anywhere in the US.
create or replace function public.orders_no_early_completion()
returns trigger
language plpgsql security definer set search_path to 'public'
as $$
declare v_date date;
begin
  select greatest(
           (select max(c.delivery_date) from subscription_cycles c where c.order_id = new.id),
           (select bo.delivery_date from box_orders bo where bo.id = new.box_order_id))
    into v_date;
  if v_date > ((now() - interval '12 hours') at time zone 'utc')::date then
    raise exception 'This order can be completed on or after its delivery date.' using errcode = 'P0033';
  end if;
  return new;
end $$;
revoke all on function public.orders_no_early_completion() from public, anon, authenticated;

drop trigger if exists orders_no_early_completion on public.orders;
create trigger orders_no_early_completion before update of status on public.orders
  for each row when (new.status = 'completed' and old.status is distinct from 'completed')
  execute function public.orders_no_early_completion();
