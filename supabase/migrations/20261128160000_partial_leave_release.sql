-- Approving a partial-day leave with "free the shifts" now frees only the hours of the leave:
-- the person keeps the rest of the shift and the overlapping hours become an open shift.

create or replace function public.decide_leave(p_id uuid, p_approve boolean, p_paid_hours numeric default null,
                                    p_note text default null, p_release_shifts boolean default false) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_r public.time_off_requests;
  v_released uuid[] := '{}';
  v_loc record;
  v_name text;
  v_when text;
  v_s record;
  v_from timestamptz;
  v_to timestamptz;
  v_new uuid;
begin
  select * into v_r from public.time_off_requests where id = p_id for update;
  if v_r.id is null or not (app.can_manage_person(v_r.person_id) or app.can_for_person(v_r.person_id, 'schedule')) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if v_r.status <> 'pending' then return jsonb_build_object('ok', false, 'reason', 'not_pending'); end if;
  update public.time_off_requests
  set status = case when p_approve then 'approved'::public.request_status else 'refused'::public.request_status end,
      paid_hours = case when p_approve then p_paid_hours else null end,
      decided_by = app.my_person_id(), decided_at = now(), manager_note = nullif(btrim(coalesce(p_note, '')), '')
  where id = p_id
  returning * into v_r;
  if not p_approve then return jsonb_build_object('ok', true, 'released', '[]'::jsonb); end if;

  -- Free the shifts at the clinics the approver schedules: they become open shifts for the same position.
  if p_release_shifts then
    for v_s in
      select s.id, s.account_id, s.location_id, s.week_start, s.starts_at, s.ends_at, s.unpaid_break_minutes,
             coalesce(s.job_role_id, e.job_role_id) as job_role_id, app.leave_range(v_r, l.timezone) as leave
      from public.shifts s
      join public.employments e on e.id = s.employment_id
      join public.locations l on l.id = s.location_id
      where e.person_id = v_r.person_id and s.starts_at > now()
        and tstzrange(s.starts_at, s.ends_at) && app.leave_range(v_r, l.timezone)
        and app.can(s.location_id, 'schedule')
      order by s.starts_at
      for update of s
    loop
      v_from := greatest(v_s.starts_at, lower(v_s.leave));
      v_to := least(v_s.ends_at, upper(v_s.leave));
      if v_from <= v_s.starts_at and v_to >= v_s.ends_at then
        -- The whole shift is during the leave: it becomes an open shift for the same position.
        update public.shifts set employment_id = null, job_role_id = v_s.job_role_id where id = v_s.id;
        v_released := v_released || v_s.id;
      else
        -- Only part of it (e.g. an afternoon off): the person keeps the rest,
        -- and only the hours during the leave become an open shift.
        if v_from > v_s.starts_at then
          update public.shifts
          set ends_at = v_from,
              unpaid_break_minutes = case when v_from - v_s.starts_at >= interval '5 hours' then v_s.unpaid_break_minutes else 0 end
          where id = v_s.id;
          if v_to < v_s.ends_at then
            insert into public.shifts (account_id, location_id, week_start, employment_id, job_role_id, starts_at, ends_at, unpaid_break_minutes)
            select v_s.account_id, v_s.location_id, v_s.week_start, s.employment_id, s.job_role_id, v_to, v_s.ends_at, 0
            from public.shifts s where s.id = v_s.id;
          end if;
        else
          update public.shifts
          set starts_at = v_to,
              unpaid_break_minutes = case when v_s.ends_at - v_to >= interval '5 hours' then v_s.unpaid_break_minutes else 0 end
          where id = v_s.id;
        end if;
        insert into public.shifts (account_id, location_id, week_start, employment_id, job_role_id, starts_at, ends_at, unpaid_break_minutes)
        values (v_s.account_id, v_s.location_id, v_s.week_start, null, v_s.job_role_id, v_from, v_to,
                case when v_to - v_from >= interval '5 hours' then v_s.unpaid_break_minutes else 0 end)
        returning id into v_new;
        v_released := v_released || v_new;
      end if;
    end loop;
  end if;

  -- Other clinics where the person still has shifts during the leave: tell their schedulers.
  select first_name || ' ' || last_name into v_name from public.persons where id = v_r.person_id;
  v_when := to_char(v_r.start_date, 'YYYY-MM-DD') || case when v_r.end_date > v_r.start_date then ' → ' || to_char(v_r.end_date, 'YYYY-MM-DD') else '' end;
  for v_loc in
    select distinct l.id, l.name
    from public.shifts s
    join public.employments e on e.id = s.employment_id
    join public.locations l on l.id = s.location_id
    where e.person_id = v_r.person_id and s.starts_at > now()
      and tstzrange(s.starts_at, s.ends_at) && app.leave_range(v_r, l.timezone)
  loop
    perform app.notify(array_remove(app.schedulers_of(v_loc.id), app.my_person_id()),
      'Absence approuvée', v_name || ' sera absent(e) ' || v_when || ' et a un quart à ' || v_loc.name || '. À remplacer.',
      'Leave approved', v_name || ' will be away ' || v_when || ' and has a shift at ' || v_loc.name || '. Needs cover.',
      jsonb_build_object('type', 'schedule', 'location_id', v_loc.id));
  end loop;
  return jsonb_build_object('ok', true, 'released', to_jsonb(v_released));
end
$$;
