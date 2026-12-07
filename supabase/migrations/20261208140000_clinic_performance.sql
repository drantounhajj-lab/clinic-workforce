-- Dec 8: clinic performance from the patient schedule (Medesync export).
--  * Appointments are imported from a file (one line per appointment), totalled per clinic, day and practitioner.
--  * Practitioners' names in the file are matched to employees (remembered).
--  * Report per clinic and day: revenue, labour cost of hours worked, labour cost %, hours booked
--    vs hours scheduled (fill rate), empty hours, no-shows.
--  * New permission "reports" for custom roles (team leads); full managers have it.
--  * Monday morning: last week's summary to the owner and the clinics' managers.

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
  check (permissions <@ array['schedule', 'employees', 'punches', 'clinics', 'kiosks', 'hr', 'reports']::text[]);

-- ---------------------------------------------------------------- imported activity

create table public.clinic_activity (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  location_id uuid not null references public.locations on delete cascade,
  date date not null,
  -- As written in the file; matched to an employee when possible
  provider_name text not null check (length(btrim(provider_name)) between 1 and 120),
  person_id uuid references public.persons on delete set null,
  appointments integer not null default 0 check (appointments >= 0),
  booked_minutes integer not null default 0 check (booked_minutes between 0 and 1440 * 3),
  no_shows integer not null default 0 check (no_shows >= 0),
  cancellations integer not null default 0 check (cancellations >= 0),
  revenue_cents bigint not null default 0 check (revenue_cents between -100000000 and 1000000000),
  imported_by uuid references public.persons on delete set null,
  imported_at timestamptz not null default now(),
  unique (location_id, date, provider_name)
);
create index on public.clinic_activity (location_id, date);
create trigger fill_account before insert or update of account_id on public.clinic_activity
  for each row execute function app.fill_account();
alter table public.clinic_activity enable row level security;
create policy "reports read activity" on public.clinic_activity for select to authenticated
  using (app.can(location_id, 'reports'));

-- File name → employee, per account (a practitioner can work at several clinics).
create table public.provider_aliases (
  account_id uuid not null references public.accounts on delete cascade,
  alias text not null check (alias = lower(btrim(alias)) and length(alias) between 1 and 120),
  person_id uuid not null references public.persons on delete cascade,
  primary key (account_id, alias)
);
alter table public.provider_aliases enable row level security;
create policy "reports read aliases" on public.provider_aliases for select to authenticated
  using (account_id = (select app.my_account_id()) and app.can_anywhere('reports'));

-- p_rows: [{date, provider, appointments, booked_minutes, no_shows, cancellations, revenue_cents, person_id?}]
-- totalled per day and practitioner by the page. Days in the file replace what was there for those days.
create function public.import_clinic_activity(p_location_id uuid, p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_account uuid;
  v_row jsonb;
  v_days date[];
  v_person uuid;
  v_name text;
  v_n integer := 0;
begin
  select account_id into v_account from public.locations where id = p_location_id;
  if v_account is null or v_account <> app.my_account_id() or not app.can(p_location_id, 'reports') then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 or jsonb_array_length(p_rows) > 20000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  begin
    select array_agg(distinct (r ->> 'date')::date) into v_days from jsonb_array_elements(p_rows) r;
  exception when others then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end;
  delete from public.clinic_activity where location_id = p_location_id and date = any (v_days);
  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_name := btrim(coalesce(v_row ->> 'provider', ''));
    if v_name = '' then v_name := '—'; end if;
    v_person := nullif(v_row ->> 'person_id', '')::uuid;
    if v_person is not null and not exists (select 1 from public.persons where id = v_person and account_id = v_account) then
      v_person := null;
    end if;
    if v_person is not null then
      insert into public.provider_aliases (account_id, alias, person_id) values (v_account, lower(v_name), v_person)
      on conflict (account_id, alias) do update set person_id = excluded.person_id;
    else
      select person_id into v_person from public.provider_aliases where account_id = v_account and alias = lower(v_name);
    end if;
    insert into public.clinic_activity (account_id, location_id, date, provider_name, person_id, appointments, booked_minutes, no_shows,
                                        cancellations, revenue_cents, imported_by)
    values (v_account, p_location_id, (v_row ->> 'date')::date, v_name, v_person,
            greatest(0, coalesce((v_row ->> 'appointments')::int, 0)),
            least(1440 * 3, greatest(0, coalesce((v_row ->> 'booked_minutes')::int, 0))),
            greatest(0, coalesce((v_row ->> 'no_shows')::int, 0)),
            greatest(0, coalesce((v_row ->> 'cancellations')::int, 0)),
            coalesce((v_row ->> 'revenue_cents')::bigint, 0), app.my_person_id())
    on conflict (location_id, date, provider_name) do update set
      appointments = public.clinic_activity.appointments + excluded.appointments,
      booked_minutes = least(1440 * 3, public.clinic_activity.booked_minutes + excluded.booked_minutes),
      no_shows = public.clinic_activity.no_shows + excluded.no_shows,
      cancellations = public.clinic_activity.cancellations + excluded.cancellations,
      revenue_cents = public.clinic_activity.revenue_cents + excluded.revenue_cents;
    v_n := v_n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'rows', v_n, 'days', cardinality(v_days));
