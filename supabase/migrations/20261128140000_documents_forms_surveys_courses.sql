-- Nov 28: files, company policies (who opened what, when), forms and checklists, surveys, training courses.
--
-- Files live in Supabase Storage, bucket "workforce", under <account id>/<area>/...
--   documents/<document id>/<file>   policies: managers upload; an employee can download a file only right after
--                                     opening it through open_document(), so every read is logged
--   forms/<person id>/<file>          photos attached to a form by that person
--   courses/<course id>/<file>        course material

-- ---------------------------------------------------------------- who manages HR content

-- Owner, company admins, clinic managers, and custom roles with the "employees" permission.
create function app.is_hr() returns boolean
language sql stable security definer set search_path = '' as $$
  select app.can_anywhere('employees')
$$;

-- Content aimed at an audience: null lists mean everyone in the account.
create function app.in_audience(p_person_id uuid, p_company_ids uuid[], p_location_ids uuid[], p_job_role_ids uuid[]) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.employments e
    where e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date)
      and (p_company_ids is null or cardinality(p_company_ids) = 0 or e.company_id = any (p_company_ids))
      and (p_job_role_ids is null or cardinality(p_job_role_ids) = 0 or e.job_role_id = any (p_job_role_ids))
      and (p_location_ids is null or cardinality(p_location_ids) = 0 or exists (
        select 1 from public.employment_locations el where el.employment_id = e.id and el.location_id = any (p_location_ids)))
  )
$$;

-- ---------------------------------------------------------------- policies (documents)

create table public.documents (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade default app.my_account_id(),
  title text not null check (length(btrim(title)) between 1 and 150),
  category text not null default 'policy' check (category in ('policy', 'procedure', 'form', 'other')),
  description text check (length(description) <= 1000),
  company_ids uuid[],
  location_ids uuid[],
  job_role_ids uuid[],
  archived boolean not null default false,
  created_by uuid references public.persons on delete set null default app.my_person_id(),
  created_at timestamptz not null default now()
);

create table public.document_versions (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  version integer not null,
  storage_path text not null,
  file_name text not null check (length(file_name) between 1 and 200),
  mime_type text,
  size_bytes bigint,
  note text check (length(note) <= 500),
  uploaded_by uuid references public.persons on delete set null,
  uploaded_at timestamptz not null default now(),
  unique (document_id, version)
);

create table public.document_views (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents on delete cascade,
  version_id uuid not null references public.document_versions on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  platform text check (platform in ('ios', 'android', 'web')),
  opened_at timestamptz not null default now()
);
create index on public.document_views (document_id, person_id, opened_at desc);
create index on public.document_views (person_id, opened_at desc);

alter table public.documents enable row level security;
alter table public.document_versions enable row level security;
alter table public.document_views enable row level security;

create function app.can_see_document(p_document_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.documents d
    where d.id = p_document_id and d.account_id = app.my_account_id()
      and (app.is_hr() or (not d.archived and app.in_audience(app.my_person_id(), d.company_ids, d.location_ids, d.job_role_ids)))
  )
$$;

create policy "audience and HR read documents" on public.documents for select to authenticated
  using (app.can_see_document(id));
create policy "HR add documents" on public.documents for insert to authenticated
  with check (account_id = app.my_account_id() and app.is_hr());
create policy "HR edit documents" on public.documents for update to authenticated
  using (account_id = app.my_account_id() and app.is_hr()) with check (account_id = app.my_account_id() and app.is_hr());
create policy "HR delete documents" on public.documents for delete to authenticated
  using (account_id = app.my_account_id() and app.is_hr());
create policy "audience and HR read versions" on public.document_versions for select to authenticated
  using (app.can_see_document(document_id));
create policy "the reader and their managers see opens" on public.document_views for select to authenticated
  using (person_id = app.my_person_id() or (account_id = app.my_account_id() and app.can_manage_person(person_id)));

