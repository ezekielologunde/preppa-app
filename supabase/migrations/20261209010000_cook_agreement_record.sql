-- Record which version of the Cook Agreement each kitchen accepted, and when.
--
-- Until now the only record was kitchen_private.agreement_version, written once by the application
-- and taken from the client without checking it. This adds:
-- * cook_agreement_versions: one row per published version with the sha256 of its exact text
--   (COOK_AGREEMENT in src/lib/cookAgreement.ts, LF line endings). Rows are added only by migration.
-- * cook_agreement_acceptances: append-only log of (kitchen, user, version, server time). The owner
--   can read their own rows; no client role can write, change or delete them.
-- * has_current_cook_agreement(kitchen_id): true when the kitchen accepted the version in force now.
--   20261209020000_cook_agreement_gate.sql uses it to stop new sales; this migration only records.
-- * my_cook_agreement_status() and accept_cook_agreement(p_version) for the app.
-- * request_prepper_application() now refuses any version but the current one and records the
--   acceptance.

create table public.cook_agreement_versions (
  version text primary key,
  text_sha256 text not null check (text_sha256 ~ '^[0-9a-f]{64}$'),
  effective_at timestamptz not null unique
);

comment on table public.cook_agreement_versions is
  'Published Cook Agreement versions. The current one is the latest effective_at that is not in the future. Rows are added only by migration.';

-- 2026-12-draft-3 was published on main in 26bf558 (2026-12-08 14:41:34 -0600).
insert into public.cook_agreement_versions (version, text_sha256, effective_at)
values ('2026-12-draft-3', 'f22b27e7c0f4881ca9d500cc08e320b6e790f9bb7b1393f3264645e2061f68ef', '2026-12-08 20:41:34+00');

