-- Dec 8: forgotten punches are closed automatically.
--  * Still punched in some time after the shift ended (2 h by default): punched out at the end of the shift.
--  * Back from lunch never punched: the break ends at its planned length (the shift's unpaid break, or 30 min).
-- A real punch-out within 10 hours replaces an automatic one (the person was still working), flagged for review.

alter table public.locations add column auto_out_after_minutes smallint default 120
  check (auto_out_after_minutes is null or auto_out_after_minutes between 30 and 720);
comment on column public.locations.auto_out_after_minutes is
  'Minutes after the end of a shift before a forgotten punch-out (or end of lunch) is recorded automatically. Null = off.';

alter table app.attendance_alerts drop constraint attendance_alerts_kind_check;
alter table app.attendance_alerts add constraint attendance_alerts_kind_check check (kind in ('late', 'no_out', 'auto_out'));

-- The planned unpaid break of the person's shift at this clinic around a moment; 30 minutes when none is planned.
create function app.planned_break_minutes(p_person_id uuid, p_location_id uuid, p_at timestamptz) returns integer
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select nullif(s.unpaid_break_minutes, 0) from public.shifts s
    join public.employments e on e.id = s.employment_id
    where e.person_id = p_person_id and s.location_id = p_location_id
      and p_at >= s.starts_at - interval '1 hour' and p_at < s.ends_at + interval '1 hour'
    order by abs(extract(epoch from (p_at - s.starts_at))) limit 1), 30)
$$;

-- Punching out during a break first ends the break. When the break has lasted well past its planned
-- length (30 min more), the person forgot to punch back in: the break ends at its planned length.
create or replace function app.end_break_before_out(p_person_id uuid, p_account_id uuid, p_employment_id uuid, p_location_id uuid,
                                                    p_kind public.punch_kind, p_method public.punch_method, p_at timestamptz,
                                                    p_offline boolean, p_kiosk uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_break timestamptz;
  v_planned integer;
  v_auto smallint;
begin
  if p_kind = 'out' and app.punch_state(p_person_id, p_at) = 'on_break' then
    select occurred_at into v_break from public.punches
    where person_id = p_person_id and occurred_at <= p_at order by occurred_at desc, recorded_at desc limit 1;
    select auto_out_after_minutes into v_auto from public.locations where id = p_location_id;
    v_planned := app.planned_break_minutes(p_person_id, p_location_id, v_break);
    -- recorded a moment before the punch-out so the two never tie
    if v_auto is not null and p_at > v_break + make_interval(mins => v_planned + 30) then
      insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, recorded_at, offline, kiosk_device_id, flags)
      values (p_account_id, p_person_id, p_employment_id, p_location_id, 'break_end', 'auto', v_break + make_interval(mins => v_planned),
              now() - interval '1 millisecond', p_offline, p_kiosk, '{auto_lunch_end}');
    else
      insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, recorded_at, offline, kiosk_device_id, flags)
      values (p_account_id, p_person_id, p_employment_id, p_location_id, 'break_end', p_method, p_at,
              now() - interval '1 millisecond', p_offline, p_kiosk, '{auto_break_end}');
    end if;
  end if;
end
$$;

-- A punch-out after an automatic one (within 10 hours): the automatic punch-out is removed (kept in the
-- history) so the real one counts. Returns true when that happened.
create function app.reopen_auto_out(p_person_id uuid, p_at timestamptz) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.punches;
begin
  select * into v from public.punches
  where person_id = p_person_id and occurred_at <= p_at order by occurred_at desc, recorded_at desc limit 1;
  if v.id is null or v.kind <> 'out' or not ('auto_out' = any (v.flags)) or p_at >= v.occurred_at + interval '10 hours' then
    return false;
  end if;
  delete from public.punches where id = v.id;
  perform set_config('app.reopened_person', p_person_id::text, true);
  return true;
end
$$;

-- The punch-out that replaced an automatic one is flagged for the manager.
create function app.flag_after_auto_out() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind = 'out' and current_setting('app.reopened_person', true) = new.person_id::text then
    new.flags := array_append(new.flags, 'after_auto_out');
    perform set_config('app.reopened_person', '', true);
  end if;
  return new;
