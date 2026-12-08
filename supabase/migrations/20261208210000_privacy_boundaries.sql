-- Existing HR records lack employer attribution. Include past employers in the ambiguity check.
create or replace function app.can_hr(p_person_id uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select app.my_person_id() is not null and p_person_id<>app.my_person_id()
   and exists(select from public.persons where id=p_person_id and account_id=app.my_account_id())
   and (app.is_owner() or (
      (select count(distinct company_id) from public.employments where person_id=p_person_id)=1
      and exists(select from public.employments e
        left join public.employment_locations el on el.employment_id=e.id
        where e.person_id=p_person_id and e.start_date<=current_date
          and (e.end_date is null or e.end_date>=current_date)
          and (app.manages_company(e.company_id) or (el.location_id is not null and app.can(el.location_id,'hr'))))))
$$;

create or replace function app.hr_contacts(p_person_id uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  with near as (
    select ra.person_id as id
    from public.role_assignments ra
    join public.employment_locations el on el.location_id = ra.location_id
    join public.employments e on e.id = el.employment_id and e.person_id = p_person_id and e.start_date<=current_date and (e.end_date is null or e.end_date >= current_date)
    where ra.role = 'clinic_manager'
    union
    select a.person_id
    from public.custom_role_assignments a
    join public.custom_roles r on r.id = a.custom_role_id and 'hr' = any (r.permissions)
    join public.employment_locations el on el.location_id = a.location_id
    join public.employments e on e.id = el.employment_id and e.person_id = p_person_id and e.start_date<=current_date and (e.end_date is null or e.end_date >= current_date)
  ), far as (
    select ra.person_id as id
    from public.role_assignments ra
    join public.employments e on e.person_id = p_person_id and e.company_id = ra.company_id and e.start_date<=current_date and (e.end_date is null or e.end_date >= current_date)
    where ra.role = 'company_admin'
    union
    select ra.person_id from public.role_assignments ra
    join public.persons p on p.id = p_person_id and p.account_id = ra.account_id
    where ra.role = 'owner'
  )
  select case when (select count(distinct company_id) from public.employments where person_id=p_person_id)>1
    then array(select distinct ra.person_id from public.role_assignments ra
      join public.persons p on p.id=p_person_id and p.account_id=ra.account_id
      where ra.role='owner' and ra.person_id<>p_person_id)
    else coalesce(
    (select array_agg(distinct id) from near where id <> p_person_id having count(*) > 0),
    (select array_agg(distinct id) from far where id <> p_person_id),
    '{}') end
$$;

-- Restricted change history. No document body, filename, address, GPS or free text.
create table app.hr_change_log (
 event_id bigint generated always as identity primary key,
 happened_at timestamptz not null default clock_timestamp(),
 account_id uuid not null references public.accounts on delete cascade,
 actor_id uuid, subject_id uuid not null, source_table text not null, operation text not null
);
alter table app.hr_change_log enable row level security;
revoke all on app.hr_change_log from public,anon,authenticated;
create function app.log_hr_change() returns trigger language plpgsql security definer set search_path='' as $$
declare r record;
begin
 if tg_op='DELETE' then r:=old; else r:=new; end if;
 insert into app.hr_change_log(account_id,actor_id,subject_id,source_table,operation)
 select id,app.my_person_id(),r.person_id,tg_table_name,tg_op from public.accounts where id=r.account_id;
 return null;
end $$;
revoke all on function app.log_hr_change() from public,anon,authenticated;
create trigger log_hr_record after insert or update or delete on public.person_records
 for each row execute function app.log_hr_change();
create trigger log_profile after insert or update or delete on public.person_profiles
 for each row execute function app.log_hr_change();

create or replace function app.owners_of(p_person_id uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct ra.person_id) filter (where ra.person_id <> p_person_id), '{}')
  from public.role_assignments ra
  join public.persons p on p.id = p_person_id and p.account_id = ra.account_id
  where ra.role = 'owner'
     or (ra.role = 'company_admin' and (select count(distinct company_id) from public.employments where person_id=p_person_id)=1 and exists (
           select 1 from public.employments e where e.person_id = p_person_id and e.company_id = ra.company_id
             and e.start_date<=current_date and (e.end_date is null or e.end_date >= current_date)))
$$;
