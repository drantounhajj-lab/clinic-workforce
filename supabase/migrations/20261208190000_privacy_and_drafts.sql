-- Private contact records. New records without a clinic assignment remain with their creator.
alter table public.persons add column intake_by uuid;
create function app.stamp_intake() returns trigger language plpgsql security definer set search_path='' as $$
begin new.intake_by := app.my_person_id(); return new; end $$;
create trigger stamp_intake before insert on public.persons for each row execute function app.stamp_intake();
create function app.contact_access(p_id uuid, p_creator uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select app.my_person_id() is not null and (p_id=app.my_person_id() or app.is_owner()
   or (p_creator=app.my_person_id() and app.can_anywhere('employees')
       and not exists(select 1 from public.employments where person_id=p_id))
   or exists(select 1 from public.employments e left join public.employment_locations el on el.employment_id=e.id
      where e.person_id=p_id and (app.manages_company(e.company_id) or app.can(el.location_id,'employees'))))
$$;
revoke all on function app.contact_access(uuid,uuid) from public,anon;
grant execute on function app.contact_access(uuid,uuid) to authenticated;
alter policy "members read people" on public.persons using
 (account_id=app.my_account_id() and app.contact_access(id,intake_by));
alter policy "the person, managers and HR read the profile" on public.person_profiles
 using (person_id=app.my_person_id() or app.can_hr(person_id));
create or replace function public.person_profile(p_person_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
 if not coalesce(app.can_hr(p_person_id) or p_person_id=app.my_person_id(),false)
 then return jsonb_build_object('ok',false,'reason','not_allowed'); end if;
 return jsonb_build_object('ok',true,'profile',app.profile_json(p_person_id));
end $$;
-- Managers can label schedules without copying private fields to a scheduling-only login.
create function public.staff_directory() returns jsonb language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object(
   'id',p.id,'account_id',p.account_id,'first_name',p.first_name,'last_name',p.last_name,
   'user_id',case when p.id=app.my_person_id() or app.is_owner() or a.allowed then p.user_id end,
   'phone',case when a.allowed then p.phone end,'email',case when a.allowed then p.email end,
   'preferred_locale',case when a.allowed then p.preferred_locale end)
   order by p.last_name,p.first_name,p.id),'[]'::jsonb)
 from public.persons p cross join lateral (select app.contact_access(p.id,p.intake_by) as allowed) a
 where p.account_id=app.my_account_id() and (a.allowed or app.can_hr(p.id)
    or app.can_for_person(p.id,'schedule') or app.can_for_person(p.id,'punches') or app.can_for_person(p.id,'reports'))
$$;
revoke all on function public.staff_directory() from public,anon;
grant execute on function public.staff_directory() to authenticated;

-- Recheck effective availability inside the write transaction, including A/B weeks and exceptions.
create function app.draft_available(who uuid, clinic uuid, starts timestamptz, ends timestamptz, zone_name text)
returns boolean language sql stable security definer set search_path='' as $$
 with target as (
  select (starts at time zone zone_name)::date d, tsrange(starts at time zone zone_name,ends at time zone zone_name,'[)') slot
 ), windows as (
  select r.kind,tsrange(t.d+r.start_time,t.d+r.end_time,'[)') span
  from target t join public.availability_rules r on r.person_id=who and r.status='approved'
   and (coalesce(cardinality(r.location_ids),0)=0 or clinic=any(r.location_ids))
   and r.weekday=extract(isodow from t.d)::int-1
   and t.d between r.effective_from and coalesce(r.effective_to,'infinity'::date)
   and (r.every_weeks=1 or (date_trunc('week',t.d::timestamp)::date-date_trunc('week',coalesce(r.anchor_week,r.effective_from)::timestamp)::date)%14=0)
  union all
  select x.kind,tsrange(t.d+coalesce(x.start_time,time '00:00'),t.d+coalesce(x.end_time,time '24:00'),'[)')
  from target t join public.availability_exceptions x on x.person_id=who and x.status='approved'
   and t.d between x.date and coalesce(x.end_date,x.date)
   and (coalesce(cardinality(x.location_ids),0)=0 or clinic=any(x.location_ids))
 )
 select coalesce((select range_agg(span) from windows where kind='available') @> t.slot,false)
   and not exists(select 1 from windows where kind='unavailable' and span && t.slot)
   and (ends at time zone zone_name)::date=t.d from target t
$$;
revoke all on function app.draft_available(uuid,uuid,timestamptz,timestamptz,text) from public,anon,authenticated;