-- Publish a new policy, or a new version of one (the file is already uploaded to storage_path).
create function public.publish_document(p_document_id uuid, p_title text, p_category text, p_description text,
                                        p_company_ids uuid[], p_location_ids uuid[], p_job_role_ids uuid[],
                                        p_storage_path text, p_file_name text, p_mime_type text, p_size_bytes bigint,
                                        p_note text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid := p_document_id;
  v_version integer;
  v_account uuid := app.my_account_id();
  v_people uuid[];
  v_title text;
begin
  if not app.is_hr() then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if p_storage_path is null or split_part(p_storage_path, '/', 1) <> v_account::text or split_part(p_storage_path, '/', 2) <> 'documents' then
    return jsonb_build_object('ok', false, 'reason', 'bad_path');
  end if;
  if v_id is null then
    insert into public.documents (account_id, title, category, description, company_ids, location_ids, job_role_ids, created_by)
    values (v_account, btrim(p_title), coalesce(p_category, 'policy'), nullif(btrim(coalesce(p_description, '')), ''),
            nullif(p_company_ids, '{}'), nullif(p_location_ids, '{}'), nullif(p_job_role_ids, '{}'), app.my_person_id())
    returning id into v_id;
  elsif not exists (select 1 from public.documents where id = v_id and account_id = v_account) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select coalesce(max(version), 0) + 1 into v_version from public.document_versions where document_id = v_id;
  insert into public.document_versions (document_id, account_id, version, storage_path, file_name, mime_type, size_bytes, note, uploaded_by)
  values (v_id, v_account, v_version, p_storage_path, p_file_name, p_mime_type, p_size_bytes, nullif(btrim(coalesce(p_note, '')), ''), app.my_person_id());

  -- Tell the people concerned
  select d.title into v_title from public.documents d where d.id = v_id;
  select coalesce(array_agg(p.id), '{}') into v_people
  from public.persons p join public.documents d on d.id = v_id
  where p.account_id = v_account and app.in_audience(p.id, d.company_ids, d.location_ids, d.job_role_ids);
  perform app.notify(v_people,
    case when v_version = 1 then 'Nouvelle politique' else 'Politique mise à jour' end, v_title || '. Ouvrez l''application pour la consulter.',
    case when v_version = 1 then 'New policy' else 'Policy updated' end, v_title || '. Open the app to read it.',
    jsonb_build_object('type', 'document', 'document_id', v_id));
  return jsonb_build_object('ok', true, 'id', v_id, 'version', v_version);
end
$$;

-- Opening a policy: logged (who, which version, when), then the file can be downloaded for 15 minutes.
create function public.open_document(p_document_id uuid, p_platform text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_version public.document_versions;
  v_person uuid := app.my_person_id();
begin
  if v_person is null or not app.can_see_document(p_document_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  select * into v_version from public.document_versions where document_id = p_document_id order by version desc limit 1;
  if v_version.id is null then return jsonb_build_object('ok', false, 'reason', 'no_file'); end if;
  insert into public.document_views (document_id, version_id, account_id, person_id, platform)
  values (p_document_id, v_version.id, v_version.account_id, v_person, case when p_platform in ('ios', 'android', 'web') then p_platform end);
  return jsonb_build_object('ok', true, 'path', v_version.storage_path, 'file_name', v_version.file_name,
    'mime_type', v_version.mime_type, 'version', v_version.version);
end
$$;

-- Policies for me, with whether I opened the latest version.
create function public.my_documents() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', d.id, 'title', d.title, 'category', d.category, 'description', d.description,
      'version', v.version, 'file_name', v.file_name, 'updated_at', v.uploaded_at,
      'opened_at', (select max(w.opened_at) from public.document_views w where w.document_id = d.id and w.person_id = app.my_person_id()),
      'opened_latest', exists (select 1 from public.document_views w where w.version_id = v.id and w.person_id = app.my_person_id())
    ) order by d.category, d.title), '[]'::jsonb)
  from public.documents d
  join lateral (select * from public.document_versions x where x.document_id = d.id order by x.version desc limit 1) v on true
  where d.account_id = app.my_account_id() and not d.archived
    and app.in_audience(app.my_person_id(), d.company_ids, d.location_ids, d.job_role_ids)
$$;

