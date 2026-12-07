-- Phase 4, part 3: employee information (address, emergency contact, birthday), offboarding with app access
-- turned off, and birthdays (reminders, automatic messages from the owner and managers).

-- ================================================================ employee information

create function app.valid_birthday(p_month smallint, p_day smallint) returns boolean
language plpgsql immutable set search_path = '' as $$
begin
  if p_month is null and p_day is null then return true; end if;
  if p_month is null or p_day is null then return false; end if;
  perform make_date(2000, p_month, p_day);  -- 2000 is a leap year: Feb 29 is allowed
  return true;
exception when others then
  return false;
end
$$;

-- Kept apart from persons (which every member can read): only the person, their managers and HR see it.
create table public.person_profiles (
  person_id uuid primary key references public.persons on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  address_line text check (length(address_line) <= 200),
  city text check (length(city) <= 100),
  province text check (length(province) <= 50),
  postal_code text check (length(postal_code) <= 20),
  emergency_name text check (length(emergency_name) <= 120),
  emergency_relation text check (length(emergency_relation) <= 60),
  emergency_phone text check (length(emergency_phone) <= 40),
  -- the birthday without the year
  birthday_month smallint check (birthday_month between 1 and 12),
  birthday_day smallint check (birthday_day between 1 and 31),
  share_birthday boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.persons on delete set null,
  check (app.valid_birthday(birthday_month, birthday_day))
);
alter table public.person_profiles enable row level security;
create policy "the person, managers and HR read the profile" on public.person_profiles for select to authenticated
  using (person_id = app.my_person_id() or app.can_hr(person_id) or app.can_manage_person(person_id));

create function app.profile_json(p_person_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'person_id', p.id, 'first_name', p.first_name, 'last_name', p.last_name, 'email', p.email, 'phone', p.phone,
    'address_line', pr.address_line, 'city', pr.city, 'province', pr.province, 'postal_code', pr.postal_code,
    'emergency_name', pr.emergency_name, 'emergency_relation', pr.emergency_relation, 'emergency_phone', pr.emergency_phone,
    'birthday_month', pr.birthday_month, 'birthday_day', pr.birthday_day, 'share_birthday', coalesce(pr.share_birthday, true),
    'updated_at', pr.updated_at, 'updated_by', app.person_name(pr.updated_by))
  from public.persons p left join public.person_profiles pr on pr.person_id = p.id
  where p.id = p_person_id
$$;

create function public.my_profile() returns jsonb
language sql stable security definer set search_path = '' as $$
  select app.profile_json(app.my_person_id())
$$;

