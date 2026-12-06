-- Phase 4, part 2: evaluations, quizzes, badges and recognition, and the scheduled jobs.

-- ================================================================ evaluations

create table public.evaluation_templates (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade default app.my_account_id(),
  title text not null check (length(btrim(title)) between 1 and 120),
  kind text not null default 'other' check (kind in ('probation', 'annual', 'other')),
  -- [{id, label}]
  criteria jsonb not null default '[]' check (jsonb_typeof(criteria) = 'array'),
  allow_self boolean not null default false,
  active boolean not null default true,
  created_by uuid references public.persons on delete set null default app.my_person_id(),
  created_at timestamptz not null default now()
);
alter table public.evaluation_templates enable row level security;
create policy "HR reads templates" on public.evaluation_templates for select to authenticated
  using (account_id = app.my_account_id() and app.hr_anywhere());
create policy "HR edits templates" on public.evaluation_templates for all to authenticated
  using (account_id = app.my_account_id() and app.hr_anywhere()) with check (account_id = app.my_account_id() and app.hr_anywhere());

create table public.evaluations (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  template_id uuid references public.evaluation_templates on delete set null,
  location_id uuid references public.locations on delete set null,
  title text not null check (length(btrim(title)) between 1 and 120),
  kind text not null default 'other' check (kind in ('probation', 'annual', 'other')),
  -- copy of the template's criteria when the evaluation was started
  criteria jsonb not null check (jsonb_typeof(criteria) = 'array'),
  period_start date,
  period_end date,
  status text not null default 'draft' check (status in ('draft', 'self_review', 'shared', 'acknowledged')),
  -- {criterion_id: {rating: 1..5 | null (not applicable), comment}}
  scores jsonb not null default '{}' check (jsonb_typeof(scores) = 'object'),
  self_scores jsonb check (self_scores is null or jsonb_typeof(self_scores) = 'object'),
  self_comment text check (length(self_comment) <= 3000),
  self_submitted_at timestamptz,
  overall_comment text check (length(overall_comment) <= 5000),
  strengths text check (length(strengths) <= 3000),
  -- [{id, text}] goals for the next period
  goals jsonb not null default '[]' check (jsonb_typeof(goals) = 'array'),
  -- [{id, text, result: met | partly | not_met | null, note}] the previous evaluation's goals, reviewed
  previous_goals jsonb not null default '[]' check (jsonb_typeof(previous_goals) = 'array'),
  average numeric(3, 2),
  evaluator_id uuid references public.persons on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  shared_at timestamptz,
  acknowledged_at timestamptz,
  employee_comment text check (length(employee_comment) <= 3000)
);
create index on public.evaluations (person_id, created_at desc);
create table public.evaluation_addenda (
  id uuid primary key default gen_random_uuid(),
  evaluation_id uuid not null references public.evaluations on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  author_id uuid references public.persons on delete set null,
  body text not null check (length(btrim(body)) between 1 and 3000),
  created_at timestamptz not null default now()
);
alter table public.evaluations enable row level security;
alter table public.evaluation_addenda enable row level security;
-- The employee reads an evaluation once it is shared (the self-review step goes through my_evaluations()).
create policy "HR and the employee read evaluations" on public.evaluations for select to authenticated
  using (app.can_hr(person_id) or (person_id = app.my_person_id() and status in ('shared', 'acknowledged')));
create policy "HR and the employee read addenda" on public.evaluation_addenda for select to authenticated
  using (exists (select 1 from public.evaluations e where e.id = evaluation_id
                 and (app.can_hr(e.person_id) or (e.person_id = app.my_person_id() and e.status in ('shared', 'acknowledged')))));

-- Once shared, an evaluation can't be changed: corrections go in an addendum. Only the employee's acknowledgment is added.
create function app.lock_evaluation() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    if old.status in ('shared', 'acknowledged') then raise exception 'evaluation_locked' using errcode = 'P0001'; end if;
    return old;
  end if;
  if old.status in ('shared', 'acknowledged') and (
       new.scores, new.criteria, new.overall_comment, new.strengths, new.goals, new.previous_goals, new.average,
       new.person_id, new.title, new.self_scores, new.self_comment, new.shared_at
     ) is distinct from (
       old.scores, old.criteria, old.overall_comment, old.strengths, old.goals, old.previous_goals, old.average,
       old.person_id, old.title, old.self_scores, old.self_comment, old.shared_at
     ) then
    raise exception 'evaluation_locked' using errcode = 'P0001';
  end if;
  if old.status = 'acknowledged' and (new.status, new.acknowledged_at, new.employee_comment) is distinct from (old.status, old.acknowledged_at, old.employee_comment) then
    raise exception 'evaluation_locked' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger evaluations_lock before update or delete on public.evaluations
  for each row execute function app.lock_evaluation();

