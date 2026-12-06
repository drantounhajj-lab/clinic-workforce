-- Phase 4, part 1: HR permission, the employee file (documents, signing, discipline, private notes),
-- the new-hire checklist, the expiry list and reminders.

-- ---------------------------------------------------------------- HR permission

-- Custom roles can now carry "hr": open employee files, write evaluations, discipline and notes.
do $$
declare c text;
begin
  for c in select conname from pg_constraint
           where conrelid = 'public.custom_roles'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%permissions%'
  loop
    execute format('alter table public.custom_roles drop constraint %I', c);
  end loop;
end
$$;
alter table public.custom_roles add constraint custom_roles_permissions_check
  check (permissions <@ array['schedule', 'employees', 'punches', 'clinics', 'kiosks', 'hr']::text[]);

-- Who can open someone's HR file: the owner, an admin of a company that employs them, a manager of one of
-- their clinics, or a custom role with "hr" at one of their clinics. Never your own file.
create function app.can_hr(p_person_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_person_id is distinct from app.my_person_id()
    and exists (select 1 from public.persons x where x.id = p_person_id and x.account_id = app.my_account_id())
    and (app.is_owner() or exists (
      select 1 from public.employments e
      left join public.employment_locations el on el.employment_id = e.id
      where e.person_id = p_person_id
        and (app.manages_company(e.company_id) or (el.location_id is not null and app.can(el.location_id, 'hr')))))
$$;

-- Can open at least one HR file (shows the HR page).
create function app.hr_anywhere() returns boolean
language sql stable security definer set search_path = '' as $$
  select app.can_anywhere('hr')
$$;

-- People to tell about someone's file: managers and HR roles of their clinics; if none, company admins and the owner.
create function app.hr_contacts(p_person_id uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  with near as (
    select ra.person_id as id
    from public.role_assignments ra
    join public.employment_locations el on el.location_id = ra.location_id
    join public.employments e on e.id = el.employment_id and e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date)
    where ra.role = 'clinic_manager'
    union
    select a.person_id
    from public.custom_role_assignments a
    join public.custom_roles r on r.id = a.custom_role_id and 'hr' = any (r.permissions)
    join public.employment_locations el on el.location_id = a.location_id
    join public.employments e on e.id = el.employment_id and e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date)
  ), far as (
    select ra.person_id as id
    from public.role_assignments ra
    join public.employments e on e.person_id = p_person_id and e.company_id = ra.company_id and (e.end_date is null or e.end_date >= current_date)
    where ra.role = 'company_admin'
    union
    select ra.person_id from public.role_assignments ra
    join public.persons p on p.id = p_person_id and p.account_id = ra.account_id
    where ra.role = 'owner'
  )
  select coalesce(
    (select array_agg(distinct id) from near where id <> p_person_id having count(*) > 0),
    (select array_agg(distinct id) from far where id <> p_person_id),
    '{}')
$$;

-- Owners and company admins of someone's employers (milestones, rewards).
create function app.owners_of(p_person_id uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct ra.person_id) filter (where ra.person_id <> p_person_id), '{}')
  from public.role_assignments ra
  join public.persons p on p.id = p_person_id and p.account_id = ra.account_id
  where ra.role = 'owner'
     or (ra.role = 'company_admin' and exists (
           select 1 from public.employments e where e.person_id = p_person_id and e.company_id = ra.company_id
             and (e.end_date is null or e.end_date >= current_date)))
$$;

-- Reminders sent once, by key.
create table app.hr_reminders (
  key text primary key,
  sent_at timestamptz not null default now()
);

create function app.remind_once(p_key text) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  insert into app.hr_reminders (key) values (p_key) on conflict do nothing;
  return found;
end
$$;

-- ---------------------------------------------------------------- the employee file

