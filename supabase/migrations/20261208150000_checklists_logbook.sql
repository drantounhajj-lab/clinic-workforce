-- Dec 8: shift checklists and the managers' log book.
--  * Checklists per clinic (opening, closing, cleaning, sterilization log…), on chosen weekdays, due by a time,
--    for everyone working there or some positions. A "log" checklist takes as many entries a day as needed
--    (one per autoclave cycle). Items: check, yes/no, number (with a safe range), text.
--  * Each entry records who answered and when. A number out of range or a "no" alerts the clinic's managers.
--  * Not done 30 minutes after its time: the clinic's managers are told (once).
--  * Log book: a shared daily log per clinic for managers (equipment, patients, incidents, supplies…), resolvable.

create table public.task_lists (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  location_id uuid not null references public.locations on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  kind text not null default 'other' check (kind in ('opening', 'closing', 'cleaning', 'sterilization', 'other')),
  weekdays smallint[] not null default '{1,2,3,4,5,6,7}' check (weekdays <@ '{1,2,3,4,5,6,7}'::smallint[] and cardinality(weekdays) > 0),
  due_time time,
  repeatable boolean not null default false,
  job_role_ids uuid[] not null default '{}',
  -- [{id, label, type: check|yesno|number|text, unit?, min?, max?, required}]
  items jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 60),
  active boolean not null default true,
  sort integer not null default 0,
  created_by uuid references public.persons on delete set null,
  created_at timestamptz not null default now()
);
create index on public.task_lists (location_id);
create trigger fill_account before insert or update of account_id on public.task_lists
  for each row execute function app.fill_account();

create table public.task_runs (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  list_id uuid not null references public.task_lists on delete cascade,
  location_id uuid not null references public.locations on delete cascade,
  date date not null,
  seq integer not null default 1,
  -- {item_id: {v, by, at}}
  answers jsonb not null default '{}' check (jsonb_typeof(answers) = 'object'),
  flagged boolean not null default false,
  started_by uuid references public.persons on delete set null,
  started_at timestamptz not null default now(),
  completed_by uuid references public.persons on delete set null,
  completed_at timestamptz,
  unique (list_id, date, seq)
);
create index on public.task_runs (location_id, date);
create trigger fill_account before insert or update of account_id on public.task_runs
  for each row execute function app.fill_account();

alter table public.task_lists enable row level security;
alter table public.task_runs enable row level security;
-- Staff of the clinic read its checklists and today's entries; schedulers write the checklists.
create policy "clinic reads checklists" on public.task_lists for select to authenticated
  using (location_id in (select app.my_location_ids()) or app.can(location_id, 'schedule') or app.can(location_id, 'reports'));
create policy "schedulers write checklists" on public.task_lists for all to authenticated
  using (app.can(location_id, 'schedule')) with check (app.can(location_id, 'schedule'));
create policy "clinic reads entries" on public.task_runs for select to authenticated
  using (location_id in (select app.my_location_ids()) or app.can(location_id, 'schedule') or app.can(location_id, 'reports'));

-- Is the item list well formed?
create function app.task_items_ok(p_items jsonb) returns boolean
language sql immutable as $$
  select jsonb_typeof(p_items) = 'array' and not exists (
    select 1 from jsonb_array_elements(p_items) i
    where coalesce(i ->> 'id', '') = '' or length(btrim(coalesce(i ->> 'label', ''))) not between 1 and 200
       or coalesce(i ->> 'type', '') not in ('check', 'yesno', 'number', 'text'))
  and (select count(distinct i ->> 'id') = count(*) from jsonb_array_elements(p_items) i)
$$;
alter table public.task_lists add constraint task_lists_items_ok check (app.task_items_ok(items));