create function public.person_profile(p_person_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not (app.can_hr(p_person_id) or app.can_manage_person(p_person_id) or p_person_id = app.my_person_id()) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  return jsonb_build_object('ok', true, 'profile', app.profile_json(p_person_id));
end
$$;

-- Save someone's information (themselves, or HR). The employee's changes are told to their managers.
create function app.save_profile(p_person_id uuid, p jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_before jsonb := app.profile_json(p_person_id);
  v_m smallint := nullif(p ->> 'birthday_month', '')::smallint;
  v_d smallint := nullif(p ->> 'birthday_day', '')::smallint;
  v_after jsonb;
  v_t text := '';
begin
  if not app.valid_birthday(v_m, v_d) then return jsonb_build_object('ok', false, 'reason', 'birthday'); end if;
  if length(coalesce(p ->> 'phone', '')) > 40 then return jsonb_build_object('ok', false, 'reason', 'phone'); end if;
  update public.persons set phone = nullif(btrim(coalesce(p ->> 'phone', '')), '') where id = p_person_id;
  insert into public.person_profiles (person_id, account_id, address_line, city, province, postal_code,
    emergency_name, emergency_relation, emergency_phone, birthday_month, birthday_day, share_birthday, updated_at, updated_by)
  select p_person_id, x.account_id,
    nullif(btrim(coalesce(p ->> 'address_line', '')), ''), nullif(btrim(coalesce(p ->> 'city', '')), ''),
    nullif(btrim(coalesce(p ->> 'province', '')), ''), nullif(upper(btrim(coalesce(p ->> 'postal_code', ''))), ''),
    nullif(btrim(coalesce(p ->> 'emergency_name', '')), ''), nullif(btrim(coalesce(p ->> 'emergency_relation', '')), ''),
    nullif(btrim(coalesce(p ->> 'emergency_phone', '')), ''), v_m, v_d,
    coalesce((p ->> 'share_birthday')::boolean, true), now(), app.my_person_id()
  from public.persons x where x.id = p_person_id
  on conflict (person_id) do update set
    address_line = excluded.address_line, city = excluded.city, province = excluded.province, postal_code = excluded.postal_code,
    emergency_name = excluded.emergency_name, emergency_relation = excluded.emergency_relation, emergency_phone = excluded.emergency_phone,
    birthday_month = excluded.birthday_month, birthday_day = excluded.birthday_day, share_birthday = excluded.share_birthday,
    updated_at = now(), updated_by = excluded.updated_by;
  v_after := app.profile_json(p_person_id);
  if p_person_id = app.my_person_id() then
    if (v_before ->> 'phone') is distinct from (v_after ->> 'phone') then v_t := v_t || 'phone '; end if;
    if (v_before ->> 'address_line', v_before ->> 'city', v_before ->> 'postal_code') is distinct from (v_after ->> 'address_line', v_after ->> 'city', v_after ->> 'postal_code') then v_t := v_t || 'address '; end if;
    if (v_before ->> 'emergency_name', v_before ->> 'emergency_phone') is distinct from (v_after ->> 'emergency_name', v_after ->> 'emergency_phone') then v_t := v_t || 'emergency '; end if;
    if v_t <> '' then
      perform app.notify(app.hr_contacts(p_person_id),
        'Coordonnées mises à jour', app.person_name(p_person_id) || ' · ' ||
          array_to_string(array_remove(array[
            case when v_t like '%phone%' then 'téléphone' end, case when v_t like '%address%' then 'adresse' end,
            case when v_t like '%emergency%' then 'contact d''urgence' end], null), ', '),
        'Contact information updated', app.person_name(p_person_id) || ' · ' ||
          array_to_string(array_remove(array[
            case when v_t like '%phone%' then 'phone' end, case when v_t like '%address%' then 'address' end,
            case when v_t like '%emergency%' then 'emergency contact' end], null), ', '),
        jsonb_build_object('type', 'profile', 'person_id', p_person_id));
    end if;
  end if;
  return jsonb_build_object('ok', true, 'profile', v_after);
end
$$;

create function public.update_my_profile(p jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if app.my_person_id() is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  return app.save_profile(app.my_person_id(), p);
end
$$;

create function public.update_person_profile(p_person_id uuid, p jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  return app.save_profile(p_person_id, p);
end
$$;

-- ================================================================ offboarding and app access

alter table public.persons
  add column access_revoked_at timestamptz,
  add column access_revoked_by uuid references public.persons on delete set null;

-- A person whose access is turned off gets nothing: every rule goes through app.uid().
create or replace function app.uid() returns uuid
language sql stable security definer set search_path = '' as $$
  select case
    when auth.uid() is null then null
    when exists (select 1 from public.persons where user_id = auth.uid() and access_revoked_at is not null) then null
    when not app.password_session() then auth.uid()
    when exists (select 1 from public.persons where user_id = auth.uid() and password_login_allowed) then auth.uid()
    else null
  end
$$;

-- The app asks this to tell "access turned off" apart from "email not registered".
create function public.my_access() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('revoked', exists (select 1 from public.persons where user_id = auth.uid() and access_revoked_at is not null))
$$;

-- Offboarding checklist items live with the new-hire ones, by stage.
alter table public.onboarding_items
  add column stage text not null default 'onboarding' check (stage in ('onboarding', 'offboarding')),
  -- done automatically: the app access is turned off
  add column auto_check text check (auto_check in ('access_revoked'));

create table public.offboardings (
  person_id uuid primary key references public.persons on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  last_day date not null,
  reason text not null default 'other' check (reason in ('resignation', 'termination', 'end_of_contract', 'retirement', 'other')),
  notes text check (length(notes) <= 3000),
  -- app access is turned off at the start of this day (null: by hand only)
  revoke_access_on date,
  started_by uuid references public.persons on delete set null,
  started_at timestamptz not null default now(),
  completed_at timestamptz
);
alter table public.offboardings enable row level security;
create policy "HR reads offboardings" on public.offboardings for select to authenticated using (app.can_hr(person_id));

-- The new-hire checklist only shows new-hire items.
create or replace function app.checklist(p_person_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id, 'title', i.title, 'category', i.category, 'needs_signature', i.needs_signature,
      'done', c.item_id is not null or auto.ok, 'manual', c.item_id is not null, 'checked_at', c.checked_at)
    order by i.sort, i.title), '[]'::jsonb)
  from public.onboarding_items i
  join public.persons p on p.id = p_person_id and p.account_id = i.account_id
  left join public.onboarding_checks c on c.item_id = i.id and c.person_id = p_person_id
  cross join lateral (
    select i.category is not null and exists (
      select 1 from public.person_records r
      where r.person_id = p_person_id and r.category = i.category and r.status in ('active', 'archived')
        and (not i.needs_signature or r.signed_at is not null)
        and (r.expires_on is null or r.expires_on >= current_date)) as ok
  ) auto
  where i.active and i.stage = 'onboarding'
$$;

create function app.offboarding_checklist(p_person_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', i.id, 'title', i.title, 'auto_check', i.auto_check,
      'done', c.item_id is not null or coalesce(i.auto_check = 'access_revoked' and p.access_revoked_at is not null, false),
      'manual', c.item_id is not null, 'checked_at', coalesce(c.checked_at, case when i.auto_check = 'access_revoked' then p.access_revoked_at end))
    order by i.sort, i.title), '[]'::jsonb)
  from public.onboarding_items i
  join public.persons p on p.id = p_person_id and p.account_id = i.account_id
  left join public.onboarding_checks c on c.item_id = i.id and c.person_id = p_person_id
  where i.active and i.stage = 'offboarding'