end
$$;
create trigger flag_after_auto_out before insert on public.punches
  for each row execute function app.flag_after_auto_out();

-- Phone punches: as before, plus a punch-out right after an automatic one.
create or replace function app.punch_context(p_location_id uuid, p_at timestamptz, p_wanted public.punch_kind,
  out person public.persons, out location public.locations, out employment_id uuid,
  out kind public.punch_kind, out shift public.shifts, out rejection jsonb)
language plpgsql volatile security definer set search_path = '' as $$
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
  if p_wanted = 'out' and app.punch_state(person.id, p_at) = 'off' then
    perform app.reopen_auto_out(person.id, p_at);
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

-- An automatic punch-out that can still be replaced by a real one.
create function app.open_auto_out(p_person_id uuid) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select x.occurred_at from (
    select kind, flags, occurred_at from public.punches
    where person_id = p_person_id and occurred_at <= now() order by occurred_at desc, recorded_at desc limit 1
  ) x
  where x.kind = 'out' and 'auto_out' = any (x.flags) and now() < x.occurred_at + interval '10 hours'
$$;

-- Clinic iPad: after an automatic punch-out, the person can punch out for real (or start a new shift).
create or replace function public.kiosk_identify(p_pin text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_kiosk public.kiosk_devices;
  v_person public.persons;
  v_state text;
  v_auto timestamptz;
begin
  select * into v_kiosk from public.kiosk_devices where user_id = app.uid();
  if v_kiosk.id is null then return jsonb_build_object('ok', false, 'reason', 'not_a_kiosk'); end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$' then return jsonb_build_object('ok', false, 'reason', 'wrong_pin'); end if;
  select p.* into v_person from public.persons p
  join app.person_pins pp on pp.person_id = p.id
  where p.account_id = v_kiosk.account_id and pp.pin_hash = extensions.crypt(p_pin, pp.pin_hash)
    and p.access_revoked_at is null
  limit 1;
  if v_person.id is null then return jsonb_build_object('ok', false, 'reason', 'wrong_pin'); end if;
  v_state := app.punch_state(v_person.id, now());
  v_auto := case when v_state = 'off' then app.open_auto_out(v_person.id) end;
  return jsonb_build_object('ok', true, 'first_name', v_person.first_name, 'state', v_state, 'auto_out_at', v_auto,
    'options', case v_state when 'working' then '["break_start","out"]'::jsonb
                            when 'on_break' then '["break_end","out"]'::jsonb
                            else case when v_auto is not null then '["in","out"]'::jsonb else '["in"]'::jsonb end end);
end
$$;

create or replace function public.kiosk_punch(p_pin text, p_kind public.punch_kind default null) returns jsonb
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
    and p.access_revoked_at is null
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
  if p_kind = 'out' and app.punch_state(v_person.id, v_at) = 'off' then
    perform app.reopen_auto_out(v_person.id, v_at);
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
  values (v_kiosk.account_id, v_person.id, v_employment, v_loc.id, r.kind, 'kiosk_pin', v_at, v_kiosk.id, v_flags)
  returning flags into v_flags;
  return jsonb_build_object('accepted', true, 'kind', r.kind, 'occurred_at', v_at,
    'first_name', v_person.first_name, 'flags', to_jsonb(v_flags));
end
$$;

-- What the phone shows: working, on a break or off, since when, and an automatic punch-out it can replace.
create or replace function public.my_punch_state() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'state', app.punch_state(p.id, now()),
    'since', (select occurred_at from public.punches where person_id = p.id order by occurred_at desc, recorded_at desc limit 1),
    'location_id', (select location_id from public.punches where person_id = p.id order by occurred_at desc, recorded_at desc limit 1),
    'auto_out_at', app.open_auto_out(p.id))
  from public.persons p where p.user_id = app.uid()
$$;