-- Can this person fill this checklist? Works at the clinic (and has one of its positions, if any), or schedules it.
create function app.can_fill_task(p_list public.task_lists, p_person_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.can(p_list.location_id, 'schedule') or exists (
    select 1 from public.employments e
    join public.employment_locations el on el.employment_id = e.id
    where e.person_id = p_person_id and el.location_id = p_list.location_id
      and (e.end_date is null or e.end_date >= current_date)
      and (cardinality(p_list.job_role_ids) = 0 or e.job_role_id = any (p_list.job_role_ids)))
$$;

-- A value outside its range, or a "no": the entry is flagged.
create function app.task_problems(p_items jsonb, p_answers jsonb) returns text[]
language sql immutable as $$
  select coalesce(array_agg(i ->> 'label' || ' : ' || (p_answers -> (i ->> 'id') ->> 'v')), '{}')
  from jsonb_array_elements(p_items) i
  where p_answers ? (i ->> 'id') and (
    (i ->> 'type' = 'yesno' and p_answers -> (i ->> 'id') ->> 'v' = 'no')
    or (i ->> 'type' = 'number' and (p_answers -> (i ->> 'id') ->> 'v') ~ '^-?[0-9]+(\.[0-9]+)?$' and (
          (i ->> 'min' is not null and (p_answers -> (i ->> 'id') ->> 'v')::numeric < (i ->> 'min')::numeric)
       or (i ->> 'max' is not null and (p_answers -> (i ->> 'id') ->> 'v')::numeric > (i ->> 'max')::numeric))))
$$;

-- Save answers (merged item by item, each with who and when); p_complete closes the entry once the
-- required items are answered. p_run_id null: today's entry (or a new one for a log).
create function public.save_task_run(p_list_id uuid, p_run_id uuid, p_answers jsonb, p_complete boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_list public.task_lists;
  v_run public.task_runs;
  v_me uuid := app.my_person_id();
  v_today date;
  v_item jsonb;
  v_val text;
  v_answers jsonb;
  v_missing text[];
  v_problems text[];
  v_was_flagged boolean;
begin
  select * into v_list from public.task_lists where id = p_list_id and active;
  if v_list.id is null or v_me is null or not app.can_fill_task(v_list, v_me) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if jsonb_typeof(p_answers) <> 'object' then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  select (now() at time zone l.timezone)::date into v_today from public.locations l where l.id = v_list.location_id;

  if p_run_id is not null then
    select * into v_run from public.task_runs where id = p_run_id and list_id = p_list_id for update;
    if v_run.id is null then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
    if v_run.completed_at is not null and not app.can(v_list.location_id, 'schedule') then
      return jsonb_build_object('ok', false, 'reason', 'completed');
    end if;
  elsif not v_list.repeatable then
    insert into public.task_runs (account_id, list_id, location_id, date, seq, started_by)
    values (v_list.account_id, v_list.id, v_list.location_id, v_today, 1, v_me)
    on conflict (list_id, date, seq) do nothing;
    select * into v_run from public.task_runs where list_id = p_list_id and date = v_today and seq = 1 for update;
  else
    insert into public.task_runs (account_id, list_id, location_id, date, seq, started_by)
    values (v_list.account_id, v_list.id, v_list.location_id, v_today,
            coalesce((select max(seq) from public.task_runs where list_id = p_list_id and date = v_today), 0) + 1, v_me)
    returning * into v_run;
  end if;

  v_answers := v_run.answers;
  for v_item in select * from jsonb_array_elements(v_list.items) loop
    continue when not p_answers ? (v_item ->> 'id');
    v_val := nullif(btrim(coalesce(p_answers ->> (v_item ->> 'id'), '')), '');
    if v_val is null then
      v_answers := v_answers - (v_item ->> 'id');
      continue;
    end if;
    if (v_item ->> 'type' = 'check' and v_val not in ('true', 'false'))
       or (v_item ->> 'type' = 'yesno' and v_val not in ('yes', 'no'))
       or (v_item ->> 'type' = 'number' and v_val !~ '^-?[0-9]+([.,][0-9]+)?$')
       or length(v_val) > 1000 then
      return jsonb_build_object('ok', false, 'reason', 'invalid', 'item', v_item ->> 'id');
    end if;
    if v_item ->> 'type' = 'check' and v_val = 'false' then
      v_answers := v_answers - (v_item ->> 'id');
      continue;
    end if;
    v_answers := v_answers || jsonb_build_object(v_item ->> 'id',
      jsonb_build_object('v', replace(v_val, ',', '.'), 'by', v_me, 'at', now()));
  end loop;

  select coalesce(array_agg(i ->> 'label'), '{}') into v_missing
  from jsonb_array_elements(v_list.items) i
  where coalesce((i ->> 'required')::boolean, true) and not v_answers ? (i ->> 'id');
  if p_complete and cardinality(v_missing) > 0 then
    return jsonb_build_object('ok', false, 'reason', 'missing', 'items', to_jsonb(v_missing));
  end if;
  v_problems := app.task_problems(v_list.items, v_answers);
  v_was_flagged := v_run.flagged;
  update public.task_runs
  set answers = v_answers, flagged = cardinality(v_problems) > 0,
      completed_at = case when p_complete then coalesce(completed_at, now()) else completed_at end,
      completed_by = case when p_complete then coalesce(completed_by, v_me) else completed_by end
  where id = v_run.id
  returning * into v_run;

  if cardinality(v_problems) > 0 and not v_was_flagged then
    perform app.notify(app.schedulers_of(v_list.location_id),
      'Alerte : ' || v_list.name, (select name from public.locations where id = v_list.location_id) || ' — ' || array_to_string(v_problems, ', ')
        || ' (' || app.person_name(v_me) || ')',
      'Alert: ' || v_list.name, (select name from public.locations where id = v_list.location_id) || ' — ' || array_to_string(v_problems, ', ')
        || ' (' || app.person_name(v_me) || ')',
      jsonb_build_object('type', 'checklist', 'run_id', v_run.id));
  end if;
  return jsonb_build_object('ok', true, 'run', to_jsonb(v_run), 'problems', to_jsonb(v_problems));
end
$$;

-- The phone: today's checklists at a clinic for me, with today's entries.
create function public.my_task_lists(p_location_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_me uuid := app.my_person_id();
  v_today date;
  v_dow integer;
begin
  select (now() at time zone l.timezone)::date into v_today from public.locations l where l.id = p_location_id;
  if v_today is null then return '[]'::jsonb; end if;
  v_dow := extract(isodow from v_today)::int;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
        'id', t.id, 'name', t.name, 'kind', t.kind, 'due_time', t.due_time, 'repeatable', t.repeatable, 'items', t.items,
        'runs', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'seq', r.seq, 'answers', r.answers, 'flagged', r.flagged,
                                                              'completed_at', r.completed_at, 'completed_by', app.person_name(r.completed_by),
                                                              'started_at', r.started_at) order by r.seq), '[]'::jsonb)
                 from public.task_runs r where r.list_id = t.id and r.date = v_today)
      ) order by t.sort, t.due_time nulls last, t.name), '[]'::jsonb)
    from public.task_lists t
    where t.location_id = p_location_id and t.active and v_dow = any (t.weekdays) and app.can_fill_task(t, v_me));