-- Ratings: 1 to 5, or null for "not applicable". Returns null when a rating is out of range.
create function app.clean_scores(p_criteria jsonb, p_scores jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select coalesce(jsonb_object_agg(c ->> 'id', jsonb_build_object(
      'rating', case when jsonb_typeof(p_scores -> (c ->> 'id') -> 'rating') = 'number' then round((p_scores -> (c ->> 'id') ->> 'rating')::numeric)::int end,
      'comment', nullif(btrim(coalesce(p_scores -> (c ->> 'id') ->> 'comment', '')), ''))), '{}'::jsonb)
  from jsonb_array_elements(p_criteria) c
  where p_scores ? (c ->> 'id')
$$;

create function app.scores_valid(p_scores jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select not exists (
    select 1 from jsonb_each(p_scores) s
    where (s.value ->> 'rating') is not null and (s.value ->> 'rating')::int not between 1 and 5
       or length(coalesce(s.value ->> 'comment', '')) > 2000)
$$;

create function app.scores_average(p_scores jsonb) returns numeric
language sql immutable set search_path = '' as $$
  select round(avg((s.value ->> 'rating')::numeric), 2) from jsonb_each(p_scores) s where (s.value ->> 'rating') is not null
$$;

-- Start or update an evaluation (draft or self-review). The previous evaluation's goals are copied in to be reviewed.
create function public.save_evaluation(
  p_id uuid, p_person_id uuid, p_template_id uuid, p_location_id uuid, p_period_start date, p_period_end date,
  p_scores jsonb, p_overall text, p_strengths text, p_goals jsonb, p_previous_goals jsonb default null
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  e public.evaluations;
  t public.evaluation_templates;
  v_scores jsonb;
  v_prev jsonb;
  v_goals jsonb;
begin
  if p_id is not null then
    select * into e from public.evaluations where id = p_id;
    if e.id is null or not app.can_hr(e.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
    if e.status not in ('draft', 'self_review') then return jsonb_build_object('ok', false, 'reason', 'evaluation_locked'); end if;
  else
    if not app.can_hr(p_person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
    select * into t from public.evaluation_templates where id = p_template_id and account_id = app.my_account_id() and active;
    if t.id is null then return jsonb_build_object('ok', false, 'reason', 'template'); end if;
    if jsonb_array_length(t.criteria) = 0 then return jsonb_build_object('ok', false, 'reason', 'no_criteria'); end if;
    -- Goals of the last shared evaluation, to review in this one
    select coalesce(jsonb_agg(g || jsonb_build_object('result', null, 'note', null)), '[]'::jsonb) into v_prev
    from (select goals from public.evaluations where person_id = p_person_id and status in ('shared', 'acknowledged')
          order by shared_at desc limit 1) last, jsonb_array_elements(last.goals) g;
    insert into public.evaluations (account_id, person_id, template_id, location_id, title, kind, criteria, period_start, period_end,
      previous_goals, evaluator_id)
    values (app.my_account_id(), p_person_id, t.id, p_location_id, t.title, t.kind, t.criteria, p_period_start, p_period_end,
      coalesce(v_prev, '[]'::jsonb), app.my_person_id())
    returning * into e;
  end if;
  v_scores := app.clean_scores(e.criteria, coalesce(p_scores, '{}'::jsonb));
  if not app.scores_valid(v_scores) then return jsonb_build_object('ok', false, 'reason', 'rating'); end if;
  select coalesce(jsonb_agg(jsonb_build_object('id', coalesce(g ->> 'id', gen_random_uuid()::text), 'text', btrim(g ->> 'text'))), '[]'::jsonb)
    into v_goals from jsonb_array_elements(coalesce(p_goals, '[]'::jsonb)) g where length(btrim(coalesce(g ->> 'text', ''))) between 1 and 500;
  update public.evaluations set
    scores = v_scores, average = app.scores_average(v_scores),
    overall_comment = nullif(btrim(coalesce(p_overall, '')), ''), strengths = nullif(btrim(coalesce(p_strengths, '')), ''),
    goals = v_goals,
    previous_goals = case when p_previous_goals is null then previous_goals else (
      select coalesce(jsonb_agg(pg || jsonb_build_object(
          'result', case when n ->> 'result' in ('met', 'partly', 'not_met') then n ->> 'result' end,
          'note', nullif(btrim(coalesce(n ->> 'note', '')), ''))), '[]'::jsonb)
      from jsonb_array_elements(previous_goals) pg
      left join lateral (select x from jsonb_array_elements(p_previous_goals) x where x ->> 'id' = pg ->> 'id' limit 1) m(n) on true) end,
    location_id = coalesce(p_location_id, location_id), period_start = p_period_start, period_end = p_period_end,
    updated_at = now()
  where id = e.id;
  return jsonb_build_object('ok', true, 'id', e.id);
end
$$;

-- Ask the employee to rate themselves on the same criteria (they don't see the manager's draft).
create function public.request_self_evaluation(p_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  e public.evaluations;
begin
  select * into e from public.evaluations where id = p_id;
  if e.id is null or not app.can_hr(e.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if e.status <> 'draft' then return jsonb_build_object('ok', false, 'reason', 'not_draft'); end if;
  update public.evaluations set status = 'self_review', updated_at = now() where id = p_id;
  perform app.notify(array[e.person_id],
    'Auto-évaluation à remplir', e.title, 'Self-evaluation to fill in', e.title,
    jsonb_build_object('type', 'evaluation', 'evaluation_id', e.id));
  return jsonb_build_object('ok', true);
end
$$;

create function public.submit_self_evaluation(p_id uuid, p_scores jsonb, p_comment text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  e public.evaluations;
  v_scores jsonb;
begin
  select * into e from public.evaluations where id = p_id;
  if e.id is null or e.person_id is distinct from app.my_person_id() then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if e.status <> 'self_review' then return jsonb_build_object('ok', false, 'reason', 'not_open'); end if;
  v_scores := app.clean_scores(e.criteria, coalesce(p_scores, '{}'::jsonb));
  if not app.scores_valid(v_scores) then return jsonb_build_object('ok', false, 'reason', 'rating'); end if;
  update public.evaluations set self_scores = v_scores, self_comment = nullif(btrim(coalesce(p_comment, '')), ''),
    self_submitted_at = now(), updated_at = now()
  where id = p_id;
  perform app.notify(array_remove(array[e.evaluator_id], null) || case when e.evaluator_id is null then app.hr_contacts(e.person_id) else '{}'::uuid[] end,
    'Auto-évaluation reçue', app.person_name(e.person_id) || ' · ' || e.title,
    'Self-evaluation received', app.person_name(e.person_id) || ' · ' || e.title,
    jsonb_build_object('type', 'evaluation_self', 'evaluation_id', e.id, 'person_id', e.person_id));
  return jsonb_build_object('ok', true);
end
$$;

-- Share with the employee: locked from now on.
create function public.share_evaluation(p_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  e public.evaluations;
begin
  select * into e from public.evaluations where id = p_id;
  if e.id is null or not app.can_hr(e.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if e.status not in ('draft', 'self_review') then return jsonb_build_object('ok', false, 'reason', 'evaluation_locked'); end if;
  if not exists (select 1 from jsonb_each(e.scores) s where (s.value ->> 'rating') is not null) then
    return jsonb_build_object('ok', false, 'reason', 'no_ratings');
  end if;
  update public.evaluations set status = 'shared', shared_at = now(), updated_at = now() where id = p_id;
  perform app.notify(array[e.person_id],
    'Évaluation à lire', e.title, 'Evaluation to read', e.title,
    jsonb_build_object('type', 'evaluation', 'evaluation_id', e.id));
  return jsonb_build_object('ok', true);
end
$$;

-- The employee confirms they read it, with an optional comment (agreeing isn't required).
create function public.acknowledge_evaluation(p_id uuid, p_comment text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  e public.evaluations;
begin
  select * into e from public.evaluations where id = p_id;
  if e.id is null or e.person_id is distinct from app.my_person_id() then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if e.status <> 'shared' then return jsonb_build_object('ok', false, 'reason', 'not_shared'); end if;
  update public.evaluations set status = 'acknowledged', acknowledged_at = now(),
    employee_comment = nullif(btrim(coalesce(p_comment, '')), ''), updated_at = now()
  where id = p_id;
  perform app.notify(array_remove(array[e.evaluator_id], null) || case when e.evaluator_id is null then app.hr_contacts(e.person_id) else '{}'::uuid[] end,
    'Évaluation lue', app.person_name(e.person_id) || ' · ' || e.title || case when nullif(btrim(coalesce(p_comment, '')), '') is not null then ' · avec un commentaire' else '' end,
    'Evaluation read', app.person_name(e.person_id) || ' · ' || e.title || case when nullif(btrim(coalesce(p_comment, '')), '') is not null then ' · with a comment' else '' end,
    jsonb_build_object('type', 'evaluation_ack', 'evaluation_id', e.id, 'person_id', e.person_id));
  return jsonb_build_object('ok', true);
end
$$;

create function public.add_evaluation_addendum(p_id uuid, p_body text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  e public.evaluations;
begin
  select * into e from public.evaluations where id = p_id;
  if e.id is null or not app.can_hr(e.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if e.status not in ('shared', 'acknowledged') then return jsonb_build_object('ok', false, 'reason', 'not_shared'); end if;
  if length(btrim(coalesce(p_body, ''))) = 0 then return jsonb_build_object('ok', false, 'reason', 'empty'); end if;
  insert into public.evaluation_addenda (evaluation_id, account_id, author_id, body) values (e.id, e.account_id, app.my_person_id(), btrim(p_body));
  perform app.notify(array[e.person_id], 'Ajout à votre évaluation', e.title, 'Addendum to your evaluation', e.title,
    jsonb_build_object('type', 'evaluation', 'evaluation_id', e.id));
  return jsonb_build_object('ok', true);
end
$$;

create function public.delete_evaluation(p_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  e public.evaluations;
begin
  select * into e from public.evaluations where id = p_id;
  if e.id is null or not app.can_hr(e.person_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if e.status not in ('draft', 'self_review') then return jsonb_build_object('ok', false, 'reason', 'evaluation_locked'); end if;
  delete from public.evaluations where id = p_id;
  return jsonb_build_object('ok', true);
end
$$;

-- The employee's evaluations: shared ones in full; in self-review, only the criteria and their own answers.
create function public.my_evaluations() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'title', e.title, 'kind', e.kind, 'status', e.status, 'criteria', e.criteria,
      'period_start', e.period_start, 'period_end', e.period_end,
      'scores', case when e.status in ('shared', 'acknowledged') then e.scores end,
      'average', case when e.status in ('shared', 'acknowledged') then e.average end,
      'overall_comment', case when e.status in ('shared', 'acknowledged') then e.overall_comment end,
      'strengths', case when e.status in ('shared', 'acknowledged') then e.strengths end,
      'goals', case when e.status in ('shared', 'acknowledged') then e.goals end,
      'previous_goals', case when e.status in ('shared', 'acknowledged') then e.previous_goals end,
      'self_scores', e.self_scores, 'self_comment', e.self_comment, 'self_submitted_at', e.self_submitted_at,
      'evaluator', app.person_name(e.evaluator_id), 'shared_at', e.shared_at, 'acknowledged_at', e.acknowledged_at,
      'employee_comment', e.employee_comment,
      'addenda', (select coalesce(jsonb_agg(jsonb_build_object('body', a.body, 'author', app.person_name(a.author_id), 'created_at', a.created_at) order by a.created_at), '[]'::jsonb)
                  from public.evaluation_addenda a where a.evaluation_id = e.id and e.status in ('shared', 'acknowledged')))
    order by (e.status in ('self_review', 'shared')) desc, coalesce(e.shared_at, e.created_at) desc), '[]'::jsonb)
  from public.evaluations e
  where e.person_id = app.my_person_id() and e.status <> 'draft'
$$;

-- Evaluations coming due: end of probation (3 months after hire) and each work anniversary,
-- when no evaluation of that kind was started for it yet.
create function app.evaluations_due_for(p_person_id uuid) returns table (kind text, due_on date)
language sql stable security definer set search_path = '' as $$
  with emp as (
    select min(e.start_date) as start_date from public.employments e
    where e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date)
  ), due as (
    select 'probation'::text as kind, (start_date + interval '3 months')::date as due_on from emp where start_date is not null
    union all
    select 'annual', (start_date + make_interval(years => y))::date
    from emp, generate_series(1, 40) y
    where start_date is not null and (start_date + make_interval(years => y))::date between current_date - 60 and current_date + 30
  )
  select d.kind, d.due_on from due d
  where d.due_on between current_date - 60 and current_date + 30
    and not exists (
      select 1 from public.evaluations x
      where x.person_id = p_person_id and x.kind = d.kind and x.created_at >= d.due_on - interval '60 days')
$$;

create function public.evaluations_due() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('person_id', p.id, 'name', app.person_name(p.id), 'kind', d.kind, 'due_on', d.due_on)
    order by d.due_on), '[]'::jsonb)
  from public.persons p, app.evaluations_due_for(p.id) d
  where p.account_id = app.my_account_id() and app.can_hr(p.id)
$$;

-- Average rating per criterion and clinic, for one template (shared evaluations only).
create function public.evaluation_report(p_template_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('location_id', r.location_id, 'criterion_id', r.criterion_id,
      'average', r.average, 'count', r.n) order by r.location_id, r.criterion_id), '[]'::jsonb)
  from (
    select e.location_id, s.key as criterion_id, round(avg((s.value ->> 'rating')::numeric), 2) as average, count(*) as n
    from public.evaluations e, jsonb_each(e.scores) s
    where e.template_id = p_template_id and e.status in ('shared', 'acknowledged') and app.can_hr(e.person_id)
      and (s.value ->> 'rating') is not null
    group by e.location_id, s.key
  ) r
$$;

-- ================================================================ quizzes

-- A quiz is a course with only questions (kind 'quiz'). Courses and quizzes share the question engine.
alter table public.courses
  add column kind text not null default 'course' check (kind in ('course', 'quiz')),
  add column review_status text not null default 'published' check (review_status in ('pending', 'published', 'rejected')),
  add column review_note text check (length(review_note) <= 500),
  -- open to everyone in this audience, without being assigned
  add column open_to_audience boolean not null default false,
  add column location_ids uuid[],
  add column job_role_ids uuid[],
  -- draw this many questions at random from the pool at each attempt
  add column draw_count smallint check (draw_count between 1 and 200),
  add column max_attempts smallint check (max_attempts between 1 and 20),
  add column retry_wait_hours smallint not null default 0 check (retry_wait_hours between 0 and 720),
  -- to redo every N months
  add column repeat_months smallint check (repeat_months between 1 and 60);
-- Questions: [{id, type: single | multi | truefalse, question, choices[], answer (single, truefalse), answers[] (multi),
--   explanation, image_path}]

create table public.quiz_attempts (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.courses on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  question_ids text[] not null,
  -- {question_id: {a: [choice indexes], c: correct}}
  answers jsonb not null default '{}',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  score smallint,
  passed boolean
);
create index on public.quiz_attempts (course_id, person_id, started_at desc);
alter table public.quiz_attempts enable row level security;
create policy "the learner and their managers read attempts" on public.quiz_attempts for select to authenticated
  using (person_id = app.my_person_id() or app.can_manage_person(person_id) or app.can_for_person(person_id, 'employees'));

-- Assigned to me, or open to an audience I'm in. Published only.
create function app.can_take_course(p_course_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.courses c
    where c.id = p_course_id and c.account_id = app.my_account_id() and c.active and c.review_status = 'published'
      and (exists (select 1 from public.course_assignments a where a.course_id = c.id and a.person_id = app.my_person_id())
           or (c.open_to_audience and app.in_audience(app.my_person_id(), null, c.location_ids, c.job_role_ids)))
  )
$$;

-- A quiz is due again N months after the last pass.
create function app.course_due_again(c public.courses, pr public.course_progress) returns boolean
language sql stable set search_path = '' as $$
  select c.repeat_months is not null and pr.passed_at is not null and pr.passed_at + make_interval(months => c.repeat_months) <= now()
$$;

-- Courses and quizzes for me: assigned, or open to my clinic/position. Never the answers.
create or replace function public.my_courses() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', c.id, 'kind', c.kind, 'title', c.title, 'description', c.description, 'pass_percent', c.pass_percent,
      'lessons', c.lessons,
      'quiz', coalesce((select jsonb_agg(q - 'answer' - 'answers' - 'explanation') from jsonb_array_elements(c.quiz) q), '[]'::jsonb),
      'question_count', least(jsonb_array_length(c.quiz), coalesce(c.draw_count, jsonb_array_length(c.quiz))),
      'assigned', a.person_id is not null, 'due_date', a.due_date,
      'max_attempts', c.max_attempts, 'retry_wait_hours', c.retry_wait_hours, 'repeat_months', c.repeat_months,
      'completed_lessons', coalesce(to_jsonb(pr.completed_lessons), '[]'::jsonb),
      'attempts', coalesce(pr.attempts, 0), 'best_score', pr.best_score,
      'passed_at', case when app.course_due_again(c, pr) then null else pr.passed_at end,
      'last_passed_at', pr.passed_at, 'due_again', coalesce(app.course_due_again(c, pr), false),
      'author', case when c.kind = 'quiz' and c.created_by <> app.my_person_id()
                     and not exists (select 1 from public.role_assignments ra where ra.person_id = c.created_by) then app.person_name(c.created_by) end,
      'in_progress', exists (select 1 from public.quiz_attempts t where t.course_id = c.id and t.person_id = app.my_person_id() and t.finished_at is null)
    ) order by (pr.passed_at is not null and not coalesce(app.course_due_again(c, pr), false)), a.due_date nulls last, c.title), '[]'::jsonb)
  from public.courses c
  left join public.course_assignments a on a.course_id = c.id and a.person_id = app.my_person_id()
  left join public.course_progress pr on pr.course_id = c.id and pr.person_id = app.my_person_id()
  where c.account_id = app.my_account_id() and c.active and c.review_status = 'published'
    and (a.person_id is not null or (c.open_to_audience and app.in_audience(app.my_person_id(), null, c.location_ids, c.job_role_ids)))
$$;

-- Start (or resume) an attempt: questions drawn at random, without the answers.
create function public.start_quiz(p_course_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  c public.courses;
  pr public.course_progress;
  t public.quiz_attempts;
  v_me uuid := app.my_person_id();
  v_cycle timestamptz;
  v_used integer;
  v_last public.quiz_attempts;
begin
  if not app.can_take_course(p_course_id) then return jsonb_build_object('ok', false, 'reason', 'not_assigned'); end if;
  select * into c from public.courses where id = p_course_id;
  if jsonb_array_length(c.quiz) = 0 then return jsonb_build_object('ok', false, 'reason', 'no_quiz'); end if;
  select * into t from public.quiz_attempts where course_id = c.id and person_id = v_me and finished_at is null order by started_at desc limit 1;
  if t.id is null then
    select * into pr from public.course_progress where course_id = c.id and person_id = v_me;
    -- Attempts count from the start of the current cycle (a recurring quiz starts a new cycle when due again)
    v_cycle := case when app.course_due_again(c, pr) then pr.passed_at end;
    if c.max_attempts is not null and (pr.passed_at is null or app.course_due_again(c, pr)) then
      select count(*) into v_used from public.quiz_attempts
      where course_id = c.id and person_id = v_me and finished_at is not null and finished_at > coalesce(v_cycle, '-infinity');
      if v_used >= c.max_attempts then return jsonb_build_object('ok', false, 'reason', 'no_attempts_left'); end if;
    end if;
    select * into v_last from public.quiz_attempts where course_id = c.id and person_id = v_me and finished_at is not null order by finished_at desc limit 1;
    if v_last.id is not null and not v_last.passed and c.retry_wait_hours > 0
       and v_last.finished_at + make_interval(hours => c.retry_wait_hours) > now() then
      return jsonb_build_object('ok', false, 'reason', 'wait', 'retry_at', v_last.finished_at + make_interval(hours => c.retry_wait_hours));
    end if;
    insert into public.quiz_attempts (course_id, person_id, account_id, question_ids)
    values (c.id, v_me, c.account_id, (
      select array_agg(id) from (
        select q ->> 'id' as id from jsonb_array_elements(c.quiz) q order by random()
        limit coalesce(c.draw_count, jsonb_array_length(c.quiz))) x))
    returning * into t;
  end if;
  return jsonb_build_object('ok', true, 'attempt_id', t.id, 'pass_percent', c.pass_percent,
    'answered', t.answers,
    'questions', (select jsonb_agg(q - 'answer' - 'answers' - 'explanation' order by n)
                  from unnest(t.question_ids) with ordinality u(id, n)
                  join jsonb_array_elements(c.quiz) q on q ->> 'id' = u.id));
end
$$;

-- One answer, marked right away: returns whether it's right, the right answer and why.
create function public.answer_quiz(p_attempt_id uuid, p_question_id text, p_answer integer[]) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  t public.quiz_attempts;
  q jsonb;
  v_right integer[];
  v_correct boolean;
begin
  select * into t from public.quiz_attempts where id = p_attempt_id and person_id = app.my_person_id() for update;
  if t.id is null then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if t.finished_at is not null then return jsonb_build_object('ok', false, 'reason', 'finished'); end if;
  if not (p_question_id = any (t.question_ids)) then return jsonb_build_object('ok', false, 'reason', 'not_in_attempt'); end if;
  if t.answers ? p_question_id then return jsonb_build_object('ok', false, 'reason', 'already_answered'); end if;
  select x into q from public.courses c, jsonb_array_elements(c.quiz) x where c.id = t.course_id and x ->> 'id' = p_question_id;
  if q is null then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if coalesce(q ->> 'type', 'single') = 'multi' then
    select coalesce(array_agg(v::int order by v::int), '{}') into v_right from jsonb_array_elements_text(q -> 'answers') v;
    v_correct := v_right = (select coalesce(array_agg(distinct a order by a), '{}') from unnest(coalesce(p_answer, '{}')) a);
  else
    v_right := array[(q ->> 'answer')::int];
    v_correct := coalesce(cardinality(p_answer), 0) = 1 and p_answer[1] = v_right[1];
  end if;
  update public.quiz_attempts set answers = answers || jsonb_build_object(p_question_id, jsonb_build_object('a', to_jsonb(coalesce(p_answer, '{}')), 'c', v_correct))
  where id = t.id;
  return jsonb_build_object('ok', true, 'correct', v_correct, 'right', to_jsonb(v_right), 'explanation', q ->> 'explanation');
end
$$;

-- Finish: score, pass mark, progress (latest pass date), badges.
create function public.finish_quiz(p_attempt_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  t public.quiz_attempts;
  c public.courses;
  v_total integer;
  v_right integer;
  v_score integer;
  v_passed boolean;
begin
  select * into t from public.quiz_attempts where id = p_attempt_id and person_id = app.my_person_id() for update;
  if t.id is null then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if t.finished_at is not null then return jsonb_build_object('ok', false, 'reason', 'finished'); end if;
  select * into c from public.courses where id = t.course_id;
  v_total := cardinality(t.question_ids);
  select count(*) into v_right from jsonb_each(t.answers) a where (a.value ->> 'c')::boolean;
  v_score := round(100.0 * v_right / greatest(v_total, 1));
  v_passed := v_score >= c.pass_percent;
  update public.quiz_attempts set finished_at = now(), score = v_score, passed = v_passed where id = t.id;
  insert into public.course_progress (course_id, person_id, account_id, attempts, best_score, passed_at)
  values (c.id, t.person_id, c.account_id, 1, v_score, case when v_passed then now() end)
  on conflict (course_id, person_id) do update
    set attempts = public.course_progress.attempts + 1,
        best_score = greatest(coalesce(public.course_progress.best_score, 0), v_score),
        passed_at = case when v_passed then now() else public.course_progress.passed_at end,
        updated_at = now();
  perform app.award_badges(t.person_id);
  return jsonb_build_object('ok', true, 'score', v_score, 'passed', v_passed, 'pass_percent', c.pass_percent, 'right', v_right, 'total', v_total);
end
$$;

-- Employees write quizzes too: they go to a manager for approval before anyone else sees them.
create function public.save_my_quiz(p_id uuid, p_title text, p_description text, p_questions jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_id uuid;
  v_locs uuid[];
  v_qs jsonb;
  c public.courses;
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  if length(btrim(coalesce(p_title, ''))) not between 1 and 150 then return jsonb_build_object('ok', false, 'reason', 'title'); end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', coalesce(q ->> 'id', gen_random_uuid()::text),
      'type', case when q ->> 'type' in ('multi', 'truefalse') then q ->> 'type' else 'single' end,
      'question', btrim(q ->> 'question'), 'choices', q -> 'choices',
      'answer', case when q ->> 'type' = 'multi' then null else (q ->> 'answer')::int end,
      'answers', case when q ->> 'type' = 'multi' then q -> 'answers' end,
      'explanation', nullif(btrim(coalesce(q ->> 'explanation', '')), ''))), '[]'::jsonb)
  into v_qs
  from jsonb_array_elements(coalesce(p_questions, '[]'::jsonb)) q
  where length(btrim(coalesce(q ->> 'question', ''))) between 1 and 300
    and jsonb_typeof(q -> 'choices') = 'array' and jsonb_array_length(q -> 'choices') between 2 and 8;
  if jsonb_array_length(v_qs) = 0 then return jsonb_build_object('ok', false, 'reason', 'no_questions'); end if;
  if exists (select 1 from jsonb_array_elements(v_qs) q
             where (q ->> 'type' <> 'multi' and ((q ->> 'answer') is null or (q ->> 'answer')::int not between 0 and jsonb_array_length(q -> 'choices') - 1))
                or (q ->> 'type' = 'multi' and (jsonb_typeof(q -> 'answers') <> 'array' or jsonb_array_length(q -> 'answers') = 0))) then
    return jsonb_build_object('ok', false, 'reason', 'answer');
  end if;
  select coalesce(array_agg(distinct el.location_id), '{}') into v_locs
  from public.employments e join public.employment_locations el on el.employment_id = e.id
  where e.person_id = v_me and (e.end_date is null or e.end_date >= current_date);
  if p_id is not null then
    select * into c from public.courses where id = p_id and created_by = v_me and kind = 'quiz';
    if c.id is null then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
    if c.review_status = 'published' then return jsonb_build_object('ok', false, 'reason', 'published'); end if;
    update public.courses set title = btrim(p_title), description = nullif(btrim(coalesce(p_description, '')), ''), quiz = v_qs,
      review_status = 'pending', review_note = null
    where id = c.id;
    v_id := c.id;
  else
    insert into public.courses (account_id, kind, title, description, quiz, review_status, open_to_audience, location_ids, created_by)
    values (app.my_account_id(), 'quiz', btrim(p_title), nullif(btrim(coalesce(p_description, '')), ''), v_qs, 'pending', true,
      nullif(v_locs, '{}'), v_me)
    returning id into v_id;
  end if;
  perform app.notify(app.hr_contacts(v_me),
    'Quiz à approuver', app.person_name(v_me) || ' · ' || btrim(p_title),
    'Quiz to approve', app.person_name(v_me) || ' · ' || btrim(p_title),
    jsonb_build_object('type', 'quiz_review', 'course_id', v_id));
  return jsonb_build_object('ok', true, 'id', v_id);
end
$$;

create function public.my_authored_quizzes() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'title', c.title, 'description', c.description, 'quiz', c.quiz,
      'review_status', c.review_status, 'review_note', c.review_note, 'created_at', c.created_at) order by c.created_at desc), '[]'::jsonb)
  from public.courses c
  where c.created_by = app.my_person_id() and c.kind = 'quiz'
$$;

-- Quizzes waiting for approval that I can review: written by people in my HR scope.
create function public.quizzes_to_review() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'title', c.title, 'description', c.description, 'quiz', c.quiz,
      'author_id', c.created_by, 'author', app.person_name(c.created_by), 'location_ids', c.location_ids, 'created_at', c.created_at)
    order by c.created_at), '[]'::jsonb)
  from public.courses c
  where c.account_id = app.my_account_id() and c.kind = 'quiz' and c.review_status = 'pending'
    and (app.is_owner() or app.can_hr(c.created_by))