$$;

create function public.person_offboarding(p_person_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  o public.offboardings;
  p public.persons;
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  select * into o from public.offboardings where person_id = p_person_id;
  select * into p from public.persons where id = p_person_id;
  return jsonb_build_object('ok', true,
    'offboarding', case when o.person_id is null then null else jsonb_build_object(
      'last_day', o.last_day, 'reason', o.reason, 'notes', o.notes, 'revoke_access_on', o.revoke_access_on,
      'started_by', app.person_name(o.started_by), 'started_at', o.started_at, 'completed_at', o.completed_at) end,
    'access_revoked_at', p.access_revoked_at, 'access_revoked_by', app.person_name(p.access_revoked_by),
    'has_login', p.user_id is not null,
    'items', app.offboarding_checklist(p_person_id));
end
$$;

-- Turn the app off for someone: no data, no notifications. Their file stays for HR.
create function app.revoke_access(p_person_id uuid, p_by uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  update public.persons set access_revoked_at = now(), access_revoked_by = p_by
  where id = p_person_id and access_revoked_at is null;
  delete from app.push_tokens where person_id = p_person_id;
end
$$;

-- Start (or update) the departure: last day, reason, private notes; ends the employments the caller manages;
-- the app access is turned off now, the day after the last day, or by hand later.
create function public.start_offboarding(p_person_id uuid, p_last_day date, p_reason text, p_notes text default null,
                                         p_revoke text default 'after_last_day') returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_ended integer;
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if p_last_day is null then return jsonb_build_object('ok', false, 'reason', 'last_day'); end if;
  if p_revoke not in ('now', 'after_last_day', 'manual') then return jsonb_build_object('ok', false, 'reason', 'revoke'); end if;
  if exists (select 1 from public.role_assignments where person_id = p_person_id and role = 'owner') then
    return jsonb_build_object('ok', false, 'reason', 'owner');
  end if;
  insert into public.offboardings (person_id, account_id, last_day, reason, notes, revoke_access_on, started_by)
  select p_person_id, account_id, p_last_day, coalesce(p_reason, 'other'), nullif(btrim(coalesce(p_notes, '')), ''),
    case p_revoke when 'after_last_day' then p_last_day + 1 when 'now' then current_date end, v_me
  from public.persons where id = p_person_id
  on conflict (person_id) do update set last_day = excluded.last_day, reason = excluded.reason, notes = excluded.notes,
    revoke_access_on = excluded.revoke_access_on;
  update public.employments e set end_date = p_last_day
  where e.person_id = p_person_id and (e.end_date is null or e.end_date > p_last_day)
    and (app.manages_company(e.company_id) or exists (
      select 1 from public.employment_locations el where el.employment_id = e.id and (app.manages_location(el.location_id) or app.can(el.location_id, 'hr'))));
  get diagnostics v_ended = row_count;
  -- Shifts after the last day become open shifts
  update public.shifts s set employment_id = null
  where s.employment_id in (select id from public.employments where person_id = p_person_id and end_date = p_last_day)
    and s.starts_at >= (p_last_day + 1)::timestamptz;
  if p_revoke = 'now' then perform app.revoke_access(p_person_id, v_me); end if;
  return jsonb_build_object('ok', true, 'employments_ended', v_ended);
end
$$;

create function public.set_access(p_person_id uuid, p_on boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if exists (select 1 from public.role_assignments where person_id = p_person_id and role = 'owner') then
    return jsonb_build_object('ok', false, 'reason', 'owner');
  end if;
  if p_on then
    update public.persons set access_revoked_at = null, access_revoked_by = null where id = p_person_id;
    update public.offboardings set revoke_access_on = null where person_id = p_person_id and revoke_access_on <= current_date;
  else
    perform app.revoke_access(p_person_id, app.my_person_id());
  end if;
  return jsonb_build_object('ok', true);
end
$$;

-- Cancel a departure that was started by mistake (employments are not restarted: fix them on the Employees page).
create function public.cancel_offboarding(p_person_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  delete from public.offboardings where person_id = p_person_id;
  return jsonb_build_object('ok', true);
end
$$;

create function public.complete_offboarding(p_person_id uuid, p_done boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  update public.offboardings set completed_at = case when p_done then now() end where person_id = p_person_id;
  return jsonb_build_object('ok', true);
end
$$;

-- hr_people: departure and access columns
create or replace function public.hr_people() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x order by x ->> 'name'), '[]'::jsonb) from (
    select jsonb_build_object(
      'id', p.id, 'name', app.person_name(p.id),
      'clinics', (select string_agg(distinct l.name, ', ' order by l.name) from public.employments e
                  join public.employment_locations el on el.employment_id = e.id join public.locations l on l.id = el.location_id
                  where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date)),
      'start_date', (select min(e.start_date) from public.employments e where e.person_id = p.id),
      'active', exists (select 1 from public.employments e where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date)),
      'last_day', (select o.last_day from public.offboardings o where o.person_id = p.id),
      'access_revoked', p.access_revoked_at is not null,
      'checklist_done', (select count(*) from jsonb_array_elements(app.checklist(p.id)) c where (c ->> 'done')::boolean),
      'checklist_total', (select count(*) from jsonb_array_elements(app.checklist(p.id))),
      'to_sign', (select count(*) from public.person_records r where r.person_id = p.id and r.requires_signature and r.signed_at is null and r.status = 'active'),
      'to_review', (select count(*) from public.person_records r where r.person_id = p.id and r.status = 'pending_review')
    ) as x
    from public.persons p
    where p.account_id = app.my_account_id() and app.can_hr(p.id)
  ) s
$$;

-- Notifications never go to someone whose access is off.
create or replace function app.notify(p_person_ids uuid[], p_title_fr text, p_body_fr text, p_title_en text, p_body_en text,
                           p_data jsonb default '{}') returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_person record;
  v_messages jsonb := '[]'::jsonb;
  v_title text;
  v_body text;
  v_tokens text[];
begin
  for v_person in
    select p.id, p.preferred_locale from public.persons p where p.id = any (p_person_ids) and p.access_revoked_at is null
  loop
    v_title := case when v_person.preferred_locale = 'en-CA' then p_title_en else p_title_fr end;
    v_body := case when v_person.preferred_locale = 'en-CA' then p_body_en else p_body_fr end;
    select coalesce(array_agg(token), '{}') into v_tokens from app.push_tokens where person_id = v_person.id;
    insert into app.notifications (person_id, title, body, data, tokens) values (v_person.id, v_title, v_body, p_data, cardinality(v_tokens));
    select v_messages || coalesce(jsonb_agg(jsonb_build_object('to', t, 'title', v_title, 'body', v_body, 'data', p_data, 'sound', 'default')), '[]'::jsonb)
      into v_messages from unnest(v_tokens) t;
  end loop;
  -- Expo accepts up to 100 messages per request
  while jsonb_array_length(v_messages) > 0 loop
    perform app.send_expo_push((select jsonb_agg(m) from (select m from jsonb_array_elements(v_messages) m limit 100) x));
    v_messages := coalesce((select jsonb_agg(m) from (select m from jsonb_array_elements(v_messages) m offset 100) x), '[]'::jsonb);
  end loop;
exception when others then
  raise warning 'notify failed: %', sqlerrm;
end
$$;

-- Daily: turn access off when the day comes; remind HR on the last day.
create function app.offboarding_daily() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_count integer := 0;
begin
  for v in select o.person_id from public.offboardings o join public.persons p on p.id = o.person_id
           where o.revoke_access_on <= current_date and p.access_revoked_at is null loop
    perform app.revoke_access(v.person_id, null);
    v_count := v_count + 1;
  end loop;
  for v in select o.person_id, o.last_day from public.offboardings o where o.last_day = current_date and o.completed_at is null loop
    if app.remind_once('offboard:' || v.person_id || ':' || v.last_day) then
      perform app.notify(app.hr_contacts(v.person_id),
        'Dernière journée', app.person_name(v.person_id) || ' · vérifiez la liste de départ (clés, équipement, accès).',
        'Last day', app.person_name(v.person_id) || ' · check the departure list (keys, equipment, access).',
        jsonb_build_object('type', 'offboarding', 'person_id', v.person_id));
    end if;
  end loop;
  return v_count;
end
$$;

-- ================================================================ birthdays

create table public.birthday_settings (
  account_id uuid primary key references public.accounts on delete cascade default app.my_account_id(),
  auto_message boolean not null default false,
  from_owner boolean not null default true,
  from_managers boolean not null default true,
  -- {name} is replaced by the first name
  message_fr text not null default 'Bonne fête {name}! Toute l''équipe te souhaite une très belle journée. 🎂' check (length(message_fr) between 1 and 500),
  message_en text not null default 'Happy birthday {name}! The whole team wishes you a wonderful day. 🎂' check (length(message_en) between 1 and 500),
  remind_days smallint not null default 3 check (remind_days between 0 and 14),
  post_in_channel boolean not null default true,
  updated_at timestamptz not null default now()
);
-- Each manager or owner can skip the automatic message or write their own.
create table public.birthday_sender_settings (
  person_id uuid primary key references public.persons on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  send boolean not null default true,
  message_fr text check (length(message_fr) <= 500),
  message_en text check (length(message_en) <= 500),
  updated_at timestamptz not null default now()
);
alter table public.birthday_settings enable row level security;
alter table public.birthday_sender_settings enable row level security;
create policy "managers read birthday settings" on public.birthday_settings for select to authenticated
  using (account_id = app.my_account_id() and app.is_manager());
create policy "owner edits birthday settings" on public.birthday_settings for all to authenticated
  using (account_id = app.my_account_id() and app.is_owner()) with check (account_id = app.my_account_id() and app.is_owner());
create policy "own sender settings" on public.birthday_sender_settings for select to authenticated
  using (person_id = app.my_person_id());

create function public.set_my_birthday_message(p_send boolean, p_message_fr text, p_message_en text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not app.is_manager() then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  insert into public.birthday_sender_settings (person_id, account_id, send, message_fr, message_en, updated_at)
  values (app.my_person_id(), app.my_account_id(), coalesce(p_send, true), nullif(btrim(coalesce(p_message_fr, '')), ''), nullif(btrim(coalesce(p_message_en, '')), ''), now())
  on conflict (person_id) do update set send = excluded.send, message_fr = excluded.message_fr, message_en = excluded.message_en, updated_at = now();
  return jsonb_build_object('ok', true);
end
$$;

-- This year's birthday date (Feb 29 is celebrated on Feb 28 in other years).
create function app.birthday_on(p_month smallint, p_day smallint, p_year integer) returns date
language sql immutable set search_path = '' as $$
  select case when p_month = 2 and p_day = 29 and not (p_year % 4 = 0 and (p_year % 100 <> 0 or p_year % 400 = 0))
              then make_date(p_year, 2, 28) else make_date(p_year, p_month, p_day) end
$$;

create function app.next_birthday(p_month smallint, p_day smallint, p_today date) returns date
language sql immutable set search_path = '' as $$
  select case when app.birthday_on(p_month, p_day, extract(year from p_today)::int) >= p_today
              then app.birthday_on(p_month, p_day, extract(year from p_today)::int)
              else app.birthday_on(p_month, p_day, extract(year from p_today)::int + 1) end
$$;

-- People who send the birthday message: the owner(s) and the managers of the person's clinics.
create function app.birthday_senders(p_person_id uuid, s public.birthday_settings) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct x.id) filter (where x.id <> p_person_id), '{}') from (
    select ra.person_id as id from public.role_assignments ra join public.persons p on p.id = p_person_id and p.account_id = ra.account_id
    where s.from_owner and ra.role = 'owner'
    union
    select ra.person_id from public.role_assignments ra
    join public.employment_locations el on el.location_id = ra.location_id
    join public.employments e on e.id = el.employment_id and e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date)
    where s.from_managers and ra.role = 'clinic_manager'
  ) x
  where not exists (select 1 from public.birthday_sender_settings b where b.person_id = x.id and not b.send)
    and exists (select 1 from public.persons q where q.id = x.id and q.access_revoked_at is null)