end
$$;

-- ---------------------------------------------------------------- hours worked and scheduled

-- Minutes worked from punches: each stretch from an "in" (or back from break) to the next punch,
-- counted on the clinic and local day it started. Stretches over 16 h are ignored (forgotten punch).
create function app.worked_segments(p_location_ids uuid[], p_from date, p_to date)
returns table (location_id uuid, person_id uuid, employment_id uuid, day date, minutes integer)
language sql stable security definer set search_path = '' as $$
  with p as (
    select pu.person_id, pu.employment_id, pu.location_id, pu.kind, pu.occurred_at,
           lead(pu.occurred_at) over w as next_at, lead(pu.kind) over w as next_kind, l.timezone
    from public.punches pu
    join public.locations l on l.id = pu.location_id
    where pu.occurred_at >= (p_from - 1)::timestamp at time zone 'America/Toronto'
      and pu.occurred_at < (p_to + 2)::timestamp at time zone 'America/Toronto'
      and pu.person_id in (select x.person_id from public.punches x where x.location_id = any (p_location_ids)
                           and x.occurred_at >= (p_from - 1)::timestamp at time zone 'America/Toronto'
                           and x.occurred_at < (p_to + 2)::timestamp at time zone 'America/Toronto')
    window w as (partition by pu.person_id order by pu.occurred_at, pu.recorded_at)
  )
  select p.location_id, p.person_id, p.employment_id, (p.occurred_at at time zone p.timezone)::date,
         round(extract(epoch from (p.next_at - p.occurred_at)) / 60)::int
  from p
  where p.kind in ('in', 'break_end') and p.next_kind in ('break_start', 'out')
    and p.next_at - p.occurred_at <= interval '16 hours'
    and p.location_id = any (p_location_ids)
    and (p.occurred_at at time zone p.timezone)::date between p_from and p_to
$$;

