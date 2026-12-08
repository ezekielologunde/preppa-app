-- Signed-in users could write kitchens, meals, plans and plan_items directly through the Data API.
-- A new account could insert a kitchen already marked 'verified' (the guard trigger covers updates
-- only), skipping the application and admin review, and a cook could save a meal without the
-- allergen review that create_meal requires.
--
-- Every legitimate write goes through a SECURITY DEFINER function or an Edge Function using the
-- service role, so clients need no write access to these tables. Reads are unchanged.

revoke insert, update, delete, truncate, references, trigger
  on table public.kitchens, public.meals, public.plans, public.plan_items
  from public, anon, authenticated;

drop policy if exists kitchens_insert_own on public.kitchens;
drop policy if exists kitchens_update_own on public.kitchens;
drop policy if exists kitchens_delete_own on public.kitchens;
drop policy if exists meals_owner_insert on public.meals;
drop policy if exists meals_owner_update on public.meals;
drop policy if exists meals_owner_delete on public.meals;
drop policy if exists plans_owner_insert on public.plans;
drop policy if exists plans_owner_update on public.plans;
drop policy if exists plans_owner_delete on public.plans;
drop policy if exists plan_items_owner_insert on public.plan_items;
drop policy if exists plan_items_owner_update on public.plan_items;
drop policy if exists plan_items_owner_delete on public.plan_items;
