-- Nov 28: break punches, offline punches up to 72 h, late / no-show / no-punch-out alerts,
-- today's attendance for managers, and importing a schedule from a spreadsheet.

-- ---------------------------------------------------------------- punch state and breaks

-- Where someone stands at a moment: off (not working), working, or on a break.
create function app.punch_state(p_person_id uuid, p_at timestamptz default now()) returns text
language sql stable security definer set search_path = '' as $$
  select case (
    select kind from public.punches
    where person_id = p_person_id and occurred_at <= p_at
    order by occurred_at desc, recorded_at desc limit 1
  )
    when 'in' then 'working'
    when 'break_end' then 'working'
    when 'break_start' then 'on_break'
    else 'off'
  end
$$;

-- Older app versions don't say what they want: in when off, out when working, back from break when on one.
create or replace function app.next_punch_kind(p_person_id uuid) returns public.punch_kind
language sql stable security definer set search_path = '' as $$
  select case app.punch_state(p_person_id, now())
    when 'working' then 'out'::public.punch_kind
    when 'on_break' then 'break_end'::public.punch_kind
    else 'in'::public.punch_kind
  end
$$;

-- The punch to record, or why not.
create function app.resolve_punch_kind(p_state text, p_wanted public.punch_kind, out kind public.punch_kind, out reason text)
language plpgsql immutable as $$
begin
  if p_wanted is null then
    kind := case p_state when 'working' then 'out' when 'on_break' then 'break_end' else 'in' end;
  elsif p_state = 'off' and p_wanted <> 'in' then
    reason := 'not_working';
  elsif p_state = 'working' and p_wanted = 'in' then
    reason := 'already_in';
  elsif p_state = 'working' and p_wanted = 'break_end' then
    reason := 'not_on_break';
  elsif p_state = 'on_break' and p_wanted in ('in', 'break_start') then
    reason := 'on_break';
  else
    kind := p_wanted;
  end if;
end
$$;

-- Punching out during a break first ends the break, at the same moment.
create function app.end_break_before_out(p_person_id uuid, p_account_id uuid, p_employment_id uuid, p_location_id uuid,
                                         p_kind public.punch_kind, p_method public.punch_method, p_at timestamptz,
                                         p_offline boolean, p_kiosk uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_kind = 'out' and app.punch_state(p_person_id, p_at) = 'on_break' then
    insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, offline, kiosk_device_id, flags)
    values (p_account_id, p_person_id, p_employment_id, p_location_id, 'break_end', p_method, p_at, p_offline, p_kiosk, '{auto_break_end}');
  end if;
end
$$;

-- Offline punches: the phone's time is accepted for up to 72 hours (a weekend without signal), flagged for review.
create or replace function app.punch_time(p_offline boolean, p_occurred_at timestamptz) returns timestamptz
language sql stable set search_path = '' as $$
  select case
    when p_offline and p_occurred_at between now() - interval '72 hours' and now() + interval '5 minutes' then p_occurred_at
    else now()
  end
$$;

drop function public.punch_with_location(uuid, double precision, double precision, double precision, text, boolean, boolean, timestamptz);
drop function public.punch_with_qr(uuid, text, boolean, timestamptz);
drop function public.kiosk_punch(text);
drop function app.punch_context(uuid, timestamptz);