-- For managers: everyone the policy is for, and when they opened it (only people this manager manages).
create function public.document_report(p_document_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  d public.documents;
  v_latest uuid;
begin
  select * into d from public.documents where id = p_document_id and account_id = app.my_account_id();
  if d.id is null or not app.is_hr() then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  select id into v_latest from public.document_versions where document_id = d.id order by version desc limit 1;
  return jsonb_build_object('ok', true, 'people', coalesce((
    select jsonb_agg(jsonb_build_object(
        'person_id', p.id,
        'opens', (select count(*) from public.document_views w where w.document_id = d.id and w.person_id = p.id),
        'first_opened_at', (select min(w.opened_at) from public.document_views w where w.document_id = d.id and w.person_id = p.id),
        'last_opened_at', (select max(w.opened_at) from public.document_views w where w.document_id = d.id and w.person_id = p.id),
        'opened_latest', exists (select 1 from public.document_views w where w.version_id = v_latest and w.person_id = p.id)
      ) order by p.last_name, p.first_name)
    from public.persons p
    where p.account_id = d.account_id and app.in_audience(p.id, d.company_ids, d.location_ids, d.job_role_ids)
      and app.can_manage_person(p.id)
  ), '[]'::jsonb));
end
$$;

-- ---------------------------------------------------------------- forms and checklists

create table public.form_templates (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade default app.my_account_id(),
  title text not null check (length(btrim(title)) between 1 and 150),
  description text check (length(description) <= 1000),
  -- [{id, type: text|number|yesno|choice|date|photo|check, label, required, options[]}]
  fields jsonb not null default '[]' check (jsonb_typeof(fields) = 'array'),
  location_ids uuid[],
  job_role_ids uuid[],
  active boolean not null default true,
  created_by uuid references public.persons on delete set null default app.my_person_id(),
  created_at timestamptz not null default now()
);
create table public.form_submissions (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  template_id uuid not null references public.form_templates on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  location_id uuid references public.locations on delete set null,
  answers jsonb not null,
  -- The questions as they were when answered
  fields_snapshot jsonb not null,
  submitted_at timestamptz not null default now()
);
create index on public.form_submissions (template_id, submitted_at desc);
alter table public.form_templates enable row level security;
alter table public.form_submissions enable row level security;
create policy "members read forms" on public.form_templates for select to authenticated
  using (account_id = app.my_account_id() and (app.is_hr() or (active and app.in_audience(app.my_person_id(), null, location_ids, job_role_ids))));
create policy "HR write forms" on public.form_templates for all to authenticated
  using (account_id = app.my_account_id() and app.is_hr()) with check (account_id = app.my_account_id() and app.is_hr());
create policy "the author and managers read submissions" on public.form_submissions for select to authenticated
  using (person_id = app.my_person_id()
         or (account_id = app.my_account_id() and (app.can_manage_person(person_id) or (location_id is not null and app.can(location_id, 'employees')))));

create function public.submit_form(p_template_id uuid, p_location_id uuid, p_answers jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  t public.form_templates;
  f jsonb;
  v_person uuid := app.my_person_id();
  v_id uuid;
  v_answer jsonb;
begin
  select * into t from public.form_templates where id = p_template_id and account_id = app.my_account_id() and active;
  if t.id is null or v_person is null or not app.in_audience(v_person, null, t.location_ids, t.job_role_ids) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if p_location_id is not null and not exists (
    select 1 from public.employment_locations el join public.employments e on e.id = el.employment_id
    where e.person_id = v_person and el.location_id = p_location_id
  ) then
    return jsonb_build_object('ok', false, 'reason', 'not_assigned');
  end if;
  if jsonb_typeof(p_answers) <> 'object' or length(p_answers::text) > 20000 then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  for f in select * from jsonb_array_elements(t.fields) loop
    v_answer := p_answers -> (f ->> 'id');
    if coalesce((f ->> 'required')::boolean, false)
       and (v_answer is null or v_answer = 'null'::jsonb or v_answer = '""'::jsonb or (f ->> 'type' = 'check' and v_answer <> 'true'::jsonb)) then
      return jsonb_build_object('ok', false, 'reason', 'missing', 'field', f ->> 'id');
    end if;
    -- Photos must be files this person uploaded
    if f ->> 'type' = 'photo' and v_answer is not null and v_answer <> 'null'::jsonb
       and split_part(v_answer #>> '{}', '/', 3) <> v_person::text then
      return jsonb_build_object('ok', false, 'reason', 'invalid', 'field', f ->> 'id');
    end if;
  end loop;
  insert into public.form_submissions (account_id, template_id, person_id, location_id, answers, fields_snapshot)
  values (t.account_id, t.id, v_person, p_location_id, p_answers, t.fields) returning id into v_id;
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

-- ---------------------------------------------------------------- surveys

create table public.surveys (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade default app.my_account_id(),
  title text not null check (length(btrim(title)) between 1 and 150),
  description text check (length(description) <= 1000),
  -- [{id, type: rating|choice|text, label, options[]}]
  questions jsonb not null check (jsonb_typeof(questions) = 'array' and jsonb_array_length(questions) between 1 and 50),
  anonymous boolean not null default true,
  location_ids uuid[],
  job_role_ids uuid[],
  closes_at timestamptz,
  status text not null default 'open' check (status in ('open', 'closed')),
  created_by uuid references public.persons on delete set null default app.my_person_id(),
  created_at timestamptz not null default now()
);
-- Answers: no person when the survey is anonymous.
create table public.survey_responses (
  id uuid primary key default gen_random_uuid(),
  survey_id uuid not null references public.surveys on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  person_id uuid references public.persons on delete set null,
  answers jsonb not null,
  submitted_at timestamptz not null default now()
);
-- Who answered (kept apart from the answers, so anonymous answers can't be traced back).
create table app.survey_participation (
  survey_id uuid not null references public.surveys on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  primary key (survey_id, person_id)
);
alter table public.surveys enable row level security;
alter table public.survey_responses enable row level security;
create policy "HR manage surveys" on public.surveys for all to authenticated
  using (account_id = app.my_account_id() and app.is_hr()) with check (account_id = app.my_account_id() and app.is_hr());
-- Responses: read only through survey_results().

create function public.my_surveys() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'title', s.title, 'description', s.description, 'questions', s.questions, 'anonymous', s.anonymous,
      'closes_at', s.closes_at,
      'answered', exists (select 1 from app.survey_participation x where x.survey_id = s.id and x.person_id = app.my_person_id())
    ) order by s.created_at desc), '[]'::jsonb)
  from public.surveys s
  where s.account_id = app.my_account_id() and s.status = 'open' and (s.closes_at is null or s.closes_at > now())
    and app.in_audience(app.my_person_id(), null, s.location_ids, s.job_role_ids)
$$;

create function public.submit_survey(p_survey_id uuid, p_answers jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  s public.surveys;
  v_person uuid := app.my_person_id();
begin
  select * into s from public.surveys where id = p_survey_id and account_id = app.my_account_id();
  if s.id is null or v_person is null or not app.in_audience(v_person, null, s.location_ids, s.job_role_ids) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if s.status <> 'open' or (s.closes_at is not null and s.closes_at <= now()) then return jsonb_build_object('ok', false, 'reason', 'closed'); end if;
  if jsonb_typeof(p_answers) <> 'object' or length(p_answers::text) > 20000 then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  insert into app.survey_participation (survey_id, person_id) values (s.id, v_person) on conflict do nothing;
  if not found then return jsonb_build_object('ok', false, 'reason', 'already_answered'); end if;
  -- Anonymous: no person, and the time rounded to the day
  insert into public.survey_responses (survey_id, account_id, person_id, answers, submitted_at)
  values (s.id, s.account_id, case when s.anonymous then null else v_person end, p_answers,
          case when s.anonymous then date_trunc('day', now()) else now() end);
  return jsonb_build_object('ok', true);
end
$$;

-- Results for managers. Anonymous surveys show written answers only from 3 responses up.
create function public.survey_results(p_survey_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  s public.surveys;
  v_count integer;
begin
  select * into s from public.surveys where id = p_survey_id and account_id = app.my_account_id();
  if s.id is null or not app.is_hr() then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  select count(*) into v_count from public.survey_responses where survey_id = s.id;
  return jsonb_build_object('ok', true, 'responses', v_count,
    'audience', (select count(*) from public.persons p where p.account_id = s.account_id and app.in_audience(p.id, null, s.location_ids, s.job_role_ids)),
    'hidden', s.anonymous and v_count < 3,
    'answers', case when s.anonymous and v_count < 3 then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('answers', r.answers, 'person_id', r.person_id) order by r.submitted_at)
      from public.survey_responses r where r.survey_id = s.id), '[]'::jsonb) end);