$$;

-- Today's date where the person works (their first clinic's time zone, Ottawa by default).
create function app.person_today(p_person_id uuid) returns date
language sql stable security definer set search_path = '' as $$
  select (now() at time zone coalesce((
    select l.timezone from public.employments e join public.employment_locations el on el.employment_id = e.id
    join public.locations l on l.id = el.location_id
    where e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date) limit 1), 'America/Toronto'))::date
$$;

-- Upcoming birthdays of the people I manage (web), with whether a message goes out automatically.
create function public.upcoming_birthdays(p_days integer default 60) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('person_id', p.id, 'name', app.person_name(p.id), 'month', pr.birthday_month,
      'day', pr.birthday_day, 'next', app.next_birthday(pr.birthday_month, pr.birthday_day, app.person_today(p.id)),
      'share', pr.share_birthday, 'today', app.next_birthday(pr.birthday_month, pr.birthday_day, app.person_today(p.id)) = app.person_today(p.id),
      'clinics', (select string_agg(distinct l.name, ', ' order by l.name) from public.employments e
                  join public.employment_locations el on el.employment_id = e.id join public.locations l on l.id = el.location_id
                  where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date)))
    order by app.next_birthday(pr.birthday_month, pr.birthday_day, app.person_today(p.id)), p.first_name), '[]'::jsonb)
  from public.persons p
  join public.person_profiles pr on pr.person_id = p.id and pr.birthday_month is not null
  where p.account_id = app.my_account_id() and p.access_revoked_at is null
    and exists (select 1 from public.employments e where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date))
    and (app.can_manage_person(p.id) or app.can_hr(p.id))
    and app.next_birthday(pr.birthday_month, pr.birthday_day, app.person_today(p.id)) <= app.person_today(p.id) + p_days