$$;

create function public.review_quiz(p_id uuid, p_approve boolean, p_note text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  c public.courses;
begin
  select * into c from public.courses where id = p_id and account_id = app.my_account_id() and kind = 'quiz';
  if c.id is null or not (app.is_owner() or app.can_hr(c.created_by)) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if c.review_status <> 'pending' then return jsonb_build_object('ok', false, 'reason', 'not_pending'); end if;
  update public.courses set review_status = case when p_approve then 'published' else 'rejected' end,
    review_note = nullif(btrim(coalesce(p_note, '')), '')
  where id = p_id;
  perform app.notify(array[c.created_by],
    case when p_approve then 'Quiz publié' else 'Quiz à revoir' end, c.title || coalesce(' · ' || nullif(btrim(p_note), ''), ''),
    case when p_approve then 'Quiz published' else 'Quiz needs changes' end, c.title || coalesce(' · ' || nullif(btrim(p_note), ''), ''),
    jsonb_build_object('type', 'quiz', 'course_id', c.id));
  if p_approve then perform app.award_badges(c.created_by); end if;
  return jsonb_build_object('ok', true);
end
$$;

-- Results for managers: each person's best score, and the questions most people get wrong.
create function public.quiz_results(p_course_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  c public.courses;
begin
  select * into c from public.courses where id = p_course_id and account_id = app.my_account_id();
  if c.id is null or not app.is_hr() then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  return jsonb_build_object('ok', true,
    'people', (select coalesce(jsonb_agg(jsonb_build_object('person_id', x.person_id, 'name', app.person_name(x.person_id),
        'attempts', x.attempts, 'best_score', x.best, 'passed_at', pr.passed_at, 'last_at', x.last_at) order by app.person_name(x.person_id)), '[]'::jsonb)
      from (select t.person_id, count(*) as attempts, max(t.score) as best, max(t.finished_at) as last_at
            from public.quiz_attempts t where t.course_id = c.id and t.finished_at is not null
              and (app.can_manage_person(t.person_id) or app.can_for_person(t.person_id, 'employees'))
            group by t.person_id) x
      left join public.course_progress pr on pr.course_id = c.id and pr.person_id = x.person_id),
    'questions', (select coalesce(jsonb_agg(jsonb_build_object('id', q ->> 'id', 'question', q ->> 'question',
        'answered', coalesce(s.answered, 0), 'wrong', coalesce(s.wrong, 0)) order by coalesce(s.wrong, 0)::numeric / greatest(coalesce(s.answered, 0), 1) desc), '[]'::jsonb)
      from jsonb_array_elements(c.quiz) q
      left join (select a.key as id, count(*) as answered, count(*) filter (where not (a.value ->> 'c')::boolean) as wrong
                 from public.quiz_attempts t, jsonb_each(t.answers) a
                 where t.course_id = c.id and (app.can_manage_person(t.person_id) or app.can_for_person(t.person_id, 'employees'))
                 group by a.key) s on s.id = q ->> 'id'));
end
$$;

-- Quiz pictures: readable by whoever can take the quiz.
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
    when 'courses' then app.is_hr() or (split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.can_take_course(split_part(p_name, '/', 3)::uuid))
    when 'people' then
      (split_part(p_name, '/', 3) ~ '^[0-9a-f-]{36}$' and app.can_hr(split_part(p_name, '/', 3)::uuid))
      or (split_part(p_name, '/', 3) = app.my_person_id()::text and exists (
            select 1 from public.person_records r
            where r.storage_path = p_name and r.person_id = app.my_person_id() and r.visible_to_employee))
    else false
  end
$$;

-- ================================================================ badges and recognition

create table public.badges (
  code text primary key,
  category text not null check (category in ('seniority', 'reliability', 'team', 'learning', 'file', 'recognition', 'clinic')),
  icon text not null,
  sort integer not null,
  title_fr text not null,
  title_en text not null,
  description_fr text not null,
  description_en text not null,
  -- seniority milestones are announced to the owner (time to think about a reward)
  milestone boolean not null default false
);
insert into public.badges (code, category, icon, sort, title_fr, title_en, description_fr, description_en, milestone) values
  ('tenure_3m', 'seniority', 'calendar', 10, '3 mois', '3 months', 'Fin de la probation.', 'End of probation.', false),
  ('tenure_6m', 'seniority', 'calendar', 11, '6 mois', '6 months', 'Six mois dans l''équipe.', 'Six months on the team.', false),
  ('tenure_1y', 'seniority', 'award', 12, '1 an', '1 year', 'Un an dans l''équipe.', 'One year on the team.', true),
  ('tenure_2y', 'seniority', 'award', 13, '2 ans', '2 years', 'Deux ans dans l''équipe.', 'Two years on the team.', true),
  ('tenure_5y', 'seniority', 'award', 14, '5 ans', '5 years', 'Cinq ans dans l''équipe.', 'Five years on the team.', true),
  ('tenure_10y', 'seniority', 'award', 15, '10 ans', '10 years', 'Dix ans dans l''équipe.', 'Ten years on the team.', true),
  ('on_time_20', 'reliability', 'clock', 20, '20 à l''heure', '20 on time', '20 quarts de suite pointés à l''heure.', '20 shifts in a row punched in on time.', false),
  ('on_time_50', 'reliability', 'clock', 21, '50 à l''heure', '50 on time', '50 quarts de suite pointés à l''heure.', '50 shifts in a row punched in on time.', false),
  ('cover_1', 'team', 'swap', 30, 'Premier remplacement', 'First replacement', 'Un quart pris pour aider l''équipe.', 'Took a shift to help the team.', false),
  ('cover_5', 'team', 'swap', 31, '5 remplacements', '5 replacements', '5 quarts pris pour aider l''équipe.', 'Took 5 shifts to help the team.', false),
  ('cover_10', 'team', 'swap', 32, '10 remplacements', '10 replacements', '10 quarts pris pour aider l''équipe.', 'Took 10 shifts to help the team.', false),
  ('cover_25', 'team', 'swap', 33, '25 remplacements', '25 replacements', '25 quarts pris pour aider l''équipe.', 'Took 25 shifts to help the team.', false),
  ('quiz_first', 'learning', 'school', 40, 'Premier quiz', 'First quiz', 'Premier quiz réussi.', 'First quiz passed.', false),
  ('quiz_5', 'learning', 'school', 41, '5 quiz', '5 quizzes', '5 quiz ou formations réussis.', '5 quizzes or courses passed.', false),
  ('quiz_perfect', 'learning', 'star', 42, 'Score parfait', 'Perfect score', '100 % à un quiz.', '100% on a quiz.', false),
  ('training_on_time', 'learning', 'check', 43, 'Formations à temps', 'Training on time', '3 formations obligatoires terminées avant la date limite, aucune en retard.', '3 required trainings done by the due date, none late.', false),
  ('quiz_author', 'learning', 'pencil', 44, 'Auteur de quiz', 'Quiz author', 'A écrit un quiz approuvé pour l''équipe.', 'Wrote a quiz approved for the team.', false),
  ('file_complete', 'file', 'shield', 50, 'Dossier complet', 'File complete', 'Dossier à jour : liste d''embauche complète, documents signés, rien d''expiré.', 'File up to date: checklist complete, documents signed, nothing expired.', false),
  ('kudos_patient', 'recognition', 'heart', 60, 'Compliment d''un patient', 'Patient compliment', 'Un patient a souligné votre travail.', 'A patient praised your work.', false),
  ('kudos_help', 'recognition', 'hand', 61, 'Coup de main', 'Great help', 'Un collègue vous remercie pour votre aide.', 'A coworker thanked you for your help.', false),
  ('kudos_team', 'recognition', 'users', 62, 'Esprit d''équipe', 'Team spirit', 'Reconnu pour votre esprit d''équipe.', 'Recognized for your team spirit.', false),
  ('kudos_above', 'recognition', 'rocket', 63, 'Au-delà des attentes', 'Above and beyond', 'Reconnu pour être allé au-delà des attentes.', 'Recognized for going above and beyond.', false),
  ('clinic_full_month', 'clinic', 'building', 70, 'Tous les quarts couverts', 'Every shift covered', 'Aucun quart ouvert laissé vide du mois.', 'No open shift left empty all month.', false);

create table public.person_badges (
  person_id uuid not null references public.persons on delete cascade,
  badge_code text not null references public.badges on delete cascade,
  account_id uuid not null references public.accounts on delete cascade,
  earned_at timestamptz not null default now(),
  primary key (person_id, badge_code)
);
create table public.location_badges (
  location_id uuid not null references public.locations on delete cascade,
  badge_code text not null references public.badges on delete cascade,
  period text not null check (period ~ '^\d{4}-\d{2}$'),
  account_id uuid not null references public.accounts on delete cascade,
  earned_at timestamptz not null default now(),
  primary key (location_id, badge_code, period)
);
create table public.kudos (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  from_person_id uuid references public.persons on delete set null,
  to_person_id uuid not null references public.persons on delete cascade,
  kind text not null check (kind in ('patient_compliment', 'great_help', 'team_spirit', 'above_and_beyond')),
  note text check (length(note) <= 280),
  created_at timestamptz not null default now()
);
create index on public.kudos (to_person_id, created_at desc);
create index on public.kudos (from_person_id, created_at desc);
alter table public.notification_settings add column share_badges boolean not null default true;

alter table public.badges enable row level security;
alter table public.person_badges enable row level security;
alter table public.location_badges enable row level security;
alter table public.kudos enable row level security;
create policy "everyone reads the badge list" on public.badges for select to authenticated using (true);
create policy "own badges and managers" on public.person_badges for select to authenticated
  using (person_id = app.my_person_id() or app.can_hr(person_id) or app.can_manage_person(person_id));
create policy "members read clinic badges" on public.location_badges for select to authenticated
  using (account_id = app.my_account_id());
create policy "giver, receiver and managers read recognition" on public.kudos for select to authenticated
  using (from_person_id = app.my_person_id() or to_person_id = app.my_person_id() or app.can_hr(to_person_id));

-- Post a line in the clinic channels of someone's clinics (no push: it shows in the chat).
create function app.post_in_clinic_channels(p_person_id uuid, p_body text) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  insert into public.chat_messages (conversation_id, account_id, sender_id, body)
  select distinct cc.id, cc.account_id, null::uuid, left(p_body, 4000)
  from public.employments e
  join public.employment_locations el on el.employment_id = e.id
  join public.chat_conversations cc on cc.kind = 'channel' and cc.location_id = el.location_id and cc.job_role_id is null and not cc.archived
  where e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date);
exception when others then
  raise warning 'post_in_clinic_channels failed: %', sqlerrm;
end
$$;

-- Shifts in a row punched in on time, most recent first (approved leave and declined shifts don't count).
create function app.on_time_streak(p_person_id uuid) returns integer
language sql stable security definer set search_path = '' as $$
  with s as (
    select row_number() over (order by s.starts_at desc) as n,
      exists (select 1 from public.punches pu where pu.person_id = p_person_id and pu.kind = 'in'
              and pu.occurred_at between s.starts_at - interval '3 hours' and s.starts_at + make_interval(mins => coalesce(l.late_alert_minutes, 5))) as ok
    from public.shifts s
    join public.employments e on e.id = s.employment_id and e.person_id = p_person_id
    join public.schedule_weeks w on w.location_id = s.location_id and w.week_start = s.week_start and w.status = 'published'
    join public.locations l on l.id = s.location_id
    where s.ends_at < now() and s.response <> 'declined'
      and not exists (select 1 from public.time_off_requests t where t.person_id = p_person_id and t.status = 'approved'
                      and app.leave_range(t, l.timezone) && tstzrange(s.starts_at, s.ends_at))
    order by s.starts_at desc
    limit 100
  )
  select coalesce((select min(n) - 1 from s where not ok), (select count(*) from s))::int
$$;

-- Shifts taken to help: open shifts claimed, replacements accepted, shifts taken over from a coworker.
create function app.cover_count(p_person_id uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select (
    (select count(*) from public.shift_claims c join public.employments e on e.id = c.employment_id where e.person_id = p_person_id and c.status = 'approved')
    + (select count(*) from public.coverage_offers o join public.employments e on e.id = o.filled_employment_id where e.person_id = p_person_id and o.status = 'filled')
    + (select count(*) from public.shift_swaps w join public.employments e on e.id = w.target_employment_id where e.person_id = p_person_id and w.status = 'approved')
  )::int
$$;

-- Give the badges someone has earned. p_quiet: record only (first run), no messages.
create function app.award_badges(p_person_id uuid, p_quiet boolean default false) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_account uuid;
  v_start date;
  v_streak integer;
  v_covers integer;
  v_passed integer;
  v_codes text[] := '{}';
  v_new text[];
  v_titles_fr text;
  v_titles_en text;
  v_milestone record;
  v_share boolean;
  v_list jsonb;
begin
  select account_id into v_account from public.persons where id = p_person_id;
  if v_account is null then return 0; end if;
  select min(e.start_date) into v_start from public.employments e
  where e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date);
  if v_start is null then return 0; end if;

  -- seniority
  if v_start <= current_date - interval '3 months' then v_codes := array_append(v_codes, 'tenure_3m'); end if;
  if v_start <= current_date - interval '6 months' then v_codes := array_append(v_codes, 'tenure_6m'); end if;
  if v_start <= current_date - interval '1 year' then v_codes := array_append(v_codes, 'tenure_1y'); end if;
  if v_start <= current_date - interval '2 years' then v_codes := array_append(v_codes, 'tenure_2y'); end if;
  if v_start <= current_date - interval '5 years' then v_codes := array_append(v_codes, 'tenure_5y'); end if;
  if v_start <= current_date - interval '10 years' then v_codes := array_append(v_codes, 'tenure_10y'); end if;
  -- reliability
  v_streak := app.on_time_streak(p_person_id);
  if v_streak >= 20 then v_codes := array_append(v_codes, 'on_time_20'); end if;
  if v_streak >= 50 then v_codes := array_append(v_codes, 'on_time_50'); end if;
  -- team
  v_covers := app.cover_count(p_person_id);
  if v_covers >= 1 then v_codes := array_append(v_codes, 'cover_1'); end if;
  if v_covers >= 5 then v_codes := array_append(v_codes, 'cover_5'); end if;
  if v_covers >= 10 then v_codes := array_append(v_codes, 'cover_10'); end if;
  if v_covers >= 25 then v_codes := array_append(v_codes, 'cover_25'); end if;
  -- learning
  select count(*) into v_passed from public.course_progress where person_id = p_person_id and passed_at is not null;
  if v_passed >= 1 then v_codes := array_append(v_codes, 'quiz_first'); end if;
  if v_passed >= 5 then v_codes := array_append(v_codes, 'quiz_5'); end if;
  if exists (select 1 from public.quiz_attempts where person_id = p_person_id and score = 100) then v_codes := array_append(v_codes, 'quiz_perfect'); end if;
  if (select count(*) from public.course_assignments a join public.course_progress pr on pr.course_id = a.course_id and pr.person_id = a.person_id
      where a.person_id = p_person_id and a.due_date is not null and pr.passed_at < a.due_date + 1) >= 3
     and not exists (select 1 from public.course_assignments a left join public.course_progress pr on pr.course_id = a.course_id and pr.person_id = a.person_id
                     where a.person_id = p_person_id and a.due_date < current_date and (pr.passed_at is null or pr.passed_at >= a.due_date + 1)) then
    v_codes := array_append(v_codes, 'training_on_time');
  end if;
  if exists (select 1 from public.courses where created_by = p_person_id and kind = 'quiz' and review_status = 'published') then
    v_codes := array_append(v_codes, 'quiz_author');
  end if;
  -- file: checklist complete (if there is one), nothing to sign, nothing expired
  if exists (select 1 from public.onboarding_items where account_id = v_account and active)
     and not exists (select 1 from jsonb_array_elements(app.checklist(p_person_id)) c where not (c ->> 'done')::boolean)
     and not exists (select 1 from public.person_records r where r.person_id = p_person_id and r.requires_signature and r.signed_at is null and r.status = 'active')
     and not exists (select 1 from public.credentials c where c.person_id = p_person_id and c.expires_on < current_date) then
    v_codes := array_append(v_codes, 'file_complete');
  end if;
  -- recognition
  select v_codes || coalesce(array_agg(distinct case k.kind when 'patient_compliment' then 'kudos_patient' when 'great_help' then 'kudos_help'
                                                     when 'team_spirit' then 'kudos_team' else 'kudos_above' end), '{}')
  into v_codes from public.kudos k where k.to_person_id = p_person_id;

  with ins as (
    insert into public.person_badges (person_id, badge_code, account_id)
    select p_person_id, code, v_account from unnest(v_codes) code
    on conflict do nothing
    returning badge_code
  )
  select coalesce(array_agg(badge_code), '{}') into v_new from ins;
  if cardinality(v_new) = 0 or p_quiet then return cardinality(v_new); end if;

  select string_agg(b.title_fr, ', ' order by b.sort), string_agg(b.title_en, ', ' order by b.sort) into v_titles_fr, v_titles_en
  from public.badges b where b.code = any (v_new);
  perform app.notify(array[p_person_id], 'Nouveau badge', v_titles_fr, 'New badge', v_titles_en,
    jsonb_build_object('type', 'badge', 'codes', to_jsonb(v_new)));
  -- Seniority milestone: tell the owner and company admins (time to think about a reward)
  for v_milestone in select b.title_fr, b.title_en from public.badges b where b.code = any (v_new) and b.milestone order by b.sort desc limit 1 loop
    perform app.notify(app.owners_of(p_person_id),
      'Étape importante', app.person_name(p_person_id) || ' : ' || v_milestone.title_fr || ' dans l''équipe.',
      'Milestone', app.person_name(p_person_id) || ': ' || v_milestone.title_en || ' on the team.',
      jsonb_build_object('type', 'milestone', 'person_id', p_person_id));
  end loop;
  select coalesce((select share_badges from public.notification_settings where person_id = p_person_id), true) into v_share;
  if v_share then
    perform app.post_in_clinic_channels(p_person_id,
      '🏅 ' || app.person_name(p_person_id) || ' · ' || v_titles_fr || ' / ' || v_titles_en);
  end if;
  return cardinality(v_new);
end
$$;

create function app.award_all_badges(p_quiet boolean default false) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v uuid;
  v_count integer := 0;
begin
  for v in select distinct e.person_id from public.employments e where e.end_date is null or e.end_date >= current_date loop
    v_count := v_count + app.award_badges(v, p_quiet);
  end loop;
  return v_count;
end
$$;

-- My badges with progress toward the next ones, and the recognition I received.
create function public.my_badges() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_start date;
  v_days integer;
  v_streak integer;
  v_covers integer;
  v_passed integer;
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  select min(e.start_date) into v_start from public.employments e where e.person_id = v_me and (e.end_date is null or e.end_date >= current_date);
  v_days := coalesce(current_date - v_start, 0);
  v_streak := app.on_time_streak(v_me);
  v_covers := app.cover_count(v_me);
  select count(*) into v_passed from public.course_progress where person_id = v_me and passed_at is not null;
  return jsonb_build_object('ok', true,
    'badges', (select coalesce(jsonb_agg(jsonb_build_object('code', b.code, 'category', b.category, 'icon', b.icon,
        'title_fr', b.title_fr, 'title_en', b.title_en, 'description_fr', b.description_fr, 'description_en', b.description_en,
        'earned_at', pb.earned_at,
        'progress', case b.code
          when 'tenure_3m' then jsonb_build_object('value', v_days, 'target', 91)
          when 'tenure_6m' then jsonb_build_object('value', v_days, 'target', 182)
          when 'tenure_1y' then jsonb_build_object('value', v_days, 'target', 365)
          when 'tenure_2y' then jsonb_build_object('value', v_days, 'target', 730)
          when 'tenure_5y' then jsonb_build_object('value', v_days, 'target', 1826)
          when 'tenure_10y' then jsonb_build_object('value', v_days, 'target', 3652)
          when 'on_time_20' then jsonb_build_object('value', v_streak, 'target', 20)
          when 'on_time_50' then jsonb_build_object('value', v_streak, 'target', 50)
          when 'cover_1' then jsonb_build_object('value', v_covers, 'target', 1)
          when 'cover_5' then jsonb_build_object('value', v_covers, 'target', 5)
          when 'cover_10' then jsonb_build_object('value', v_covers, 'target', 10)
          when 'cover_25' then jsonb_build_object('value', v_covers, 'target', 25)
          when 'quiz_first' then jsonb_build_object('value', v_passed, 'target', 1)
          when 'quiz_5' then jsonb_build_object('value', v_passed, 'target', 5)
        end) order by b.sort), '[]'::jsonb)
      from public.badges b left join public.person_badges pb on pb.badge_code = b.code and pb.person_id = v_me
      where b.category <> 'clinic'),
    'kudos', (select coalesce(jsonb_agg(jsonb_build_object('id', k.id, 'kind', k.kind, 'note', k.note, 'from', app.person_name(k.from_person_id),
        'created_at', k.created_at) order by k.created_at desc), '[]'::jsonb)
      from public.kudos k where k.to_person_id = v_me),
    'clinic_badges', (select coalesce(jsonb_agg(jsonb_build_object('location', l.name, 'code', lb.badge_code, 'period', lb.period) order by lb.period desc), '[]'::jsonb)
      from public.location_badges lb join public.locations l on l.id = lb.location_id
      where lb.location_id in (select app.my_location_ids())),
    'streak', v_streak, 'covers', v_covers);
end
$$;

-- Badges of the people in my HR scope (web).
create function public.team_badges(p_days integer default 3650) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('person_id', pb.person_id, 'name', app.person_name(pb.person_id),
      'code', pb.badge_code, 'earned_at', pb.earned_at) order by pb.earned_at desc), '[]'::jsonb)
  from public.person_badges pb
  where pb.account_id = app.my_account_id() and pb.earned_at > now() - make_interval(days => p_days) and app.can_hr(pb.person_id)