-- Every 5 minutes, before the alerts: forgotten ends of lunch, then forgotten punch-outs.
create function app.auto_close_punches() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_in public.punches;
  v_loc public.locations;
  v_shift public.shifts;
  v_planned integer;
  v_last timestamptz;
  v_on_break boolean;
  v_break_end timestamptz;
  v_out timestamptz;
  v_count integer := 0;
begin
  for v in
    select x.* from (
      select distinct on (pu.person_id) pu.person_id, pu.kind, pu.occurred_at, pu.location_id, pu.account_id
      from public.punches pu
      where pu.occurred_at > now() - interval '3 days' and pu.occurred_at <= now()
      order by pu.person_id, pu.occurred_at desc, pu.recorded_at desc
    ) x
    where x.kind <> 'out'
  loop
    select * into v_in from public.punches
    where person_id = v.person_id and kind = 'in' and occurred_at <= v.occurred_at
    order by occurred_at desc, recorded_at desc limit 1;
    continue when v_in.id is null;
    select * into v_loc from public.locations where id = v_in.location_id;
    continue when v_loc.auto_out_after_minutes is null;
    v_last := v.occurred_at;
    v_on_break := v.kind = 'break_start';

    -- Lunch never ended: at its planned length, once the clinic's delay has passed.
    if v_on_break then
      v_planned := app.planned_break_minutes(v.person_id, v.location_id, v.occurred_at);
      if now() >= v.occurred_at + make_interval(mins => v_planned + v_loc.auto_out_after_minutes) then
        v_break_end := v.occurred_at + make_interval(mins => v_planned);
        insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, recorded_at, flags)
        values (v.account_id, v.person_id, v_in.employment_id, v.location_id, 'break_end', 'auto', v_break_end, clock_timestamp(), '{auto_lunch_end}');
        perform app.notify(array[v.person_id],
          'Retour de pause pointé automatiquement',
          'Votre pause de ' || to_char(v.occurred_at at time zone v_loc.timezone, 'HH24:MI') || ' a été terminée à '
            || to_char(v_break_end at time zone v_loc.timezone, 'HH24:MI') || ' (durée prévue). Si ce n''est pas exact, demandez une correction.',
          'Back from break punched automatically',
          'Your ' || to_char(v.occurred_at at time zone v_loc.timezone, 'HH24:MI') || ' break was ended at '
            || to_char(v_break_end at time zone v_loc.timezone, 'HH24:MI') || ' (its planned length). If that''s wrong, ask for a correction.',
          jsonb_build_object('type', 'punch'));
        v_count := v_count + 1;
        v_last := v_break_end;
        v_on_break := false;
      end if;
    end if;

    -- Punch-out never done: the latest shift of theirs at this clinic that had started, and wasn't over when they punched in.
    select s.* into v_shift from public.shifts s
    join public.employments e on e.id = s.employment_id
    where e.person_id = v.person_id and s.location_id = v_in.location_id
      and s.response <> 'declined'
      and app.is_week_published(s.location_id, s.week_start)
      and s.ends_at > v_in.occurred_at
      and s.starts_at < v_in.occurred_at + interval '12 hours'
      and s.starts_at <= now()
    order by s.ends_at desc limit 1;
    continue when v_shift.id is null or now() < v_shift.ends_at + make_interval(mins => v_loc.auto_out_after_minutes);

    v_out := greatest(v_shift.ends_at, v_last);
    if v_on_break then
      v_planned := app.planned_break_minutes(v.person_id, v.location_id, v.occurred_at);
      v_break_end := greatest(v.occurred_at, least(v.occurred_at + make_interval(mins => v_planned), v_out));
      insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, recorded_at, flags)
      values (v.account_id, v.person_id, v_in.employment_id, v.location_id, 'break_end', 'auto', v_break_end, clock_timestamp(), '{auto_lunch_end}');
    end if;
    insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, recorded_at, flags)
    values (v_in.account_id, v.person_id, v_in.employment_id, v_in.location_id, 'out', 'auto', v_out, clock_timestamp(), '{auto_out}');
    insert into app.attendance_alerts (shift_id, kind) values (v_shift.id, 'auto_out') on conflict do nothing;
    if found then
      perform app.notify(array[v.person_id],
        'Départ pointé automatiquement',
        'Vous n''aviez pas pointé votre départ. Il a été enregistré à ' || to_char(v_out at time zone v_loc.timezone, 'HH24:MI')
          || ', la fin de votre quart à ' || v_loc.name || '. Si vous avez travaillé plus tard, pointez votre départ maintenant ou demandez une correction.',
        'Punched out automatically',
        'You didn''t punch out. It was recorded at ' || to_char(v_out at time zone v_loc.timezone, 'HH24:MI')
          || ', the end of your shift at ' || v_loc.name || '. If you worked later, punch out now or ask for a correction.',
        jsonb_build_object('type', 'punch'));
    end if;
    v_count := v_count + 1;
  end loop;
  return v_count;
