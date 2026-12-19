-- A customer could not skip a plan delivery while the kitchen had spare capacity, and a skipped cycle could be
-- reopened (and charged) by a system caller. promote_waitlisted_cycles treated EVERY cycle with status 'skipped'
-- as waitlisted. The customer's own just-skipped cycle was the first candidate: reopening it inserted items under
-- the customer's sign-in, the selection-window trigger refused, and the whole skip rolled back. Now:
--   1. only cycles whose latest skip-related event is capacity_full or cook_agreement_missing are reopened;
--   2. the function runs with the system-write switch on (restored to the caller's value afterwards), so
--      reopening another customer's cycle works when a customer or cook triggered the release.
-- Only this function body changes. Grants are unchanged (create or replace keeps them); the revoke is repeated.

CREATE OR REPLACE FUNCTION public.promote_waitlisted_cycles(p_kitchen uuid, p_date date)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  cy record; s record; pl record; v_portions int; v_res uuid; v_week_idx int; v_prev text;
begin
  -- A kitchen without a current Cook Agreement acceptance cannot take new cycles; reopening one
  -- here would only be skipped again at closeout after telling the customer a spot opened.
  if not public.has_current_cook_agreement(p_kitchen) then return; end if;

  -- Reopening someone's cycle re-inserts its items, which the selection-window trigger refuses unless the
  -- caller is the system. The caller here can be a customer (a skip frees capacity) or a cook (raises it).
  -- Same switch advance_cycles uses. Transaction-local, and the caller's previous value is put back at the
  -- end (advance_cycles calls this with the switch already on, so it must not be forced off).
  v_prev := current_setting('app.system_write', true);
  perform set_config('app.system_write', 'on', true);

  -- FIFO: oldest-skipped-first, only plan-backed (non-box) cycles for this kitchen/date.
  for cy in
    select * from subscription_cycles
    where kitchen_id = p_kitchen and delivery_date = p_date and status = 'skipped' and not is_box
      and selection_deadline > now()
      -- Only cycles skipped because the kitchen was full, or because its cook had not accepted the Cook Agreement
      -- (they reopen once the cook accepts, as before). A customer's own skip or an
      -- unverified-kitchen skip also has status 'skipped' but must never be reopened (and then charged).
      -- The latest of these events decides; id is the identity column, so ties cannot happen.
      and (select e.event from subscription_events e
            where e.cycle_id = subscription_cycles.id
              and e.event in ('capacity_full','capacity_opened','cycle_skipped','kitchen_unverified','cook_agreement_missing')
            order by e.id desc limit 1) in ('capacity_full','cook_agreement_missing')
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

  perform set_config('app.system_write', coalesce(v_prev, ''), true);
end $function$;
;

revoke execute on function public.promote_waitlisted_cycles(uuid, date) from public, anon, authenticated;