end
$$;

-- Managers: every checklist of the day at clinics I schedule, done or not, with the answers.
create function public.task_overview(p_date date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.id, 'location_id', t.location_id, 'name', t.name, 'kind', t.kind, 'due_time', t.due_time, 'repeatable', t.repeatable,
      'items', t.items, 'scheduled', extract(isodow from p_date)::int = any (t.weekdays),
      'runs', (select coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'seq', r.seq, 'answers', r.answers, 'flagged', r.flagged,
                                                            'completed_at', r.completed_at, 'completed_by', app.person_name(r.completed_by),
                                                            'started_by', app.person_name(r.started_by), 'started_at', r.started_at) order by r.seq), '[]'::jsonb)
               from public.task_runs r where r.list_id = t.id and r.date = p_date)
    ) order by t.location_id, t.sort, t.due_time nulls last, t.name), '[]'::jsonb)
  from public.task_lists t
  where t.account_id = app.my_account_id() and t.active and (app.can(t.location_id, 'schedule') or app.can(t.location_id, 'reports'))
$$;

-- Every 15 minutes: checklists due more than 30 minutes ago and not done, at clinics open today.
create function app.check_tasks() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_n integer := 0;
begin
  for v in
    select t.id, t.name, t.location_id, l.name as location_name, (now() at time zone l.timezone)::date as today, t.due_time
    from public.task_lists t
    join public.locations l on l.id = t.location_id
    where t.active and not t.repeatable and t.due_time is not null
      and extract(isodow from (now() at time zone l.timezone)) = any (t.weekdays)
      and (now() at time zone l.timezone)::time >= t.due_time + interval '30 minutes'
      and not exists (select 1 from public.task_runs r where r.list_id = t.id and r.date = (now() at time zone l.timezone)::date and r.completed_at is not null)
      -- the clinic is open today: someone is scheduled
      and exists (select 1 from public.shifts s where s.location_id = t.location_id and s.employment_id is not null
                  and app.is_week_published(s.location_id, s.week_start)
                  and (s.starts_at at time zone l.timezone)::date = (now() at time zone l.timezone)::date)
  loop
    continue when not app.remind_once('task-late-' || v.id || '-' || v.today);
    perform app.notify(app.schedulers_of(v.location_id),
      'Liste non faite : ' || v.name, v.location_name || ' — prévue pour ' || to_char(v.due_time, 'HH24:MI') || ', pas encore terminée.',
      'Checklist not done: ' || v.name, v.location_name || ' — due at ' || to_char(v.due_time, 'HH24:MI') || ', not finished yet.',
      jsonb_build_object('type', 'checklist', 'list_id', v.id));
    v_n := v_n + 1;
  end loop;
  return v_n;
