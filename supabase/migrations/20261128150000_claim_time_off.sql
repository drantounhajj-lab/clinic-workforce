-- Volunteering for an open shift is refused during the person's approved time off.

create or replace function public.claim_open_shift(p_shift_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_shift public.shifts;
  v_employment uuid;
begin
  select * into v_shift from public.shifts where id = p_shift_id;
  if not coalesce(app.open_shift_ok(v_shift), false) then return jsonb_build_object('ok', false, 'reason', 'not_open'); end if;
  if not exists (
    select 1 from public.employments e
    join public.employment_locations el on el.employment_id = e.id and el.location_id = v_shift.location_id
    where e.person_id = app.my_person_id() and (e.end_date is null or e.end_date >= current_date)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'not_assigned');
  end if;
  select e.id into v_employment
  from public.employments e
  join public.employment_locations el on el.employment_id = e.id and el.location_id = v_shift.location_id
  where e.person_id = app.my_person_id() and (e.end_date is null or e.end_date >= current_date)
    and app.position_fits(e.id, v_shift.job_role_id)
  order by (e.job_role_id = v_shift.job_role_id) desc nulls last
  limit 1;
  if v_employment is null then return jsonb_build_object('ok', false, 'reason', 'wrong_position'); end if;
  if app.person_busy(v_employment, v_shift.starts_at, v_shift.ends_at, '{}') then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;
  -- Not while on approved leave (a sick day, vacation...)
  if exists (
    select 1 from public.time_off_requests t
    where t.person_id = app.my_person_id() and t.status = 'approved'
      and app.leave_range(t, (select timezone from public.locations where id = v_shift.location_id)) && tstzrange(v_shift.starts_at, v_shift.ends_at)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'time_off');
  end if;
  insert into public.shift_claims (shift_id, location_id, employment_id) values (v_shift.id, v_shift.location_id, v_employment)
  on conflict (shift_id, employment_id) do update set status = 'pending', created_at = now(), decided_at = null;
  return jsonb_build_object('ok', true);
end
$$;