create table public.person_records (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  category text not null check (category in ('contract', 'licence', 'cpr', 'certificate', 'tax_form', 'id', 'discipline', 'note', 'other')),
  discipline_level text check (discipline_level in ('verbal', 'written', 'final', 'suspension')),
  title text not null check (length(btrim(title)) between 1 and 150),
  body text check (length(body) <= 5000),
  storage_path text,
  file_name text check (length(file_name) <= 200),
  mime_type text,
  size_bytes bigint,
  -- fingerprint of the file, taken when it was uploaded (the signature records which file was signed)
  sha256 text check (sha256 ~ '^[0-9a-f]{64}$'),
  visible_to_employee boolean not null default true,
  requires_signature boolean not null default false,
  expires_on date,
  status text not null default 'active' check (status in ('active', 'pending_review', 'rejected', 'archived')),
  review_note text check (length(review_note) <= 500),
  credential_id uuid references public.credentials on delete set null,
  created_by uuid references public.persons on delete set null,
  created_at timestamptz not null default now(),
  reviewed_by uuid references public.persons on delete set null,
  reviewed_at timestamptz,
  signed_at timestamptz,
  signed_name text check (length(signed_name) <= 120),
  -- the drawn signature as SVG path data, in a 300 x 120 box
  signature text check (length(signature) <= 60000 and signature ~ '^[MLml0-9 .,-]+$'),
  signed_device text check (length(signed_device) <= 200),
  signed_sha256 text,
  employee_comment text check (length(employee_comment) <= 2000),
  check (discipline_level is null or category = 'discipline'),
  check (category <> 'discipline' or discipline_level is not null),
  check (category <> 'note' or (not visible_to_employee and not requires_signature)),
  check (not requires_signature or visible_to_employee),
  check (storage_path is not null or length(btrim(coalesce(body, ''))) > 0)
);
create index on public.person_records (person_id, created_at desc);
create index on public.person_records (account_id, expires_on) where expires_on is not null;

alter table public.person_records enable row level security;
-- HR reads the whole file; the employee reads what is shared with them. Writes go through the functions below.
create policy "HR and the employee read the file" on public.person_records for select to authenticated
  using (app.can_hr(person_id) or (person_id = app.my_person_id() and visible_to_employee));

-- Signed records and discipline can't be changed or deleted; only archived (hidden from lists).
create function app.lock_person_record() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    if old.signed_at is not null or old.category = 'discipline' then
      raise exception 'record_locked' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if old.signed_at is not null and (
       new.title, new.body, new.storage_path, new.sha256, new.category, new.discipline_level, new.person_id,
       new.visible_to_employee, new.requires_signature, new.signed_at, new.signed_name, new.signature, new.signed_sha256, new.employee_comment
     ) is distinct from (
       old.title, old.body, old.storage_path, old.sha256, old.category, old.discipline_level, old.person_id,
       old.visible_to_employee, old.requires_signature, old.signed_at, old.signed_name, old.signature, old.signed_sha256, old.employee_comment
     ) then
    raise exception 'record_locked' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger person_records_lock before update or delete on public.person_records
  for each row execute function app.lock_person_record();