end
$$;

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'tasks-check') then perform cron.unschedule('tasks-check'); end if;
  perform cron.schedule('tasks-check', '*/15 * * * *', 'select app.check_tasks()');
exception when others then
  raise notice 'pg_cron not available (%): run app.check_tasks() every 15 minutes another way', sqlerrm;
end
$$;

-- ---------------------------------------------------------------- log book

create table public.log_entries (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  location_id uuid not null references public.locations on delete cascade,
  date date not null,
  category text not null default 'other' check (category in ('equipment', 'patient', 'incident', 'staff', 'supplies', 'other')),
  body text not null check (length(btrim(body)) between 1 and 4000),
  author_id uuid references public.persons on delete set null default app.my_person_id(),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references public.persons on delete set null,
  follow_up text check (length(follow_up) <= 2000)
);
create index on public.log_entries (location_id, date desc);
create trigger fill_account before insert or update of account_id on public.log_entries
  for each row execute function app.fill_account();
alter table public.log_entries enable row level security;
create function app.can_log(p_location_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.can(p_location_id, 'schedule') or app.can(p_location_id, 'reports')
$$;
create policy "managers read the log" on public.log_entries for select to authenticated using (app.can_log(location_id));
create policy "managers write the log" on public.log_entries for insert to authenticated
  with check (app.can_log(location_id) and author_id = app.my_person_id());
create policy "managers resolve" on public.log_entries for update to authenticated
  using (app.can_log(location_id)) with check (app.can_log(location_id));
create policy "authors remove their own entry the same day" on public.log_entries for delete to authenticated
  using (author_id = app.my_person_id() and created_at > now() - interval '1 day');

-- Only the resolution can change after writing (the entry itself stays as written).
create function app.lock_log_entry() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.body <> old.body or new.category <> old.category or new.date <> old.date or new.location_id <> old.location_id
     or new.author_id is distinct from old.author_id or new.created_at <> old.created_at then
    raise exception 'log_locked' using errcode = 'P0001';
  end if;
  if new.resolved_at is not null and old.resolved_at is null then new.resolved_by := app.my_person_id(); end if;
  if new.resolved_at is null then new.resolved_by := null; end if;
  return new;
end
$$;
create trigger lock_log_entry before update on public.log_entries
  for each row execute function app.lock_log_entry();

revoke execute on function app.task_items_ok(jsonb), app.can_fill_task(public.task_lists, uuid), app.task_problems(jsonb, jsonb),
  app.check_tasks() from public, anon;
grant execute on function app.task_items_ok(jsonb), app.can_fill_task(public.task_lists, uuid), app.task_problems(jsonb, jsonb), app.can_log(uuid) to authenticated;
revoke execute on function app.check_tasks() from authenticated;
revoke execute on function public.save_task_run(uuid, uuid, jsonb, boolean), public.my_task_lists(uuid), public.task_overview(date) from public, anon;
grant execute on function public.save_task_run(uuid, uuid, jsonb, boolean), public.my_task_lists(uuid), public.task_overview(date) to authenticated;