$$;

-- People I can recognize: coworkers at my clinics (managers: everyone they manage).
create function public.kudos_people() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', app.person_name(p.id)) order by p.first_name, p.last_name), '[]'::jsonb)
  from public.persons p
  where p.account_id = app.my_account_id() and p.id <> app.my_person_id()
    and exists (select 1 from public.employments e where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date))
    and (app.can_hr(p.id) or exists (
      select 1 from public.employments e join public.employment_locations el on el.employment_id = e.id
      where e.person_id = p.id and (e.end_date is null or e.end_date >= current_date) and el.location_id in (select app.my_location_ids())))
$$;

-- Recognize a coworker. Up to 3 a week (managers: no limit for the people they manage).
create function public.give_kudos(p_to uuid, p_kind text, p_note text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_kind_fr text;
  v_kind_en text;
  v_share boolean;
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  if p_kind not in ('patient_compliment', 'great_help', 'team_spirit', 'above_and_beyond') then return jsonb_build_object('ok', false, 'reason', 'kind'); end if;
  if p_to = v_me or not exists (select 1 from jsonb_array_elements(public.kudos_people()) x where (x ->> 'id')::uuid = p_to) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if not app.can_hr(p_to) and (select count(*) from public.kudos where from_person_id = v_me and created_at > now() - interval '7 days') >= 3 then
    return jsonb_build_object('ok', false, 'reason', 'weekly_limit');
  end if;
  insert into public.kudos (account_id, from_person_id, to_person_id, kind, note)
  values (app.my_account_id(), v_me, p_to, p_kind, nullif(btrim(coalesce(p_note, '')), ''));
  v_kind_fr := case p_kind when 'patient_compliment' then 'Compliment d''un patient' when 'great_help' then 'Coup de main' when 'team_spirit' then 'Esprit d''équipe' else 'Au-delà des attentes' end;
  v_kind_en := case p_kind when 'patient_compliment' then 'Patient compliment' when 'great_help' then 'Great help' when 'team_spirit' then 'Team spirit' else 'Above and beyond' end;
  perform app.notify(array[p_to],
    'Reconnaissance de ' || app.person_name(v_me), v_kind_fr || coalesce(' · ' || nullif(btrim(p_note), ''), ''),
    'Recognition from ' || app.person_name(v_me), v_kind_en || coalesce(' · ' || nullif(btrim(p_note), ''), ''),
    jsonb_build_object('type', 'kudos'));
  select coalesce((select share_badges from public.notification_settings where person_id = p_to), true) into v_share;
  if v_share then
    perform app.post_in_clinic_channels(p_to, '👏 ' || app.person_name(p_to) || ' · ' || v_kind_fr || ' / ' || v_kind_en || ' (' || app.person_name(v_me) || ')');
  end if;
  perform app.award_badges(p_to, true);
  return jsonb_build_object('ok', true);
end
$$;

-- Clinic badge, checked on the 1st of the month for the month before: every open shift was filled.
create function app.award_clinic_badges() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_period text := to_char(current_date - interval '1 month', 'YYYY-MM');
  v_from date := date_trunc('month', current_date - interval '1 month')::date;
  v_count integer := 0;
begin
  for v in
    select l.id, l.account_id, l.name from public.locations l
    where exists (select 1 from public.shifts s join public.schedule_weeks w on w.location_id = s.location_id and w.week_start = s.week_start and w.status = 'published'
                  where s.location_id = l.id and s.starts_at >= v_from and s.starts_at < v_from + interval '1 month')
      and not exists (select 1 from public.shifts s join public.schedule_weeks w on w.location_id = s.location_id and w.week_start = s.week_start and w.status = 'published'
                      where s.location_id = l.id and s.employment_id is null and s.starts_at >= v_from and s.starts_at < v_from + interval '1 month')
  loop
    insert into public.location_badges (location_id, badge_code, period, account_id) values (v.id, 'clinic_full_month', v_period, v.account_id)
    on conflict do nothing;
    if not found then continue; end if;
    v_count := v_count + 1;
    insert into public.chat_messages (conversation_id, account_id, sender_id, body)
    select cc.id, cc.account_id, null, '🏆 ' || v.name || ' · Tous les quarts couverts en ' || v_period || ' / Every shift covered in ' || v_period
    from public.chat_conversations cc where cc.kind = 'channel' and cc.location_id = v.id and cc.job_role_id is null and not cc.archived;
  end loop;
  return v_count;
end
$$;

-- Badge sharing setting, with the chat setting.
create or replace function public.my_notification_settings() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'chat_push', coalesce((select chat_push from public.notification_settings where person_id = app.my_person_id()), true),
    'share_badges', coalesce((select share_badges from public.notification_settings where person_id = app.my_person_id()), true))