-- HR adds a record: a document (file uploaded first), a discipline record or a private note.
create function public.add_person_record(
  p_person_id uuid, p_category text, p_title text, p_body text default null,
  p_storage_path text default null, p_file_name text default null, p_mime_type text default null, p_size_bytes bigint default null,
  p_sha256 text default null, p_visible boolean default true, p_requires_signature boolean default false,
  p_expires_on date default null, p_discipline_level text default null
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid;
  v_visible boolean := case when p_category = 'note' then false else coalesce(p_visible, true) end;
  v_sign boolean := case when p_category = 'note' then false else coalesce(p_requires_signature, false) end;
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if p_storage_path is not null and split_part(p_storage_path, '/', 3) <> p_person_id::text then
    return jsonb_build_object('ok', false, 'reason', 'bad_file');
  end if;
  if v_sign then v_visible := true; end if;
  insert into public.person_records (account_id, person_id, category, discipline_level, title, body, storage_path, file_name,
    mime_type, size_bytes, sha256, visible_to_employee, requires_signature, expires_on, created_by)
  values (app.my_account_id(), p_person_id, p_category, case when p_category = 'discipline' then p_discipline_level end,
    btrim(p_title), nullif(btrim(coalesce(p_body, '')), ''), p_storage_path, p_file_name, p_mime_type, p_size_bytes, lower(p_sha256),
    v_visible, v_sign, p_expires_on, app.my_person_id())
  returning id into v_id;
  if v_sign then
    perform app.notify(array[p_person_id],
      'Document à signer', btrim(p_title), 'Document to sign', btrim(p_title),
      jsonb_build_object('type', 'hr_record', 'record_id', v_id));
  elsif v_visible then
    perform app.notify(array[p_person_id],
      'Nouveau document dans votre dossier', btrim(p_title), 'New document in your file', btrim(p_title),
      jsonb_build_object('type', 'hr_record', 'record_id', v_id));
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

-- HR edits a record that isn't signed yet.
create function public.update_person_record(
  p_id uuid, p_title text, p_body text, p_visible boolean, p_requires_signature boolean, p_expires_on date
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r public.person_records;
begin
  select * into r from public.person_records where id = p_id;
  if r.id is null or not app.can_hr(r.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if r.signed_at is not null then return jsonb_build_object('ok', false, 'reason', 'record_locked'); end if;
  update public.person_records set
    title = btrim(p_title),
    body = nullif(btrim(coalesce(p_body, '')), ''),
    visible_to_employee = case when r.category = 'note' then false else coalesce(p_visible, true) or coalesce(p_requires_signature, false) end,
    requires_signature = case when r.category = 'note' then false else coalesce(p_requires_signature, false) end,
    expires_on = p_expires_on
  where id = p_id;
  return jsonb_build_object('ok', true);
end
$$;

-- Archive (hide) or restore. Signed records stay readable by the employee.
create function public.archive_person_record(p_id uuid, p_archived boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r public.person_records;
begin
  select * into r from public.person_records where id = p_id;
  if r.id is null or not app.can_hr(r.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if r.status in ('pending_review', 'rejected') and not p_archived then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  update public.person_records set status = case when p_archived then 'archived' else 'active' end where id = p_id;
  return jsonb_build_object('ok', true);
end
$$;

-- Delete a record added by mistake: never a signed record or discipline.
create function public.delete_person_record(p_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r public.person_records;
begin
  select * into r from public.person_records where id = p_id;
  if r.id is null or not app.can_hr(r.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if r.signed_at is not null or r.category = 'discipline' then return jsonb_build_object('ok', false, 'reason', 'record_locked'); end if;
  delete from public.person_records where id = p_id;
  return jsonb_build_object('ok', true, 'storage_path', r.storage_path);
end
$$;

-- The employee adds a document to their own file (renewed licence, CPR card...). A manager approves it.
create function public.submit_my_record(
  p_category text, p_title text, p_storage_path text, p_file_name text, p_mime_type text default null,
  p_size_bytes bigint default null, p_expires_on date default null, p_sha256 text default null
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_id uuid;
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  if p_category not in ('licence', 'cpr', 'certificate', 'tax_form', 'id', 'other') then
    return jsonb_build_object('ok', false, 'reason', 'category');
  end if;
  if p_storage_path is null or split_part(p_storage_path, '/', 1) <> app.my_account_id()::text
     or split_part(p_storage_path, '/', 2) <> 'people' or split_part(p_storage_path, '/', 3) <> v_me::text then
    return jsonb_build_object('ok', false, 'reason', 'bad_file');
  end if;
  insert into public.person_records (account_id, person_id, category, title, storage_path, file_name, mime_type, size_bytes,
    sha256, visible_to_employee, expires_on, status, created_by)
  values (app.my_account_id(), v_me, p_category, btrim(p_title), p_storage_path, p_file_name, p_mime_type, p_size_bytes,
    lower(p_sha256), true, p_expires_on, 'pending_review', v_me)
  returning id into v_id;
  perform app.notify(app.hr_contacts(v_me),
    'Document à approuver', app.person_name(v_me) || ' · ' || btrim(p_title),
    'Document to approve', app.person_name(v_me) || ' · ' || btrim(p_title),
    jsonb_build_object('type', 'hr_review', 'record_id', v_id, 'person_id', v_me));
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

-- A manager approves or refuses an uploaded document. Approving a licence, CPR card or certificate with an
-- expiry date updates the person's credential (an expired credential blocks publishing their schedule).
create function public.review_person_record(p_id uuid, p_approve boolean, p_note text default null, p_credential_id uuid default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r public.person_records;
  v_cred uuid;
begin
  select * into r from public.person_records where id = p_id;
  if r.id is null or not app.can_hr(r.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if r.status <> 'pending_review' then return jsonb_build_object('ok', false, 'reason', 'not_pending'); end if;
  if p_approve and r.expires_on is not null and r.category in ('licence', 'cpr', 'certificate') then
    if p_credential_id is not null then
      update public.credentials set expires_on = r.expires_on
      where id = p_credential_id and person_id = r.person_id returning id into v_cred;
    end if;
    if v_cred is null then
      insert into public.credentials (account_id, person_id, name, expires_on, blocks_scheduling)
      values (r.account_id, r.person_id, r.title, r.expires_on, r.category in ('licence', 'cpr'))
      returning id into v_cred;
    end if;
  end if;
  update public.person_records set
    status = case when p_approve then 'active' else 'rejected' end,
    review_note = nullif(btrim(coalesce(p_note, '')), ''),
    reviewed_by = app.my_person_id(), reviewed_at = now(), credential_id = coalesce(v_cred, credential_id)
  where id = p_id;
  perform app.notify(array[r.person_id],
    case when p_approve then 'Document approuvé' else 'Document refusé' end, r.title || coalesce(' · ' || nullif(btrim(p_note), ''), ''),
    case when p_approve then 'Document approved' else 'Document refused' end, r.title || coalesce(' · ' || nullif(btrim(p_note), ''), ''),
    jsonb_build_object('type', 'hr_record', 'record_id', r.id));
  return jsonb_build_object('ok', true, 'credential_id', v_cred);
end
$$;

-- The employee signs (or, for discipline, acknowledges receipt). Records the name, the drawn signature,
-- the device, the time and the fingerprint of the file that was signed. The record is locked after.
create function public.sign_person_record(p_id uuid, p_name text, p_signature text, p_device text default null, p_comment text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r public.person_records;
begin
  select * into r from public.person_records where id = p_id;
  if r.id is null or r.person_id is distinct from app.my_person_id() or not r.visible_to_employee then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if not r.requires_signature then return jsonb_build_object('ok', false, 'reason', 'no_signature_needed'); end if;
  if r.signed_at is not null then return jsonb_build_object('ok', false, 'reason', 'already_signed'); end if;
  if length(btrim(coalesce(p_name, ''))) < 2 then return jsonb_build_object('ok', false, 'reason', 'name'); end if;
  if coalesce(length(p_signature), 0) < 10 or p_signature !~ '^[MLml0-9 .,-]+$' then
    return jsonb_build_object('ok', false, 'reason', 'signature');
  end if;
  update public.person_records set
    signed_at = now(), signed_name = btrim(p_name), signature = p_signature, signed_device = left(p_device, 200),
    signed_sha256 = sha256, employee_comment = nullif(btrim(coalesce(p_comment, '')), '')
  where id = p_id;
  perform app.notify(app.hr_contacts(r.person_id),
    'Document signé', app.person_name(r.person_id) || ' · ' || r.title,
    'Document signed', app.person_name(r.person_id) || ' · ' || r.title,
    jsonb_build_object('type', 'hr_signed', 'record_id', r.id, 'person_id', r.person_id));
  return jsonb_build_object('ok', true);
end
$$;

-- The employee's own file, for the phone.
create function public.my_records() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id, 'category', r.category, 'discipline_level', r.discipline_level, 'title', r.title, 'body', r.body,
      'storage_path', r.storage_path, 'file_name', r.file_name, 'expires_on', r.expires_on, 'status', r.status,
      'review_note', r.review_note, 'requires_signature', r.requires_signature, 'signed_at', r.signed_at,
      'employee_comment', r.employee_comment, 'created_at', r.created_at)
    order by (r.requires_signature and r.signed_at is null) desc, r.created_at desc), '[]'::jsonb)
  from public.person_records r
  where r.person_id = app.my_person_id() and r.visible_to_employee
$$;

-- ---------------------------------------------------------------- new-hire checklist

create table public.onboarding_items (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade default app.my_account_id(),
  title text not null check (length(btrim(title)) between 1 and 150),
  -- done automatically when the file has an approved record of this category (signed, if needs_signature)
  category text check (category in ('contract', 'licence', 'cpr', 'certificate', 'tax_form', 'id', 'other')),
  needs_signature boolean not null default false,
  sort integer not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create table public.onboarding_checks (
  item_id uuid not null references public.onboarding_items on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  checked_by uuid references public.persons on delete set null,
  checked_at timestamptz not null default now(),
  primary key (item_id, person_id)
);
alter table public.onboarding_items enable row level security;
alter table public.onboarding_checks enable row level security;
create policy "members read checklist items" on public.onboarding_items for select to authenticated
  using (account_id = app.my_account_id());
create policy "HR edits checklist items" on public.onboarding_items for all to authenticated
  using (account_id = app.my_account_id() and app.hr_anywhere()) with check (account_id = app.my_account_id() and app.hr_anywhere());
create policy "HR and the employee read checks" on public.onboarding_checks for select to authenticated
  using (person_id = app.my_person_id() or app.can_hr(person_id));

create function app.checklist(p_person_id uuid) returns jsonb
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
  where i.active
$$;

create function public.person_checklist(p_person_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not (app.can_hr(p_person_id) or p_person_id = app.my_person_id()) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  return jsonb_build_object('ok', true, 'items', app.checklist(p_person_id));
end
$$;

create function public.check_onboarding_item(p_person_id uuid, p_item_id uuid, p_done boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if p_done then
    insert into public.onboarding_checks (item_id, person_id, account_id, checked_by)
    select i.id, p_person_id, i.account_id, app.my_person_id() from public.onboarding_items i
    where i.id = p_item_id and i.account_id = app.my_account_id()
    on conflict do nothing;
  else
    delete from public.onboarding_checks where item_id = p_item_id and person_id = p_person_id;
  end if;
  return jsonb_build_object('ok', true);
end
$$;

-- Everyone in my HR scope with their checklist progress, open signatures and files to review.
create function public.hr_people() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x order by x ->> 'name'), '[]'::jsonb) from (
    select jsonb_build_object(
      'id', p.id, 'name', app.person_name(p.id),
      'clinics', (select string_agg(distinct l.name, ', ' order by l.name) from public.employments e
                  join public.employment_locations el on el.employment_id = e.id join public.locations l on l.id = el.location_id
                  where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date)),
      'start_date', (select min(e.start_date) from public.employments e where e.person_id = p.id),
      'active', exists (select 1 from public.employments e where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date)),
      'checklist_done', (select count(*) from jsonb_array_elements(app.checklist(p.id)) c where (c ->> 'done')::boolean),
      'checklist_total', (select count(*) from jsonb_array_elements(app.checklist(p.id))),
      'to_sign', (select count(*) from public.person_records r where r.person_id = p.id and r.requires_signature and r.signed_at is null and r.status = 'active'),
      'to_review', (select count(*) from public.person_records r where r.person_id = p.id and r.status = 'pending_review')
    ) as x
    from public.persons p
    where p.account_id = app.my_account_id() and app.can_hr(p.id)
  ) s
$$;

-- Licences, CPR cards and other documents that expire within p_days (or already expired), across my HR scope.
create function public.hr_expiring(p_days integer default 60) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x order by (x ->> 'expires_on')::date, x ->> 'name'), '[]'::jsonb) from (
    select jsonb_build_object('kind', 'credential', 'id', c.id, 'person_id', c.person_id, 'name', app.person_name(c.person_id),
             'title', c.name, 'expires_on', c.expires_on, 'blocks_scheduling', c.blocks_scheduling) as x
    from public.credentials c
    where c.account_id = app.my_account_id() and c.expires_on is not null and c.expires_on <= current_date + p_days and app.can_hr(c.person_id)
    union all
    select jsonb_build_object('kind', 'record', 'id', r.id, 'person_id', r.person_id, 'name', app.person_name(r.person_id),
             'title', r.title, 'expires_on', r.expires_on, 'blocks_scheduling', false)
    from public.person_records r
    where r.account_id = app.my_account_id() and r.expires_on is not null and r.status = 'active' and r.credential_id is null
      and r.expires_on <= current_date + p_days and app.can_hr(r.person_id)
  ) s
$$;

-- ---------------------------------------------------------------- file storage

-- Files of the employee file live under <account>/people/<person>/...
create or replace function app.can_read_file(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(p_name, '/', 1) = app.my_account_id()::text and case split_part(p_name, '/', 2)
    when 'documents' then app.is_hr() or exists (
      select 1 from public.document_versions v
      join public.document_views w on w.version_id = v.id
      where v.storage_path = p_name and w.person_id = app.my_person_id() and w.opened_at > now() - interval '15 minutes')
    when 'forms' then split_part(p_name, '/', 3) = app.my_person_id()::text or exists (
      select 1 from public.form_submissions s
      where s.person_id::text = split_part(p_name, '/', 3) and s.answers::text like '%' || p_name || '%'
        and (app.can_manage_person(s.person_id) or (s.location_id is not null and app.can(s.location_id, 'employees'))))
    when 'courses' then app.is_hr() or exists (
      select 1 from public.course_assignments a
      where a.course_id::text = split_part(p_name, '/', 3) and a.person_id = app.my_person_id())
    when 'people' then
      (split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.can_hr(split_part(p_name, '/', 3)::uuid))
      or (split_part(p_name, '/', 3) = app.my_person_id()::text and exists (
            select 1 from public.person_records r
            where r.storage_path = p_name and r.person_id = app.my_person_id() and r.visible_to_employee))
    else false
  end
$$;

create or replace function app.can_write_file(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(p_name, '/', 1) = app.my_account_id()::text and case split_part(p_name, '/', 2)
    when 'documents' then app.is_hr()
    when 'courses' then app.is_hr()
    when 'forms' then split_part(p_name, '/', 3) = app.my_person_id()::text
    when 'people' then split_part(p_name, '/', 3) = app.my_person_id()::text
      or (split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.can_hr(split_part(p_name, '/', 3)::uuid))
    else false
  end
$$;

-- Files of the employee file are never deleted from storage (a signed file must stay as it was).
drop policy if exists "workforce files: delete" on storage.objects;
create policy "workforce files: delete" on storage.objects for delete to authenticated
  using (bucket_id = 'workforce' and app.is_hr() and split_part(name, '/', 1) = app.my_account_id()::text
         and split_part(name, '/', 2) <> 'people');

-- ---------------------------------------------------------------- daily reminders (expiry)

-- 30 days before a licence, CPR card or other document expires: the employee and their managers, once.
create function app.remind_expiring() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_count integer := 0;
begin
  for v in
    select 'cred:' || c.id || ':' || c.expires_on as key, c.person_id, c.name as title, c.expires_on
    from public.credentials c
    join public.persons p on p.id = c.person_id
    where c.expires_on between current_date and current_date + 30
      and exists (select 1 from public.employments e where e.person_id = c.person_id and (e.end_date is null or e.end_date >= current_date))
    union all
    select 'rec:' || r.id || ':' || r.expires_on, r.person_id, r.title, r.expires_on
    from public.person_records r
    where r.expires_on between current_date and current_date + 30 and r.status = 'active' and r.credential_id is null
      and exists (select 1 from public.employments e where e.person_id = r.person_id and (e.end_date is null or e.end_date >= current_date))
  loop
    if not app.remind_once(v.key) then continue; end if;
    v_count := v_count + 1;
    perform app.notify(array[v.person_id],
      'Document bientôt expiré', v.title || ' expire le ' || to_char(v.expires_on, 'YYYY-MM-DD') || '. Ajoutez la nouvelle version dans votre dossier.',
      'Document expiring soon', v.title || ' expires on ' || to_char(v.expires_on, 'YYYY-MM-DD') || '. Add the new one to your file.',
      jsonb_build_object('type', 'hr_expiring'));
    perform app.notify(app.hr_contacts(v.person_id),
      'Document bientôt expiré', app.person_name(v.person_id) || ' · ' || v.title || ' · ' || to_char(v.expires_on, 'YYYY-MM-DD'),
      'Document expiring soon', app.person_name(v.person_id) || ' · ' || v.title || ' · ' || to_char(v.expires_on, 'YYYY-MM-DD'),
      jsonb_build_object('type', 'hr_expiring', 'person_id', v.person_id));
  end loop;
  return v_count;
end
$$;

-- ---------------------------------------------------------------- grants

do $$
declare f text;
begin
  foreach f in array array[
    'public.add_person_record(uuid, text, text, text, text, text, text, bigint, text, boolean, boolean, date, text)',
    'public.update_person_record(uuid, text, text, boolean, boolean, date)',
    'public.archive_person_record(uuid, boolean)', 'public.delete_person_record(uuid)',
    'public.submit_my_record(text, text, text, text, text, bigint, date, text)',
    'public.review_person_record(uuid, boolean, text, uuid)', 'public.sign_person_record(uuid, text, text, text, text)',
    'public.my_records()', 'public.person_checklist(uuid)', 'public.check_onboarding_item(uuid, uuid, boolean)',
    'public.hr_people()', 'public.hr_expiring(integer)'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end
$$;
grant execute on function app.can_hr(uuid), app.hr_anywhere(), app.checklist(uuid) to authenticated;
revoke execute on function app.remind_once(text), app.remind_expiring(), app.hr_contacts(uuid), app.owners_of(uuid) from public, anon, authenticated;