-- Validate the complete batch in one transaction. Never publish, overwrite an assignment or accept a stale preview.
create function public.assign_draft(p_location uuid,p_week date,p_items jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare item jsonb; s public.shifts; e public.employments; tz text; n int:=0;
begin
 if app.can(p_location,'schedule') is not true or not exists(
  select 1 from public.locations where id=p_location and account_id=app.my_account_id())
 then return jsonb_build_object('ok',false,'reason','not_allowed'); end if;
 if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) not between 1 and 200
 then return jsonb_build_object('ok',false,'reason','invalid'); end if;
 select timezone into tz from public.locations where id=p_location;
 perform 1 from public.schedule_weeks where location_id=p_location and week_start=p_week and status='draft' for update;
 if not found then return jsonb_build_object('ok',false,'reason','not_draft'); end if;
 -- Shared person locks serialize competing proposals across clinics.
 perform p.id from public.persons p join public.employments em on em.person_id=p.id
 where p.account_id=app.my_account_id() and em.id in
 (select (x->>'employment')::uuid from jsonb_array_elements(p_items) x) order by p.id for update of p;
 for item in select value from jsonb_array_elements(p_items) loop
  select * into s from public.shifts where id=(item->>'id')::uuid and location_id=p_location
   and week_start=p_week and employment_id is null and updated_at=(item->>'version')::timestamptz
   and starts_at>now() and job_role_id is not null for update;
  if not found then raise exception 'stale_draft' using errcode='P0001'; end if;
  select em.* into e from public.employments em join public.locations l on l.company_id=em.company_id
   join public.employment_locations el on el.employment_id=em.id and el.location_id=l.id
   join public.persons p on p.id=em.person_id and p.account_id=app.my_account_id()
   where l.id=p_location and em.id=(item->>'employment')::uuid and em.job_role_id=s.job_role_id
    and p.access_revoked_at is null and em.start_date <= (s.starts_at at time zone tz)::date
    and (em.end_date is null or em.end_date>=((s.ends_at-interval '1 microsecond') at time zone tz)::date);
  if not found or app.draft_available(e.person_id,p_location,s.starts_at,s.ends_at,tz) is not true
   or app.person_busy(e.id,s.starts_at,s.ends_at,array[s.id])
   or exists(select 1 from public.time_off_requests t where t.person_id=e.person_id and t.status='approved'
      and app.leave_range(t,tz) && tstzrange(s.starts_at,s.ends_at,'[)'))
   or exists(select 1 from public.credentials c where c.person_id=e.person_id and c.blocks_scheduling
      and c.expires_on < ((s.ends_at-interval '1 microsecond') at time zone tz)::date)
   then raise exception 'ineligible' using errcode='P0001'; end if;
  update public.shifts set employment_id=e.id,response='pending',updated_at=clock_timestamp() where id=s.id;
  n:=n+1;
 end loop;
 return jsonb_build_object('ok',true,'count',n);
exception when raise_exception or invalid_text_representation or invalid_datetime_format or unique_violation then
 return jsonb_build_object('ok',false,'reason','refresh');
end $$;
revoke all on function public.assign_draft(uuid,date,jsonb) from public,anon;
grant execute on function public.assign_draft(uuid,date,jsonb) to authenticated;

alter table public.employments
 add column usual_day_minutes integer check (usual_day_minutes between 1 and 1440),
 add column variable_day boolean not null default false;

-- Existing historical records stay intact. Standard clients never need raw coordinates or wage rates.
revoke select on public.punches,public.employments from authenticated,anon,public;
grant select(id,account_id,person_id,employment_id,location_id,kind,method,occurred_at,recorded_at,distance_m,flags,offline)
 on public.punches to authenticated;
grant select(id,account_id,person_id,company_id,job_role_id,start_date,end_date,desired_weekly_minutes,
 min_weekly_minutes,max_weekly_minutes,availability_notice_days,created_at,usual_day_minutes,variable_day)
 on public.employments to authenticated;
create function public.staff_identifiers() returns jsonb language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_object_agg(e.id::text,e.payroll_number),'{}'::jsonb)
 from public.employments e where e.account_id=app.my_account_id() and e.payroll_number is not null
 and (app.manages_company(e.company_id) or exists(select 1 from public.employment_locations el
   where el.employment_id=e.id and (app.can(el.location_id,'employees') or app.can(el.location_id,'punches'))))
$$;
revoke all on function public.staff_identifiers() from public,anon;
grant execute on function public.staff_identifiers() to authenticated;

-- The attendance RPC verifies location before inserting a punch. Preserve its result and flags only.
create function app.minimize_punch() returns trigger language plpgsql set search_path='' as $$
begin
 new.latitude:=null; new.longitude:=null; new.wifi_bssid:=null; new.accuracy_m:=null;
 return new;
end $$;
create trigger minimize_punch before insert on public.punches for each row execute function app.minimize_punch();