create function app.punch_context(p_location_id uuid, p_at timestamptz, p_wanted public.punch_kind,
  out person public.persons, out location public.locations, out employment_id uuid,
  out kind public.punch_kind, out shift public.shifts, out rejection jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare
  r record;
begin
  select * into person from public.persons where user_id = app.uid();
  if person.id is null then
    rejection := jsonb_build_object('accepted', false, 'reason', 'not_a_member');
    return;
  end if;
  select * into location from public.locations where id = p_location_id and account_id = person.account_id;
  if location.id is null then
    rejection := jsonb_build_object('accepted', false, 'reason', 'unknown_location');
    return;
  end if;
  select e.id into employment_id from public.employments e
  join public.employment_locations el on el.employment_id = e.id
  where e.person_id = person.id and el.location_id = p_location_id
    and e.start_date <= (p_at at time zone location.timezone)::date
    and (e.end_date is null or e.end_date >= (p_at at time zone location.timezone)::date)
  limit 1;
  if employment_id is null then
    rejection := jsonb_build_object('accepted', false, 'reason', 'not_assigned');
    return;
  end if;
  select * into r from app.resolve_punch_kind(app.punch_state(person.id, p_at), p_wanted);
  if r.reason is not null then
    rejection := jsonb_build_object('accepted', false, 'reason', r.reason);
    return;
  end if;
  kind := r.kind;
  shift := app.relevant_shift(employment_id, p_location_id, p_at);
  if kind = 'in' and shift.id is not null
     and p_at < shift.starts_at - make_interval(mins => location.early_punch_limit_min) then
    rejection := jsonb_build_object(
      'accepted', false, 'reason', 'too_early',
      'opens_in_min', ceil(extract(epoch from (shift.starts_at - make_interval(mins => location.early_punch_limit_min) - p_at)) / 60)::int,
      'early_limit_min', location.early_punch_limit_min);
  end if;
end
$$;

create function public.punch_with_location(
  p_location_id uuid,
  p_latitude double precision default null,
  p_longitude double precision default null,
  p_accuracy_m double precision default null,
  p_wifi_bssid text default null,
  p_mocked boolean default false,
  p_offline boolean default false,
  p_occurred_at timestamptz default null,
  p_kind public.punch_kind default null
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_at timestamptz := app.punch_time(p_offline, p_occurred_at);
  c record;
  v_flags text[] := '{}';
  v_distance integer;
  v_wifi_ok boolean;
  v_id uuid;
begin
  select * into c from app.punch_context(p_location_id, v_at, p_kind);
  if c.rejection is not null then return c.rejection; end if;
  if p_mocked then
    return jsonb_build_object('accepted', false, 'reason', 'mock_location');
  end if;
  v_wifi_ok := p_wifi_bssid is not null and exists (
    select 1 from public.location_wifi w where w.location_id = p_location_id and w.bssid = lower(p_wifi_bssid));
  if p_latitude is null or p_longitude is null or (c.location).latitude is null then
    if not v_wifi_ok then
      return jsonb_build_object('accepted', false,
        'reason', case when (c.location).latitude is null then 'location_not_configured' else 'no_position' end);
    end if;
  else
    v_distance := round(app.distance_m(p_latitude, p_longitude, (c.location).latitude, (c.location).longitude));
    if p_accuracy_m is not null and p_accuracy_m > 100 then v_flags := array_append(v_flags, 'low_accuracy'); end if;
    if v_distance > (c.location).geofence_radius_m then
      if not v_wifi_ok then
        return jsonb_build_object('accepted', false, 'reason', 'outside_geofence',
          'distance_m', v_distance, 'radius_m', (c.location).geofence_radius_m);
      end if;
      v_flags := array_append(v_flags, 'outside_geofence_wifi_ok');
    end if;
  end if;
  if c.kind = 'in' and (c.shift).id is null then v_flags := array_append(v_flags, 'no_shift'); end if;
  if p_offline then v_flags := array_append(v_flags, 'offline'); end if;
  perform app.end_break_before_out((c.person).id, (c.person).account_id, c.employment_id, p_location_id, c.kind, 'phone_geofence', v_at, p_offline, null);
  insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at,
    latitude, longitude, accuracy_m, distance_m, wifi_bssid, mocked, offline, flags)
  values ((c.person).account_id, (c.person).id, c.employment_id, p_location_id, c.kind, 'phone_geofence', v_at,
    p_latitude, p_longitude, p_accuracy_m, v_distance, lower(p_wifi_bssid), false, p_offline, v_flags)
  returning id into v_id;
  return jsonb_build_object('accepted', true, 'punch_id', v_id, 'kind', c.kind, 'occurred_at', v_at,
    'flags', to_jsonb(v_flags), 'distance_m', v_distance, 'radius_m', (c.location).geofence_radius_m);
end
$$;

create function public.punch_with_qr(p_location_id uuid, p_code text, p_offline boolean default false,
  p_occurred_at timestamptz default null, p_kind public.punch_kind default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_at timestamptz := app.punch_time(p_offline, p_occurred_at);
  v_window bigint := app.qr_window(v_at);
  c record;
  v_flags text[] := '{}';
  v_id uuid;
begin
  select * into c from app.punch_context(p_location_id, v_at, p_kind);
  if c.rejection is not null then return c.rejection; end if;
  if p_code is null or upper(p_code) not in (app.qr_code(p_location_id, v_window), app.qr_code(p_location_id, v_window - 1)) then
    return jsonb_build_object('accepted', false, 'reason', 'invalid_qr');
  end if;
  if c.kind = 'in' and (c.shift).id is null then v_flags := array_append(v_flags, 'no_shift'); end if;
  if p_offline then v_flags := array_append(v_flags, 'offline'); end if;
  perform app.end_break_before_out((c.person).id, (c.person).account_id, c.employment_id, p_location_id, c.kind, 'rotating_qr', v_at, p_offline, null);
  insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, offline, flags)
  values ((c.person).account_id, (c.person).id, c.employment_id, p_location_id, c.kind, 'rotating_qr', v_at, p_offline, v_flags)
  returning id into v_id;
  return jsonb_build_object('accepted', true, 'punch_id', v_id, 'kind', c.kind, 'occurred_at', v_at, 'flags', to_jsonb(v_flags));
end
$$;

-- The clinic iPad: who this PIN is and what they can do now (nothing is recorded).
create function public.kiosk_identify(p_pin text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_kiosk public.kiosk_devices;
  v_person public.persons;
  v_state text;
begin
  select * into v_kiosk from public.kiosk_devices where user_id = app.uid();
  if v_kiosk.id is null then return jsonb_build_object('ok', false, 'reason', 'not_a_kiosk'); end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$' then return jsonb_build_object('ok', false, 'reason', 'wrong_pin'); end if;
  select p.* into v_person from public.persons p
  join app.person_pins pp on pp.person_id = p.id
  where p.account_id = v_kiosk.account_id and pp.pin_hash = extensions.crypt(p_pin, pp.pin_hash)
  limit 1;
  if v_person.id is null then return jsonb_build_object('ok', false, 'reason', 'wrong_pin'); end if;
  v_state := app.punch_state(v_person.id, now());
  return jsonb_build_object('ok', true, 'first_name', v_person.first_name, 'state', v_state,
    'options', case v_state when 'working' then '["break_start","out"]'::jsonb
                            when 'on_break' then '["break_end","out"]'::jsonb
                            else '["in"]'::jsonb end);
end
$$;

create function public.kiosk_punch(p_pin text, p_kind public.punch_kind default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_kiosk public.kiosk_devices;
  v_loc public.locations;
  v_person public.persons;
  v_employment uuid;
  r record;
  v_shift public.shifts;
  v_flags text[] := '{}';
  v_at timestamptz := now();
begin
  select * into v_kiosk from public.kiosk_devices where user_id = app.uid();
  if v_kiosk.id is null then return jsonb_build_object('accepted', false, 'reason', 'not_a_kiosk'); end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$' then return jsonb_build_object('accepted', false, 'reason', 'wrong_pin'); end if;
  select * into v_loc from public.locations where id = v_kiosk.location_id;
  select p.* into v_person from public.persons p
  join app.person_pins pp on pp.person_id = p.id
  where p.account_id = v_kiosk.account_id and pp.pin_hash = extensions.crypt(p_pin, pp.pin_hash)
  limit 1;
  if v_person.id is null then return jsonb_build_object('accepted', false, 'reason', 'wrong_pin'); end if;
  select e.id into v_employment from public.employments e
  join public.employment_locations el on el.employment_id = e.id
  where e.person_id = v_person.id and el.location_id = v_loc.id
    and (e.end_date is null or e.end_date >= (v_at at time zone v_loc.timezone)::date)
  limit 1;
  if v_employment is null then
    return jsonb_build_object('accepted', false, 'reason', 'not_assigned', 'first_name', v_person.first_name);
  end if;
  select * into r from app.resolve_punch_kind(app.punch_state(v_person.id, v_at), p_kind);
  if r.reason is not null then
    return jsonb_build_object('accepted', false, 'reason', r.reason, 'first_name', v_person.first_name);
  end if;
  v_shift := app.relevant_shift(v_employment, v_loc.id, v_at);
  if r.kind = 'in' and v_shift.id is not null
     and v_at < v_shift.starts_at - make_interval(mins => v_loc.early_punch_limit_min) then
    return jsonb_build_object('accepted', false, 'reason', 'too_early', 'first_name', v_person.first_name,
      'opens_in_min', ceil(extract(epoch from (v_shift.starts_at - make_interval(mins => v_loc.early_punch_limit_min) - v_at)) / 60)::int);
  end if;
  if r.kind = 'in' and v_shift.id is null then v_flags := array_append(v_flags, 'no_shift'); end if;
  perform app.end_break_before_out(v_person.id, v_kiosk.account_id, v_employment, v_loc.id, r.kind, 'kiosk_pin', v_at, false, v_kiosk.id);
  insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, kiosk_device_id, flags)
  values (v_kiosk.account_id, v_person.id, v_employment, v_loc.id, r.kind, 'kiosk_pin', v_at, v_kiosk.id, v_flags);
  return jsonb_build_object('accepted', true, 'kind', r.kind, 'occurred_at', v_at,
    'first_name', v_person.first_name, 'flags', to_jsonb(v_flags));
end
$$;

-- What the phone shows: working, on a break or off, and since when.
create function public.my_punch_state() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'state', app.punch_state(p.id, now()),
    'since', (select occurred_at from public.punches where person_id = p.id order by occurred_at desc, recorded_at desc limit 1),
    'location_id', (select location_id from public.punches where person_id = p.id order by occurred_at desc, recorded_at desc limit 1))
  from public.persons p where p.user_id = app.uid()
$$;

revoke execute on function public.punch_with_location(uuid, double precision, double precision, double precision, text, boolean, boolean, timestamptz, public.punch_kind) from public, anon;
revoke execute on function public.punch_with_qr(uuid, text, boolean, timestamptz, public.punch_kind) from public, anon;
revoke execute on function public.kiosk_identify(text) from public, anon;
revoke execute on function public.kiosk_punch(text, public.punch_kind) from public, anon;
revoke execute on function public.my_punch_state() from public, anon;
grant execute on function public.punch_with_location(uuid, double precision, double precision, double precision, text, boolean, boolean, timestamptz, public.punch_kind) to authenticated;
grant execute on function public.punch_with_qr(uuid, text, boolean, timestamptz, public.punch_kind) to authenticated;
grant execute on function public.kiosk_identify(text) to authenticated;
grant execute on function public.kiosk_punch(text, public.punch_kind) to authenticated;
grant execute on function public.my_punch_state() to authenticated;

-- ---------------------------------------------------------------- late, no-show, no punch-out

-- Minutes after a shift starts before the clinic's schedulers are told nobody punched in. Null = no alerts.
alter table public.locations add column late_alert_minutes smallint default 10
  check (late_alert_minutes is null or late_alert_minutes between 1 and 240);

create table app.attendance_alerts (
  shift_id uuid not null references public.shifts on delete cascade,
  kind text not null check (kind in ('late', 'no_out')),
  sent_at timestamptz not null default now(),
  primary key (shift_id, kind)
);

-- Runs every 5 minutes. Each alert is sent once per shift.
create function app.check_attendance() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_count integer := 0;
  v_hm text;
begin
  -- Not punched in: the shift started more than the clinic's grace minutes ago.
  for v in
    select s.id, s.location_id, s.starts_at, s.ends_at, e.person_id, p.first_name || ' ' || p.last_name as name,
           l.name as location_name, l.timezone
    from public.shifts s
    join public.schedule_weeks w on w.location_id = s.location_id and w.week_start = s.week_start and w.status = 'published'
    join public.employments e on e.id = s.employment_id
    join public.persons p on p.id = e.person_id
    join public.locations l on l.id = s.location_id
    where l.late_alert_minutes is not null
      and s.response <> 'declined'
      and now() >= s.starts_at + make_interval(mins => l.late_alert_minutes)
      and now() < s.ends_at
      and not exists (select 1 from app.attendance_alerts a where a.shift_id = s.id and a.kind = 'late')
      and not exists (
        select 1 from public.punches pu
        where pu.person_id = e.person_id and pu.kind = 'in' and pu.occurred_at between s.starts_at - interval '3 hours' and now())
      and app.punch_state(e.person_id, now()) = 'off'
      and not exists (
        select 1 from public.time_off_requests t
        where t.person_id = e.person_id and t.status = 'approved'
          and app.leave_range(t, l.timezone) && tstzrange(s.starts_at, s.ends_at))
  loop
    insert into app.attendance_alerts (shift_id, kind) values (v.id, 'late') on conflict do nothing;
    if not found then continue; end if;
    v_hm := to_char(v.starts_at at time zone v.timezone, 'HH24:MI');
    perform app.notify(app.schedulers_of(v.location_id),
      'Pas encore arrivé(e)', v.name || ' n''a pas pointé son arrivée (quart de ' || v_hm || ', ' || v.location_name || ').',
      'Not in yet', v.name || ' hasn''t punched in (shift at ' || v_hm || ', ' || v.location_name || ').',
      jsonb_build_object('type', 'attendance', 'shift_id', v.id));
    perform app.notify(array[v.person_id],
      'Arrivée non pointée', 'Votre quart de ' || v_hm || ' à ' || v.location_name || ' a commencé. Pointez votre arrivée.',
      'Punch in', 'Your ' || v_hm || ' shift at ' || v.location_name || ' has started. Punch in.',
      jsonb_build_object('type', 'punch'));
    v_count := v_count + 1;
  end loop;

  -- Still punched in 30 minutes after the shift ended.
  for v in
    select s.id, s.location_id, s.ends_at, e.person_id, p.first_name || ' ' || p.last_name as name, l.name as location_name, l.timezone
    from public.shifts s
    join public.employments e on e.id = s.employment_id
    join public.persons p on p.id = e.person_id
    join public.locations l on l.id = s.location_id
    where l.late_alert_minutes is not null
      and now() >= s.ends_at + interval '30 minutes'
      and now() < s.ends_at + interval '8 hours'
      and not exists (select 1 from app.attendance_alerts a where a.shift_id = s.id and a.kind = 'no_out')
      and app.punch_state(e.person_id, now()) <> 'off'
      and exists (
        select 1 from public.punches pu
        where pu.person_id = e.person_id and pu.location_id = s.location_id and pu.kind = 'in'
          and pu.occurred_at between s.starts_at - interval '3 hours' and s.ends_at)
  loop
    insert into app.attendance_alerts (shift_id, kind) values (v.id, 'no_out') on conflict do nothing;
    if not found then continue; end if;
    v_hm := to_char(v.ends_at at time zone v.timezone, 'HH24:MI');
    perform app.notify(array[v.person_id],
      'Départ non pointé', 'Votre quart à ' || v.location_name || ' finissait à ' || v_hm || '. Pointez votre départ, ou demandez une correction.',
      'Punch out', 'Your shift at ' || v.location_name || ' ended at ' || v_hm || '. Punch out, or ask for a correction.',
      jsonb_build_object('type', 'punch'));
    perform app.notify(app.schedulers_of(v.location_id),
      'Départ non pointé', v.name || ' est encore pointé(e) (' || v.location_name || ', fin prévue ' || v_hm || ').',
      'No punch-out', v.name || ' is still punched in (' || v.location_name || ', shift ended ' || v_hm || ').',
      jsonb_build_object('type', 'attendance', 'shift_id', v.id));
    v_count := v_count + 1;
  end loop;
  return v_count;
end
$$;

-- Every 5 minutes on Supabase (pg_cron). Other databases skip this; the check can be run by hand.
do $$
begin
  create extension if not exists pg_cron;
  perform cron.schedule('attendance-check', '*/5 * * * *', 'select app.check_attendance()');
exception when others then
  raise notice 'pg_cron not available: run app.check_attendance() on a schedule another way';
end
$$;

-- Today at the clinics I schedule: who is expected, who's in, on a break, late, absent or done.
create function public.attendance_today() returns jsonb
language sql stable security definer set search_path = '' as $$
  with mine as (
    select l.* from public.locations l
    where l.account_id = app.my_account_id() and (app.can(l.id, 'schedule') or app.can(l.id, 'punches'))
  ), todays as (
    select s.*, e.person_id, m.timezone, m.late_alert_minutes, m.name as location_name
    from public.shifts s
    join mine m on m.id = s.location_id
    join public.employments e on e.id = s.employment_id
    join public.schedule_weeks w on w.location_id = s.location_id and w.week_start = s.week_start and w.status = 'published'
    where (s.starts_at at time zone m.timezone)::date = (now() at time zone m.timezone)::date
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'shift_id', t.id, 'location_id', t.location_id, 'location_name', t.location_name, 'person_id', t.person_id,
      'starts_at', t.starts_at, 'ends_at', t.ends_at,
      'in_at', x.in_at, 'out_at', x.out_at,
      'status', case
        when exists (select 1 from public.time_off_requests r where r.person_id = t.person_id and r.status = 'approved'
                     and app.leave_range(r, t.timezone) && tstzrange(t.starts_at, t.ends_at)) then 'time_off'
        when app.punch_state(t.person_id, now()) = 'on_break' and x.in_at is not null then 'on_break'
        when app.punch_state(t.person_id, now()) = 'working' and x.in_at is not null then 'working'
        when x.in_at is not null then 'done'
        when now() >= t.ends_at then 'no_show'
        when now() >= t.starts_at + make_interval(mins => coalesce(t.late_alert_minutes, 0)) then 'late'
        else 'expected' end
    ) order by t.starts_at), '[]'::jsonb)
  from todays t
  cross join lateral (
    select min(pu.occurred_at) filter (where pu.kind = 'in') as in_at,
           max(pu.occurred_at) filter (where pu.kind = 'out') as out_at
    from public.punches pu
    where pu.person_id = t.person_id and pu.occurred_at between t.starts_at - interval '3 hours' and t.ends_at + interval '8 hours'
  ) x