end
$$;

-- ---------------------------------------------------------------- training courses

create table public.courses (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade default app.my_account_id(),
  title text not null check (length(btrim(title)) between 1 and 150),
  description text check (length(description) <= 2000),
  -- [{id, title, kind: text|link|file, body, url, path, file_name}]
  lessons jsonb not null default '[]' check (jsonb_typeof(lessons) = 'array'),
  -- [{id, question, choices[], answer}] (answer = index of the right choice; never sent to employees)
  quiz jsonb not null default '[]' check (jsonb_typeof(quiz) = 'array'),
  pass_percent smallint not null default 80 check (pass_percent between 1 and 100),
  active boolean not null default true,
  created_by uuid references public.persons on delete set null default app.my_person_id(),
  created_at timestamptz not null default now()
);
create table public.course_assignments (
  course_id uuid not null references public.courses on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  due_date date,
  assigned_by uuid references public.persons on delete set null,
  assigned_at timestamptz not null default now(),
  primary key (course_id, person_id)
);
create table public.course_progress (
  course_id uuid not null references public.courses on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  completed_lessons text[] not null default '{}',
  attempts integer not null default 0,
  best_score smallint,
  passed_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (course_id, person_id)
);
alter table public.courses enable row level security;
alter table public.course_assignments enable row level security;
alter table public.course_progress enable row level security;
create policy "HR manage courses" on public.courses for all to authenticated
  using (account_id = app.my_account_id() and app.is_hr()) with check (account_id = app.my_account_id() and app.is_hr());