$$;
drop function public.set_notification_settings(boolean);
create function public.set_notification_settings(p_chat_push boolean default null, p_share_badges boolean default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
begin
  if v_me is null then return jsonb_build_object('ok', false, 'reason', 'not_a_member'); end if;
  insert into public.notification_settings (person_id, chat_push, share_badges, updated_at)
  values (v_me, coalesce(p_chat_push, true), coalesce(p_share_badges, true), now())
  on conflict (person_id) do update set
    chat_push = coalesce(p_chat_push, public.notification_settings.chat_push),
    share_badges = coalesce(p_share_badges, public.notification_settings.share_badges),
    updated_at = now();
  return jsonb_build_object('ok', true);
end
$$;

-- What waits on the employee (shown on the Docs tab): documents to sign, evaluations to fill in or read, training to do.
create function public.my_hr_todo() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'to_sign', (select count(*) from public.person_records r
                where r.person_id = app.my_person_id() and r.visible_to_employee and r.requires_signature and r.signed_at is null and r.status = 'active'),
    'evaluations', (select count(*) from public.evaluations e
                    where e.person_id = app.my_person_id() and ((e.status = 'self_review' and e.self_submitted_at is null) or e.status = 'shared')),
    'training', (select count(*) from public.course_assignments a
                 join public.courses c on c.id = a.course_id and c.active and c.review_status = 'published'
                 left join public.course_progress pr on pr.course_id = a.course_id and pr.person_id = a.person_id
                 where a.person_id = app.my_person_id() and (pr.passed_at is null or coalesce(app.course_due_again(c, pr), false))))