create table public.cook_agreement_acceptances (
  id bigint generated always as identity primary key,
  kitchen_id uuid not null references public.kitchens(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  version text not null references public.cook_agreement_versions(version),
  accepted_at timestamptz not null default now(),
  unique (kitchen_id, version)
);

comment on table public.cook_agreement_acceptances is
  'Append-only: one row each time a kitchen accepts a Cook Agreement version. Written only by request_prepper_application() and accept_cook_agreement().';

-- Append-only. Deletes happen only through the kitchen or profile cascade (account deletion), since
-- no API role holds DELETE.
create or replace function public.cook_agreement_acceptances_append_only()
returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  raise exception 'cook agreement acceptances are append-only';
end $function$;

create trigger cook_agreement_acceptances_no_update
  before update on public.cook_agreement_acceptances
  for each row execute function public.cook_agreement_acceptances_append_only();

revoke all on function public.cook_agreement_acceptances_append_only() from public, anon, authenticated;

alter table public.cook_agreement_versions enable row level security;
alter table public.cook_agreement_acceptances enable row level security;

revoke all on table public.cook_agreement_versions from public, anon, authenticated, service_role;
revoke all on table public.cook_agreement_acceptances from public, anon, authenticated, service_role;
grant select on table public.cook_agreement_versions to service_role;
grant select on table public.cook_agreement_acceptances to authenticated, service_role;

create policy cook_agreement_acceptances_owner_read on public.cook_agreement_acceptances
  for select to authenticated
  using (kitchen_id in (select public.owned_kitchen_ids()));

create or replace function public.current_cook_agreement_version()
returns text
language sql
stable
security definer
set search_path to 'public'
as $function$
  select v.version from public.cook_agreement_versions v
  where v.effective_at <= now()
  order by v.effective_at desc
  limit 1;
$function$;

create or replace function public.has_current_cook_agreement(p_kitchen_id uuid)
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select exists (
    select 1 from public.cook_agreement_acceptances a
    where a.kitchen_id = p_kitchen_id
      and a.version = public.current_cook_agreement_version()
  );
$function$;

revoke all on function public.current_cook_agreement_version() from public, anon, authenticated;
revoke all on function public.has_current_cook_agreement(uuid) from public, anon, authenticated;
grant execute on function public.current_cook_agreement_version() to service_role;
grant execute on function public.has_current_cook_agreement(uuid) to service_role;

-- One row per kitchen the caller owns; no rows when the caller has no kitchen.
create or replace function public.my_cook_agreement_status()
returns table(kitchen_id uuid, current_version text, accepted boolean)
language sql
stable
security definer
set search_path to 'public'
as $function$
  select k.id, public.current_cook_agreement_version(), public.has_current_cook_agreement(k.id)
  from public.kitchens k
  where k.owner_id = (select auth.uid())
  order by k.created_at;
$function$;

-- Accept the current version for every kitchen the caller owns (in practice one). Server time; a
-- repeat acceptance of the same version is a no-op.
create or replace function public.accept_cook_agreement(p_version text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_current text := public.current_cook_agreement_version();
begin
  if v_uid is null then
    raise exception 'must be signed in' using errcode = '42501';
  end if;
  if not exists (select 1 from kitchens where owner_id = v_uid) then
    raise exception 'no_kitchen';
  end if;
  if p_version is null or p_version is distinct from v_current then
    raise exception 'agreement_version_outdated';
  end if;

  with added as (
    insert into cook_agreement_acceptances (kitchen_id, user_id, version)
    select k.id, v_uid, v_current from kitchens k where k.owner_id = v_uid
    on conflict (kitchen_id, version) do nothing
    returning kitchen_id
  )
  insert into audit_log (actor_id, action, entity, entity_id, meta)
  select v_uid, 'cook_agreement_accepted', 'kitchen', added.kitchen_id, jsonb_build_object('version', v_current)
  from added;
end $function$;

revoke all on function public.my_cook_agreement_status() from public, anon;
revoke all on function public.accept_cook_agreement(text) from public, anon;
grant execute on function public.my_cook_agreement_status() to authenticated;
grant execute on function public.accept_cook_agreement(text) to authenticated;

-- request_prepper_application: unchanged from 20260925024000 except that it refuses a version other
-- than the current one and records the acceptance.
create or replace function public.request_prepper_application(
  p_kitchen_name text,
  p_cuisine text default null,
  p_approx_area text default null,
  p_bio text default null,
  p_phone text default null,
  p_address text default null,
  p_food_safety jsonb default null,
  p_food_handler_cert text default null,
  p_agreement_version text default null,
  p_service_types text[] default array['meals'::text],
  p_service_area text default null,
  p_experience text default null,
  p_verified_lat numeric default null,
  p_verified_lng numeric default null,
  p_address_line1 text default null,
  p_address_line2 text default null,
  p_address_city text default null,
  p_address_region text default null,
  p_address_postal_code text default null,
  p_address_country text default null
)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_uid uuid := auth.uid();
  v_kitchen uuid;
  v_slug text;
  v_existing_id uuid;
  v_existing_status verification_status;
  v_country text := upper(btrim(coalesce(p_address_country, '')));
  v_agreement text := public.current_cook_agreement_version();
begin
  if v_uid is null then raise exception 'must be signed in to apply'; end if;
  if length(coalesce(p_kitchen_name, '')) < 2 then raise exception 'kitchen name is too short'; end if;
  if length(btrim(coalesce(p_food_handler_cert, ''))) < 3 then raise exception 'a food handler certificate number is required'; end if;
  if length(btrim(coalesce(p_address_line1, ''))) < 3
     or length(btrim(coalesce(p_address_city, ''))) < 2
     or length(btrim(coalesce(p_address_region, ''))) < 2
     or length(btrim(coalesce(p_address_postal_code, ''))) < 3
     or v_country !~ '^[A-Z]{2}$' then
    raise exception 'a complete structured kitchen address is required';
  end if;
  -- The applicant must have accepted the Cook Agreement that is in force now.
  if p_agreement_version is null or p_agreement_version is distinct from v_agreement then
    raise exception 'agreement_version_outdated';
  end if;

  select id, verification_status into v_existing_id, v_existing_status
  from kitchens where owner_id = v_uid order by created_at desc limit 1;

  if v_existing_status in ('unverified', 'pending') then
    raise exception 'you already have a pending kitchen application';
  end if;

  v_slug := lower(regexp_replace(p_kitchen_name, '[^a-zA-Z0-9]+', '-', 'g'))
            || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6);

  if v_existing_status = 'rejected' then
    perform set_config('app.privileged', 'on', true);
    update kitchens
       set name = p_kitchen_name, slug = v_slug, cuisine = p_cuisine, bio = p_bio, approx_area = p_approx_area,
           availability = 'paused', verification_status = 'pending', rejection_reason = null, approved_at = null
     where id = v_existing_id;
    v_kitchen := v_existing_id;
  else
    insert into kitchens (owner_id, name, slug, cuisine, bio, approx_area, availability, verification_status)
    values (v_uid, p_kitchen_name, v_slug, p_cuisine, p_bio, p_approx_area, 'paused', 'pending')
    returning id into v_kitchen;
  end if;

  insert into kitchen_private (kitchen_id, phone, address, food_safety, food_handler_cert, agreement_version, agreement_accepted_at, service_types, service_area, experience, verified_lat, verified_lng, updated_at)
  values (v_kitchen, p_phone, p_address, p_food_safety, p_food_handler_cert, p_agreement_version, now(),
          coalesce(p_service_types, array['meals']), p_service_area, p_experience, p_verified_lat, p_verified_lng, now())
  on conflict (kitchen_id) do update set
    phone = excluded.phone, address = excluded.address, food_safety = excluded.food_safety,
    food_handler_cert = excluded.food_handler_cert, agreement_version = excluded.agreement_version,
    agreement_accepted_at = excluded.agreement_accepted_at, service_types = excluded.service_types,
    service_area = excluded.service_area, experience = excluded.experience,
    verified_lat = excluded.verified_lat, verified_lng = excluded.verified_lng, updated_at = now();

  insert into cook_agreement_acceptances (kitchen_id, user_id, version)
  values (v_kitchen, v_uid, v_agreement)
  on conflict (kitchen_id, version) do nothing;

  delete from addresses where owner_id = v_uid and kind = 'kitchen_pickup';
  insert into addresses (owner_id, kind, label, line1, line2, city, region, postal_code, country, lat, lng, is_default)
  values (
    v_uid, 'kitchen_pickup', 'Kitchen pickup', btrim(p_address_line1), nullif(btrim(p_address_line2), ''),
    btrim(p_address_city), btrim(p_address_region), btrim(p_address_postal_code), v_country,
    p_verified_lat, p_verified_lng, true
  );

  insert into verifications (subject_id, kind, status) values (v_uid, 'kitchen', 'pending');

  insert into audit_log (actor_id, action, entity, entity_id, meta)
  values (v_uid, 'prepper_application_submitted', 'kitchen', v_kitchen,
          jsonb_build_object('name', p_kitchen_name, 'agreement_version', p_agreement_version, 'service_types', p_service_types, 'reused', v_existing_status = 'rejected'));

  return v_kitchen;
end $function$;

revoke all on function public.request_prepper_application(
  text, text, text, text, text, text, jsonb, text, text, text[], text, text,
  numeric, numeric, text, text, text, text, text, text
) from public, anon;
grant execute on function public.request_prepper_application(
  text, text, text, text, text, text, jsonb, text, text, text[], text, text,
  numeric, numeric, text, text, text, text, text, text
) to authenticated;