create policy "the learner and managers read assignments" on public.course_assignments for select to authenticated
  using (person_id = app.my_person_id() or (account_id = app.my_account_id() and app.can_manage_person(person_id)));
create policy "the learner and managers read progress" on public.course_progress for select to authenticated
  using (person_id = app.my_person_id() or (account_id = app.my_account_id() and app.can_manage_person(person_id)));

create function public.assign_course(p_course_id uuid, p_person_ids uuid[], p_due_date date default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  c public.courses;
  v_people uuid[];
begin
  select * into c from public.courses where id = p_course_id and account_id = app.my_account_id() and active;
  if c.id is null or not app.is_hr() then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  with added as (
    insert into public.course_assignments (course_id, person_id, account_id, due_date, assigned_by)
    select c.id, p.id, c.account_id, p_due_date, app.my_person_id()
    from public.persons p
    where p.id = any (p_person_ids) and p.account_id = c.account_id and app.can_manage_person(p.id)
    on conflict (course_id, person_id) do update set due_date = excluded.due_date
    returning person_id, (xmax = 0) as is_new
  )
  select coalesce(array_agg(person_id) filter (where is_new), '{}') into v_people from added;
  perform app.notify(v_people,
    'Nouvelle formation', c.title || coalesce(' · à terminer avant le ' || to_char(p_due_date, 'YYYY-MM-DD'), ''),
    'New training', c.title || coalesce(' · due ' || to_char(p_due_date, 'YYYY-MM-DD'), ''),
    jsonb_build_object('type', 'course', 'course_id', c.id));
  return jsonb_build_object('ok', true, 'assigned', cardinality(v_people));
end
$$;

-- Courses assigned to me, without the quiz answers.
create function public.my_courses() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', c.id, 'title', c.title, 'description', c.description, 'pass_percent', c.pass_percent,
      'lessons', c.lessons,
      'quiz', coalesce((select jsonb_agg(q - 'answer') from jsonb_array_elements(c.quiz) q), '[]'::jsonb),
      'due_date', a.due_date,
      'completed_lessons', coalesce(to_jsonb(pr.completed_lessons), '[]'::jsonb),
      'attempts', coalesce(pr.attempts, 0), 'best_score', pr.best_score, 'passed_at', pr.passed_at
    ) order by (pr.passed_at is not null), a.due_date nulls last, c.title), '[]'::jsonb)
  from public.course_assignments a
  join public.courses c on c.id = a.course_id and c.active
  left join public.course_progress pr on pr.course_id = a.course_id and pr.person_id = a.person_id
  where a.person_id = app.my_person_id()
$$;