$$;

-- People without a birthday on file (to ask them to add it).
create function public.missing_birthdays() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('person_id', p.id, 'name', app.person_name(p.id)) order by p.first_name, p.last_name), '[]'::jsonb)
  from public.persons p
  left join public.person_profiles pr on pr.person_id = p.id
  where p.account_id = app.my_account_id() and p.access_revoked_at is null and pr.birthday_month is null
    and exists (select 1 from public.employments e where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date))
    and (app.can_manage_person(p.id) or app.can_hr(p.id))
$$;

-- Find or open the direct conversation between two people.
create function app.direct_conversation(p_a uuid, p_b uuid) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_key text := least(p_a::text, p_b::text) || ':' || greatest(p_a::text, p_b::text);
  v_id uuid;
begin
  insert into public.chat_conversations (account_id, kind, direct_key, created_by)
  select account_id, 'direct', v_key, p_a from public.persons where id = p_a
  on conflict (direct_key) do nothing;
  select id into v_id from public.chat_conversations where direct_key = v_key;
  insert into public.chat_members (conversation_id, person_id, added_by) values (v_id, p_a, p_a), (v_id, p_b, p_a) on conflict do nothing;
  return v_id;
end
$$;

-- Daily (morning): reminders before the birthday, then on the day the automatic messages and the channel post.
create function app.birthdays_daily() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  s public.birthday_settings;
  v_today date;
  v_date date;
  v_sender uuid;
  v_conv uuid;
  v_text text;
  v_custom public.birthday_sender_settings;
  v_reminders integer := 0;
  v_messages integer := 0;
  v_posts integer := 0;
  v_first text;
  v_locale text;
