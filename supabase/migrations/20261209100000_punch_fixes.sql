-- Dec 9 fixes.
--  * A punch-out refused after an automatic one (too far from the clinic, wrong QR code, mocked GPS)
--    used to delete the automatic punch-out anyway. Now it is replaced only when the real punch-out is saved.
--  * A punch-out made offline before the automatic one, and sent later, now replaces it
--    (before: both stayed, and the timesheet showed a punch-out without an arrival).
--  * An approved leave that starts tomorrow can be cancelled in the evening too (the date is Toronto's, not UTC).

-- The automatic punch-out that a punch-out at p_at replaces, if any:
--  a) the person's last punch at or before p_at is an automatic punch-out from the last 10 hours, or
--  b) their next punch after p_at is an automatic punch-out (a real one sent late, from an offline phone).
create function app.auto_out_to_replace(p_person_id uuid, p_at timestamptz) returns uuid
language sql stable security definer set search_path = '' as $$
  select id from (
    select * from (
      select id, kind, flags, occurred_at from public.punches
      where person_id = p_person_id and occurred_at <= p_at
      order by occurred_at desc, recorded_at desc limit 1) a
    where a.kind = 'out' and 'auto_out' = any (a.flags) and p_at < a.occurred_at + interval '10 hours'
    union all
    select * from (
      select id, kind, flags, occurred_at from public.punches
      where person_id = p_person_id and occurred_at > p_at
      order by occurred_at, recorded_at limit 1) b
    where b.kind = 'out' and 'auto_out' = any (b.flags)
  ) x
  limit 1
$$;

-- Removes it (kept in the punch history); the punch-out saved next in this transaction is flagged after_auto_out.
create function app.replace_auto_out(p_punch_id uuid, p_person_id uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  delete from public.punches where id = p_punch_id and person_id = p_person_id and kind = 'out' and 'auto_out' = any (flags);
  if found then perform set_config('app.reopened_person', p_person_id::text, true); end if;
end
$$;
revoke execute on function app.replace_auto_out(uuid, uuid) from public, anon, authenticated;

-- Phone punches: checks only. Says which automatic punch-out the punch would replace; the caller removes it
-- once every check has passed.
drop function app.punch_context(uuid, timestamptz, public.punch_kind);
create function app.punch_context(p_location_id uuid, p_at timestamptz, p_wanted public.punch_kind,
  out person public.persons, out location public.locations, out employment_id uuid,
  out kind public.punch_kind, out shift public.shifts, out rejection jsonb, out replaces uuid)
language plpgsql stable security definer set search_path = '' as $$
declare
  r record;
  v_state text;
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
  if app.punch_locked(employment_id, p_location_id, p_at) then
    rejection := jsonb_build_object('accepted', false, 'reason', 'period_locked');
    return;
  end if;
  v_state := app.punch_state(person.id, p_at);
  if p_wanted = 'out' then
    replaces := app.auto_out_to_replace(person.id, p_at);
    -- Off only because of the automatic punch-out: still working
    if replaces is not null and v_state = 'off' then v_state := 'working'; end if;
  end if;
  select * into r from app.resolve_punch_kind(v_state, p_wanted);
  if r.reason is not null then
    rejection := jsonb_build_object('accepted', false, 'reason', r.reason);
    replaces := null;
    return;
  end if;
  kind := r.kind;
  if kind <> 'out' then replaces := null; end if;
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

create or replace function public.punch_with_location(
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
  if c.replaces is not null then perform app.replace_auto_out(c.replaces, (c.person).id); end if;
  perform app.end_break_before_out((c.person).id, (c.person).account_id, c.employment_id, p_location_id, c.kind, 'phone_geofence', v_at, p_offline, null);
  insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at,
    latitude, longitude, accuracy_m, distance_m, wifi_bssid, mocked, offline, flags)
  values ((c.person).account_id, (c.person).id, c.employment_id, p_location_id, c.kind, 'phone_geofence', v_at,
    p_latitude, p_longitude, p_accuracy_m, v_distance, lower(p_wifi_bssid), false, p_offline, v_flags)
  returning id, flags into v_id, v_flags;
  return jsonb_build_object('accepted', true, 'punch_id', v_id, 'kind', c.kind, 'occurred_at', v_at,
    'flags', to_jsonb(v_flags), 'distance_m', v_distance, 'radius_m', (c.location).geofence_radius_m);
end
$$;

create or replace function public.punch_with_qr(p_location_id uuid, p_code text, p_offline boolean default false,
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
  if c.replaces is not null then perform app.replace_auto_out(c.replaces, (c.person).id); end if;
  perform app.end_break_before_out((c.person).id, (c.person).account_id, c.employment_id, p_location_id, c.kind, 'rotating_qr', v_at, p_offline, null);
  insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, offline, flags)
  values ((c.person).account_id, (c.person).id, c.employment_id, p_location_id, c.kind, 'rotating_qr', v_at, p_offline, v_flags)
  returning id, flags into v_id, v_flags;
  return jsonb_build_object('accepted', true, 'punch_id', v_id, 'kind', c.kind, 'occurred_at', v_at, 'flags', to_jsonb(v_flags));
end
$$;

create or replace function public.cancel_time_off(p_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  update public.time_off_requests set status = 'cancelled'
  where id = p_id and person_id = app.my_person_id()
    and (status = 'pending' or (status = 'approved' and start_date > (now() at time zone 'America/Toronto')::date));
  return jsonb_build_object('ok', found);
end
$$;