$$;

-- ================================================================ daily job

create function app.hr_daily() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_due integer := 0;
  v_quiz integer := 0;
begin
  -- Evaluations coming due: the managers, once per due date
  for v in
    select p.id as person_id, d.kind, d.due_on from public.persons p, app.evaluations_due_for(p.id) d
    where d.due_on <= current_date + 14
  loop
    if not app.remind_once('eval:' || v.person_id || ':' || v.kind || ':' || v.due_on) then continue; end if;
    v_due := v_due + 1;
    perform app.notify(app.hr_contacts(v.person_id),
      'Évaluation à faire', app.person_name(v.person_id) || ' · ' || case v.kind when 'probation' then 'fin de probation' else 'évaluation annuelle' end || ' · ' || to_char(v.due_on, 'YYYY-MM-DD'),
      'Evaluation due', app.person_name(v.person_id) || ' · ' || case v.kind when 'probation' then 'end of probation' else 'annual evaluation' end || ' · ' || to_char(v.due_on, 'YYYY-MM-DD'),
      jsonb_build_object('type', 'evaluation_due', 'person_id', v.person_id));
  end loop;
  -- Required training due in 3 days, and recurring quizzes due again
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
    'clinic_badges', case when extract(day from current_date) = 1 then app.award_clinic_badges() else 0 end);