begin
  for v in
    select p.id, p.account_id, p.first_name, p.preferred_locale, pr.birthday_month, pr.birthday_day, pr.share_birthday,
      coalesce((select l.timezone from public.employments e join public.employment_locations el on el.employment_id = e.id
                join public.locations l on l.id = el.location_id
                where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date) limit 1), 'America/Toronto') as tz
    from public.persons p
    join public.person_profiles pr on pr.person_id = p.id and pr.birthday_month is not null
    where p.access_revoked_at is null
      and exists (select 1 from public.employments e where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date))
  loop
    select * into s from public.birthday_settings where account_id = v.account_id;
    if s.account_id is null then s := row(v.account_id, false, true, true,
      'Bonne fête {name}! Toute l''équipe te souhaite une très belle journée. 🎂', 'Happy birthday {name}! The whole team wishes you a wonderful day. 🎂',
      3, true, now())::public.birthday_settings; end if;
    v_today := (now() at time zone v.tz)::date;
    v_date := app.next_birthday(v.birthday_month, v.birthday_day, v_today);
    -- Reminder a few days before, to the managers and the owner
    if s.remind_days > 0 and v_date = v_today + s.remind_days and app.remind_once('bday-remind:' || v.id || ':' || v_date) then
      v_reminders := v_reminders + 1;
      perform app.notify(app.hr_contacts(v.id) || app.owners_of(v.id),
        'Anniversaire à venir', app.person_name(v.id) || ' · ' || to_char(v_date, 'DD/MM') || case when s.auto_message then ' · message automatique prévu' else '' end,
        'Upcoming birthday', app.person_name(v.id) || ' · ' || to_char(v_date, 'MM/DD') || case when s.auto_message then ' · automatic message planned' else '' end,
        jsonb_build_object('type', 'birthday', 'person_id', v.id));
    end if;
    continue when v_date <> v_today;
    -- On the day: tell the managers (if no automatic message, it's their cue to say something)
    if app.remind_once('bday-today:' || v.id || ':' || v_date) then
      v_reminders := v_reminders + 1;
      perform app.notify(app.hr_contacts(v.id) || app.owners_of(v.id),
        'Anniversaire aujourd''hui', app.person_name(v.id) || case when s.auto_message then ' · votre message a été envoyé' else ' · pensez à lui souhaiter bonne fête' end,
        'Birthday today', app.person_name(v.id) || case when s.auto_message then ' · your message was sent' else ' · remember to wish them a happy birthday' end,
        jsonb_build_object('type', 'birthday', 'person_id', v.id));
    end if;
    -- Automatic messages from the owner and the managers, in the person's language
    if s.auto_message then
      v_first := v.first_name;
      v_locale := v.preferred_locale;
      foreach v_sender in array app.birthday_senders(v.id, s) loop
        continue when not app.remind_once('bday-msg:' || v_sender || ':' || v.id || ':' || v_date);
        select * into v_custom from public.birthday_sender_settings where person_id = v_sender;
        v_text := case when v_locale = 'en-CA' then coalesce(v_custom.message_en, s.message_en) else coalesce(v_custom.message_fr, s.message_fr) end;
        v_text := replace(replace(replace(replace(v_text, '{name}', v_first), '{prénom}', v_first), '{prenom}', v_first), '{first_name}', v_first);
        v_conv := app.direct_conversation(v_sender, v.id);
        insert into public.chat_messages (conversation_id, account_id, sender_id, body) values (v_conv, v.account_id, v_sender, v_text);
        update public.chat_conversations set last_message_at = now() where id = v_conv;
        perform app.notify(array[v.id], app.person_name(v_sender), v_text, app.person_name(v_sender), v_text,
          jsonb_build_object('type', 'chat', 'conversation_id', v_conv));
        v_messages := v_messages + 1;
      end loop;
    end if;
    -- A line in the clinic channel, if the person shares their birthday
    if s.post_in_channel and v.share_birthday and app.remind_once('bday-post:' || v.id || ':' || v_date) then
      perform app.post_in_clinic_channels(v.id, '🎂 ' || app.person_name(v.id) || ' · Bonne fête! / Happy birthday!');
      v_posts := v_posts + 1;
    end if;
  end loop;
  return jsonb_build_object('reminders', v_reminders, 'messages', v_messages, 'posts', v_posts);
end
$$;

-- The daily job now also runs offboarding and birthdays.
create or replace function app.hr_daily() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_due integer := 0;
  v_quiz integer := 0;
begin
  for v in
    select p.id as person_id, d.kind, d.due_on from public.persons p, app.evaluations_due_for(p.id) d
    where d.due_on <= current_date + 14 and p.access_revoked_at is null
  loop
    if not app.remind_once('eval:' || v.person_id || ':' || v.kind || ':' || v.due_on) then continue; end if;
    v_due := v_due + 1;
    perform app.notify(app.hr_contacts(v.person_id),
      'Évaluation à faire', app.person_name(v.person_id) || ' · ' || case v.kind when 'probation' then 'fin de probation' else 'évaluation annuelle' end || ' · ' || to_char(v.due_on, 'YYYY-MM-DD'),
      'Evaluation due', app.person_name(v.person_id) || ' · ' || case v.kind when 'probation' then 'end of probation' else 'annual evaluation' end || ' · ' || to_char(v.due_on, 'YYYY-MM-DD'),
      jsonb_build_object('type', 'evaluation_due', 'person_id', v.person_id));
  end loop;
  for v in
    select a.person_id, c.id as course_id, c.title, a.due_date as due_on, 'due' as why
    from public.course_assignments a join public.courses c on c.id = a.course_id and c.active
    left join public.course_progress pr on pr.course_id = a.course_id and pr.person_id = a.person_id
    where a.due_date between current_date and current_date + 3 and pr.passed_at is null
    union all
    select pr.person_id, c.id, c.title, (pr.passed_at + make_interval(months => c.repeat_months))::date, 'again'
    from public.course_progress pr join public.courses c on c.id = pr.course_id and c.active and c.repeat_months is not null
    where pr.passed_at + make_interval(months => c.repeat_months) between now() and now() + interval '14 days'
  loop
    if not app.remind_once('quiz:' || v.why || ':' || v.person_id || ':' || v.course_id || ':' || v.due_on) then continue; end if;
    v_quiz := v_quiz + 1;
    perform app.notify(array[v.person_id],
      case v.why when 'due' then 'Formation à terminer' else 'Quiz à refaire' end, v.title || ' · ' || to_char(v.due_on, 'YYYY-MM-DD'),
      case v.why when 'due' then 'Training to finish' else 'Quiz to redo' end, v.title || ' · ' || to_char(v.due_on, 'YYYY-MM-DD'),
      jsonb_build_object('type', 'course', 'course_id', v.course_id));
  end loop;
  return jsonb_build_object('expiring', app.remind_expiring(), 'evaluations_due', v_due, 'training', v_quiz,
    'clinic_badges', case when extract(day from current_date) = 1 then app.award_clinic_badges() else 0 end,
    'access_revoked', app.offboarding_daily(), 'birthdays', app.birthdays_daily());
end
$$;

-- ================================================================ grants

do $$
declare f text;
begin
  foreach f in array array[
    'public.my_profile()', 'public.person_profile(uuid)', 'public.update_my_profile(jsonb)', 'public.update_person_profile(uuid, jsonb)',
    'public.my_access()', 'public.person_offboarding(uuid)', 'public.start_offboarding(uuid, date, text, text, text)',
    'public.set_access(uuid, boolean)', 'public.cancel_offboarding(uuid)', 'public.complete_offboarding(uuid, boolean)', 'public.hr_people()',
    'public.set_my_birthday_message(boolean, text, text)', 'public.upcoming_birthdays(integer)', 'public.missing_birthdays()'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end
$$;
grant execute on function app.valid_birthday(smallint, smallint) to authenticated;
revoke execute on function app.person_today(uuid), app.save_profile(uuid, jsonb), app.revoke_access(uuid, uuid), app.offboarding_daily(), app.birthdays_daily(),
  app.direct_conversation(uuid, uuid), app.birthday_senders(uuid, public.birthday_settings), app.profile_json(uuid) from public, anon, authenticated;