-- Per clinic and day between two dates (inclusive), for clinics where I have "reports".
create function public.clinic_performance(p_location_ids uuid[], p_from date, p_to date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_locs uuid[];
begin
  if p_to < p_from or p_to - p_from > 400 then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  select coalesce(array_agg(l.id), '{}') into v_locs from public.locations l
  where l.id = any (p_location_ids) and l.account_id = app.my_account_id() and app.can(l.id, 'reports');
  return jsonb_build_object('ok', true,
    'days', (
      with worked as (
        select w.location_id, w.day, sum(w.minutes) as minutes,
               sum(w.minutes * coalesce(e.hourly_rate_cents, 0)) / 60 as cost_cents,
               sum(w.minutes) filter (where e.hourly_rate_cents is null) as unrated_minutes
        from app.worked_segments(v_locs, p_from, p_to) w
        join public.employments e on e.id = w.employment_id
        group by w.location_id, w.day
      ), act as (
        select a.location_id, a.date as day, sum(a.appointments) as appointments, sum(a.booked_minutes) as booked_minutes,
               sum(a.no_shows) as no_shows, sum(a.cancellations) as cancellations, sum(a.revenue_cents) as revenue_cents
        from public.clinic_activity a where a.location_id = any (v_locs) and a.date between p_from and p_to
        group by a.location_id, a.date
      ), sched as (
        -- Hours the practitioners in the file were scheduled (published shifts), minus planned breaks
        select s.location_id, (s.starts_at at time zone l.timezone)::date as day,
               sum(extract(epoch from (s.ends_at - s.starts_at)) / 60 - s.unpaid_break_minutes)::int as minutes
        from public.shifts s
        join public.locations l on l.id = s.location_id
        join public.employments e on e.id = s.employment_id
        where s.location_id = any (v_locs) and app.is_week_published(s.location_id, s.week_start)
          and (s.starts_at at time zone l.timezone)::date between p_from and p_to
          and exists (select 1 from public.clinic_activity a where a.location_id = s.location_id and a.person_id = e.person_id)
        group by s.location_id, (s.starts_at at time zone l.timezone)::date
      ), keys as (
        select location_id, day from worked union select location_id, day from act union select location_id, day from sched
      )
      select coalesce(jsonb_agg(jsonb_build_object(
          'location_id', k.location_id, 'date', k.day,
          'revenue_cents', coalesce(a.revenue_cents, 0), 'appointments', coalesce(a.appointments, 0),
          'booked_minutes', coalesce(a.booked_minutes, 0), 'no_shows', coalesce(a.no_shows, 0), 'cancellations', coalesce(a.cancellations, 0),
          'provider_scheduled_minutes', coalesce(s.minutes, 0),
          'worked_minutes', coalesce(w.minutes, 0), 'labour_cost_cents', coalesce(round(w.cost_cents), 0),
          'unrated_minutes', coalesce(w.unrated_minutes, 0)
        ) order by k.day, k.location_id), '[]'::jsonb)
      from keys k
      left join worked w on w.location_id = k.location_id and w.day = k.day
      left join act a on a.location_id = k.location_id and a.day = k.day
      left join sched s on s.location_id = k.location_id and s.day = k.day),
    'providers', (
      with act as (
        select a.location_id, coalesce(a.person_id::text, 'name:' || a.provider_name) as key, a.person_id,
               min(a.provider_name) as provider_name,
               sum(a.appointments) as appointments, sum(a.booked_minutes) as booked_minutes,
               sum(a.no_shows) as no_shows, sum(a.revenue_cents) as revenue_cents
        from public.clinic_activity a where a.location_id = any (v_locs) and a.date between p_from and p_to
        group by a.location_id, coalesce(a.person_id::text, 'name:' || a.provider_name), a.person_id
      )
      select coalesce(jsonb_agg(jsonb_build_object(
          'location_id', a.location_id, 'person_id', a.person_id,
          'name', coalesce((select p.first_name || ' ' || p.last_name from public.persons p where p.id = a.person_id), a.provider_name),
          'appointments', a.appointments, 'booked_minutes', a.booked_minutes, 'no_shows', a.no_shows, 'revenue_cents', a.revenue_cents,
          'scheduled_minutes', coalesce((
            select sum(extract(epoch from (s.ends_at - s.starts_at)) / 60 - s.unpaid_break_minutes)::int
            from public.shifts s
            join public.employments e on e.id = s.employment_id
            join public.locations l on l.id = s.location_id
            where s.location_id = a.location_id and e.person_id = a.person_id
              and app.is_week_published(s.location_id, s.week_start)
              and (s.starts_at at time zone l.timezone)::date between p_from and p_to), 0)
        ) order by a.location_id, a.revenue_cents desc), '[]'::jsonb)
      from act a),
    'last_import', (select max(a.date) from public.clinic_activity a where a.location_id = any (v_locs)));
end
$$;

-- ---------------------------------------------------------------- Monday summary and the full-schedule badge

insert into public.badges (code, category, icon, sort, title_fr, title_en, description_fr, description_en, milestone) values
  ('book_full_week', 'reliability', 'calendar', 22, 'Horaire rempli', 'Full schedule',
   '90 % ou plus de vos heures à l''horaire réservées par des patients pendant une semaine.',
   '90% or more of your scheduled hours booked with patients for a week.', false)
on conflict (code) do nothing;

create function app.weekly_performance(p_today date default null) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_today date := coalesce(p_today, (now() at time zone 'America/Toronto')::date);
  v_from date := v_today - 7 - (extract(isodow from v_today)::int - 1);
  v_to date := v_from + 6;
  v_count integer := 0;
  v_people uuid[];
  v_fill text;
  v_labour text;
begin
  if extract(isodow from v_today) <> 1 then return 0; end if;
  -- Practitioners booked 90 % or more of at least 8 scheduled hours last week
  for v in
    select a.person_id, p.account_id from public.clinic_activity a
    join public.persons p on p.id = a.person_id
    where a.date between v_from and v_to and a.person_id is not null
    group by a.person_id, p.account_id
    having sum(a.booked_minutes) >= 0.9 * nullif((
      select sum(extract(epoch from (s.ends_at - s.starts_at)) / 60 - s.unpaid_break_minutes)
      from public.shifts s join public.employments e on e.id = s.employment_id
      where e.person_id = a.person_id and app.is_week_published(s.location_id, s.week_start)
        and (s.starts_at at time zone 'America/Toronto')::date between v_from and v_to), 0)
      and (select sum(extract(epoch from (s.ends_at - s.starts_at)) / 60 - s.unpaid_break_minutes)
           from public.shifts s join public.employments e on e.id = s.employment_id
           where e.person_id = a.person_id and app.is_week_published(s.location_id, s.week_start)
             and (s.starts_at at time zone 'America/Toronto')::date between v_from and v_to) >= 480
  loop
    insert into public.person_badges (person_id, badge_code, account_id) values (v.person_id, 'book_full_week', v.account_id)
    on conflict do nothing;
    if found then
      perform app.notify(array[v.person_id], 'Nouveau badge', 'Horaire rempli', 'New badge', 'Full schedule',
        jsonb_build_object('type', 'badge', 'codes', jsonb_build_array('book_full_week')));
    end if;
  end loop;

  for v in
    select l.id, l.name, l.account_id,
           sum(a.revenue_cents) as revenue, sum(a.booked_minutes) as booked, sum(a.no_shows) as no_shows
    from public.locations l
    join public.clinic_activity a on a.location_id = l.id and a.date between v_from and v_to
    group by l.id, l.name, l.account_id
  loop
    continue when not app.remind_once('perf-' || v.id || '-' || v_from);
    select
      case when sum(sc.m) > 0 then round(100.0 * v.booked / sum(sc.m))::text || ' %' else '—' end
      into v_fill
    from (
      select (extract(epoch from (s.ends_at - s.starts_at)) / 60 - s.unpaid_break_minutes) as m
      from public.shifts s join public.employments e on e.id = s.employment_id
      where s.location_id = v.id and app.is_week_published(s.location_id, s.week_start)
        and (s.starts_at at time zone 'America/Toronto')::date between v_from and v_to
        and exists (select 1 from public.clinic_activity a where a.location_id = s.location_id and a.person_id = e.person_id)
    ) sc;
    select case when v.revenue > 0 then round(100.0 * sum(w.minutes * coalesce(e.hourly_rate_cents, 0)) / 60 / v.revenue)::text || ' %' else '—' end
      into v_labour
    from app.worked_segments(array[v.id], v_from, v_to) w join public.employments e on e.id = w.employment_id;
    -- The owner, and the clinic's managers and roles with "reports" there
    select array_agg(distinct x) into v_people from (
      select ra.person_id as x from public.role_assignments ra where ra.account_id = v.account_id and ra.role = 'owner'
      union select ra.person_id from public.role_assignments ra where ra.location_id = v.id and ra.role = 'clinic_manager'
      union select a.person_id from public.custom_role_assignments a join public.custom_roles r on r.id = a.custom_role_id
            where a.location_id = v.id and 'reports' = any (r.permissions)
    ) y;
    perform app.notify(v_people,
      'Semaine du ' || to_char(v_from, 'DD/MM') || ' : ' || v.name,
      'Revenus ' || to_char(v.revenue / 100.0, 'FM999G999G990') || ' $ · horaires remplis ' || coalesce(v_fill, '—')
        || ' · coût de main-d''œuvre ' || coalesce(v_labour, '—') || ' · absences ' || v.no_shows || '.',
      'Week of ' || to_char(v_from, 'Mon DD') || ': ' || v.name,
      'Revenue $' || to_char(v.revenue / 100.0, 'FM999G999G990') || ' · schedules filled ' || coalesce(v_fill, '—')
        || ' · labour cost ' || coalesce(v_labour, '—') || ' · no-shows ' || v.no_shows || '.',
      jsonb_build_object('type', 'performance', 'location_id', v.id));
    v_count := v_count + 1;
  end loop;
  return v_count;
end
$$;

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'performance-weekly') then perform cron.unschedule('performance-weekly'); end if;
  perform cron.schedule('performance-weekly', '41 12 * * 1', 'select app.weekly_performance()');
exception when others then
  raise notice 'pg_cron not available (%): run app.weekly_performance() on Mondays another way', sqlerrm;
end
$$;

revoke execute on function app.worked_segments(uuid[], date, date), app.weekly_performance(date) from public, anon, authenticated;
revoke execute on function public.import_clinic_activity(uuid, jsonb), public.clinic_performance(uuid[], date, date) from public, anon;
grant execute on function public.import_clinic_activity(uuid, jsonb), public.clinic_performance(uuid[], date, date) to authenticated;