$$;
revoke execute on function public.attendance_today() from public, anon;
grant execute on function public.attendance_today() to authenticated;

-- ---------------------------------------------------------------- import a schedule

-- Rows matched by the page: [{employment_id, date, start, end, break_minutes, job_role_id}].
-- Weeks are created as drafts; rows already there (same person and times) are skipped.
create function public.import_shifts(p_location_id uuid, p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_tz text;
  v_row jsonb;
  v_date date;
  v_start time;
  v_end time;
  v_week date;
  v_emp uuid;
  v_added integer := 0;
  v_skipped integer := 0;
  v_errors jsonb := '[]'::jsonb;
  v_i integer := 0;
begin
  if not app.can(p_location_id, 'schedule') then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  select timezone into v_tz from public.locations where id = p_location_id;
  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_i := v_i + 1;
    begin
      v_date := (v_row ->> 'date')::date;
      v_start := (v_row ->> 'start')::time;
      v_end := (v_row ->> 'end')::time;
      v_emp := nullif(v_row ->> 'employment_id', '')::uuid;
    exception when others then
      v_errors := v_errors || jsonb_build_object('row', v_i, 'reason', 'invalid');
      continue;
    end;
    if v_start = v_end then
      v_errors := v_errors || jsonb_build_object('row', v_i, 'reason', 'invalid');
      continue;
    end if;
    if v_emp is not null and not exists (
      select 1 from public.employment_locations el where el.employment_id = v_emp and el.location_id = p_location_id
    ) then
      v_errors := v_errors || jsonb_build_object('row', v_i, 'reason', 'not_assigned');
      continue;
    end if;
    v_week := v_date - (extract(isodow from v_date)::int - 1);
    perform pg_advisory_xact_lock(hashtextextended('copy_week|' || p_location_id::text || '|' || v_week::text, 0));
    insert into public.schedule_weeks (location_id, week_start) values (p_location_id, v_week) on conflict (location_id, week_start) do nothing;
    insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at, unpaid_break_minutes, job_role_id)
    select p_location_id, v_week, v_emp, (v_date + v_start) at time zone v_tz,
           ((v_date + case when v_end <= v_start then 1 else 0 end) + v_end) at time zone v_tz,
           greatest(0, least(480, coalesce((v_row ->> 'break_minutes')::int, 0))), nullif(v_row ->> 'job_role_id', '')::uuid
    where v_emp is not null or not exists (
      select 1 from public.shifts s
      where s.location_id = p_location_id and s.employment_id is null
        and s.starts_at = (v_date + v_start) at time zone v_tz
        and s.ends_at = ((v_date + case when v_end <= v_start then 1 else 0 end) + v_end) at time zone v_tz)
    on conflict on constraint shifts_no_duplicate do nothing;
    if found then v_added := v_added + 1; else v_skipped := v_skipped + 1; end if;
  end loop;
  return jsonb_build_object('ok', true, 'added', v_added, 'skipped', v_skipped, 'errors', v_errors);
end
$$;
revoke execute on function public.import_shifts(uuid, jsonb) from public, anon;
grant execute on function public.import_shifts(uuid, jsonb) to authenticated;