create function public.complete_lesson(p_course_id uuid, p_lesson_id text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_person uuid := app.my_person_id();
begin
  if not exists (select 1 from public.course_assignments where course_id = p_course_id and person_id = v_person) then
    return jsonb_build_object('ok', false, 'reason', 'not_assigned');
  end if;
  insert into public.course_progress (course_id, person_id, account_id, completed_lessons)
  values (p_course_id, v_person, app.my_account_id(), array[p_lesson_id])
  on conflict (course_id, person_id) do update
    set completed_lessons = case when p_lesson_id = any (public.course_progress.completed_lessons) then public.course_progress.completed_lessons
                                 else public.course_progress.completed_lessons || p_lesson_id end,
        updated_at = now();
  -- A course without a quiz is passed when every lesson is done
  update public.course_progress pr set passed_at = now()
  from public.courses c
  where c.id = p_course_id and pr.course_id = c.id and pr.person_id = v_person and pr.passed_at is null
    and jsonb_array_length(c.quiz) = 0
    and (select count(*) from jsonb_array_elements(c.lessons) l where l ->> 'id' = any (pr.completed_lessons)) = jsonb_array_length(c.lessons);
  return jsonb_build_object('ok', true);
end
$$;

-- Marked on the server: the right answers never reach the phone.
create function public.submit_quiz(p_course_id uuid, p_answers integer[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  c public.courses;
  v_person uuid := app.my_person_id();
  v_total integer;
  v_right integer;
  v_score integer;
  v_passed boolean;
begin
  select * into c from public.courses where id = p_course_id and active;
  if c.id is null or not exists (select 1 from public.course_assignments where course_id = c.id and person_id = v_person) then
    return jsonb_build_object('ok', false, 'reason', 'not_assigned');
  end if;
  v_total := jsonb_array_length(c.quiz);
  if v_total = 0 then return jsonb_build_object('ok', false, 'reason', 'no_quiz'); end if;
  select count(*) into v_right
  from jsonb_array_elements(c.quiz) with ordinality q(item, n)
  where (q.item ->> 'answer')::int = p_answers[q.n];
  v_score := round(100.0 * v_right / v_total);
  v_passed := v_score >= c.pass_percent;
  insert into public.course_progress (course_id, person_id, account_id, attempts, best_score, passed_at)
  values (c.id, v_person, c.account_id, 1, v_score, case when v_passed then now() end)
  on conflict (course_id, person_id) do update
    set attempts = public.course_progress.attempts + 1,
        best_score = greatest(coalesce(public.course_progress.best_score, 0), v_score),
        passed_at = coalesce(public.course_progress.passed_at, case when v_passed then now() end),
        updated_at = now();
  return jsonb_build_object('ok', true, 'score', v_score, 'passed', v_passed, 'pass_percent', c.pass_percent,
    'right', v_right, 'total', v_total);
end
$$;

-- ---------------------------------------------------------------- file storage

do $$
begin
  insert into storage.buckets (id, name, public, file_size_limit)
  values ('workforce', 'workforce', false, 26214400)
  on conflict (id) do nothing;
end
$$;

create function app.can_read_file(p_name text) returns boolean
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
    else false
  end
$$;

create function app.can_write_file(p_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select split_part(p_name, '/', 1) = app.my_account_id()::text and case split_part(p_name, '/', 2)
    when 'documents' then app.is_hr()
    when 'courses' then app.is_hr()
    when 'forms' then split_part(p_name, '/', 3) = app.my_person_id()::text
    else false
  end
$$;

create policy "workforce files: read" on storage.objects for select to authenticated
  using (bucket_id = 'workforce' and app.can_read_file(name));
create policy "workforce files: upload" on storage.objects for insert to authenticated
  with check (bucket_id = 'workforce' and app.can_write_file(name));
create policy "workforce files: delete" on storage.objects for delete to authenticated
  using (bucket_id = 'workforce' and app.is_hr() and split_part(name, '/', 1) = app.my_account_id()::text);

-- ---------------------------------------------------------------- grants

do $$
declare f text;
begin
  foreach f in array array[
    'public.publish_document(uuid, text, text, text, uuid[], uuid[], uuid[], text, text, text, bigint, text)',
    'public.open_document(uuid, text)', 'public.my_documents()', 'public.document_report(uuid)',
    'public.submit_form(uuid, uuid, jsonb)',
    'public.my_surveys()', 'public.submit_survey(uuid, jsonb)', 'public.survey_results(uuid)',
    'public.assign_course(uuid, uuid[], date)', 'public.my_courses()', 'public.complete_lesson(uuid, text)',
    'public.submit_quiz(uuid, integer[])'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end
$$;
grant execute on function app.can_read_file(text), app.can_write_file(text), app.is_hr(), app.can_see_document(uuid),
  app.in_audience(uuid, uuid[], uuid[], uuid[]) to authenticated;