end
$$;

-- Runs every 5 minutes: forgotten punches first, then late and no-punch-out alerts (as before, the
-- punch-out reminder now says when it will be done automatically).
create or replace function app.check_attendance() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_count integer := 0;
  v_hm text;
  v_auto_fr text;
  v_auto_en text;
begin
  v_count := app.auto_close_punches();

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
    select s.id, s.location_id, s.ends_at, e.person_id, p.first_name || ' ' || p.last_name as name, l.name as location_name,
           l.timezone, l.auto_out_after_minutes
    from public.shifts s
    join public.employments e on e.id = s.employment_id
    join public.persons p on p.id = e.person_id
    join public.locations l on l.id = s.location_id
    where l.late_alert_minutes is not null
      and now() >= s.ends_at + interval '30 minutes'
      and now() < s.ends_at + interval '8 hours'
      and not exists (select 1 from app.attendance_alerts a where a.shift_id = s.id and a.kind in ('no_out', 'auto_out'))
      and app.punch_state(e.person_id, now()) <> 'off'
      and exists (
        select 1 from public.punches pu
        where pu.person_id = e.person_id and pu.location_id = s.location_id and pu.kind = 'in'
          and pu.occurred_at between s.starts_at - interval '3 hours' and s.ends_at)
  loop
    insert into app.attendance_alerts (shift_id, kind) values (v.id, 'no_out') on conflict do nothing;
    if not found then continue; end if;
    v_hm := to_char(v.ends_at at time zone v.timezone, 'HH24:MI');
    v_auto_fr := case when v.auto_out_after_minutes is null then '' else
      ' Sinon, votre départ sera enregistré à ' || v_hm || ', à '
      || to_char((v.ends_at + make_interval(mins => v.auto_out_after_minutes)) at time zone v.timezone, 'HH24:MI') || '.' end;
    v_auto_en := case when v.auto_out_after_minutes is null then '' else
      ' Otherwise it will be recorded at ' || v_hm || ', at '
      || to_char((v.ends_at + make_interval(mins => v.auto_out_after_minutes)) at time zone v.timezone, 'HH24:MI') || '.' end;
    perform app.notify(array[v.person_id],
      'Départ non pointé', 'Votre quart à ' || v.location_name || ' finissait à ' || v_hm || '. Pointez votre départ, ou demandez une correction.' || v_auto_fr,
      'Punch out', 'Your shift at ' || v.location_name || ' ended at ' || v_hm || '. Punch out, or ask for a correction.' || v_auto_en,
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

-- Today at the clinics I schedule: as before, plus whether the punch-out was automatic.
create or replace function public.attendance_today() returns jsonb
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
      'in_at', x.in_at, 'out_at', x.out_at, 'auto_out', x.auto_out,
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
           max(pu.occurred_at) filter (where pu.kind = 'out') as out_at,
           coalesce(bool_or('auto_out' = any (pu.flags)) filter (where pu.kind = 'out'), false) as auto_out
    from public.punches pu
    where pu.person_id = t.person_id and pu.occurred_at between t.starts_at - interval '3 hours' and t.ends_at + interval '8 hours'
  ) x
$$;

revoke execute on function app.planned_break_minutes(uuid, uuid, timestamptz), app.reopen_auto_out(uuid, timestamptz),
  app.open_auto_out(uuid), app.auto_close_punches() from public, anon, authenticated;