end
$$;

-- Badges already earned before this release are recorded quietly (no flood of messages).
select app.award_all_badges(true);

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'hr-daily') then perform cron.unschedule('hr-daily'); end if;
  if exists (select 1 from cron.job where jobname = 'badges-hourly') then perform cron.unschedule('badges-hourly'); end if;
  -- 12:05 UTC = 7:05 in Ottawa (8:05 in summer)
  perform cron.schedule('hr-daily', '5 12 * * *', 'select app.hr_daily()');
  perform cron.schedule('badges-hourly', '17 * * * *', 'select app.award_all_badges()');
exception when others then
  raise notice 'pg_cron not available (%): run app.hr_daily() daily and app.award_all_badges() hourly another way', sqlerrm;
end
$$;

-- ================================================================ grants

do $$
declare f text;
begin
  foreach f in array array[
    'public.save_evaluation(uuid, uuid, uuid, uuid, date, date, jsonb, text, text, jsonb, jsonb)',
    'public.request_self_evaluation(uuid)', 'public.submit_self_evaluation(uuid, jsonb, text)', 'public.share_evaluation(uuid)',
    'public.acknowledge_evaluation(uuid, text)', 'public.add_evaluation_addendum(uuid, text)', 'public.delete_evaluation(uuid)',
    'public.my_evaluations()', 'public.evaluations_due()', 'public.evaluation_report(uuid)',
    'public.my_courses()', 'public.start_quiz(uuid)', 'public.answer_quiz(uuid, text, integer[])', 'public.finish_quiz(uuid)',
    'public.save_my_quiz(uuid, text, text, jsonb)', 'public.my_authored_quizzes()', 'public.quizzes_to_review()',
    'public.review_quiz(uuid, boolean, text)', 'public.quiz_results(uuid)',
    'public.my_badges()', 'public.team_badges(integer)', 'public.my_hr_todo()', 'public.kudos_people()', 'public.give_kudos(uuid, text, text)',
    'public.my_notification_settings()', 'public.set_notification_settings(boolean, boolean)'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end
$$;
grant execute on function app.can_take_course(uuid) to authenticated;
revoke execute on function app.award_badges(uuid, boolean), app.award_all_badges(boolean), app.award_clinic_badges(), app.hr_daily(),
  app.post_in_clinic_channels(uuid, text), app.evaluations_due_for(uuid) from public, anon, authenticated;
