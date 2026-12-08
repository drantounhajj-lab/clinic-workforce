-- Lock approved hours only. Existing historical entries are preserved.
create or replace function public.lock_pay_period(p_company_id uuid, p_period_start date, p_rows jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_c public.companies;
  v_len integer;
  v_end date;
  v_lock uuid;
  v_row jsonb;
  v_person uuid;
  v_missing jsonb := '[]'::jsonb;

begin
  select * into v_c from public.companies where id = p_company_id and account_id = app.my_account_id();
  if v_c.id is null or not app.manages_company(p_company_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  v_len := case v_c.pay_frequency when 'weekly' then 7 else 14 end;
  if ((p_period_start - v_c.pay_period_anchor) % v_len + v_len) % v_len <> 0 then
    return jsonb_build_object('ok', false, 'reason', 'not_a_period');
  end if;
  v_end := p_period_start + v_len;
  if v_end > (now() at time zone 'America/Toronto')::date then return jsonb_build_object('ok', false, 'reason', 'not_over'); end if;
  if p_period_start is null or jsonb_typeof(p_rows) is distinct from 'array' then
    return jsonb_build_object('ok',false,'reason','invalid');
  end if;
  if jsonb_array_length(p_rows) not between 1 and 2000 or
     (select count(distinct lower(x->>'person_id')) from jsonb_array_elements(p_rows) x) <> jsonb_array_length(p_rows) then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  if app.period_locked(p_company_id, p_period_start) then return jsonb_build_object('ok', false, 'reason', 'already_locked'); end if;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    if coalesce(v_row->>'person_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
       or not (v_row ?& array['regular_minutes','overtime_minutes'])
       or v_row ?| array['holiday_worked_minutes','holiday_pay_minutes','accrual_base_minutes']
       or exists (select 1 from jsonb_each(v_row) f where f.key in ('regular_minutes','overtime_minutes','holiday_pay_minutes','holiday_worked_minutes','accrual_base_minutes')
         and f.value::text !~ '^[0-9]{1,6}$')
       or jsonb_typeof(coalesce(v_row->'leave_minutes','{}'::jsonb)) <> 'object' then
      return jsonb_build_object('ok',false,'reason','invalid');
    end if;
    if exists (select 1 from jsonb_each(v_row->'leave_minutes') f where f.value::text !~ '^[0-9]{1,6}$') then
      return jsonb_build_object('ok',false,'reason','invalid');
    end if;
    v_person := (v_row ->> 'person_id')::uuid;
    if not exists (select 1 from public.timesheet_approvals a
                   where a.company_id = p_company_id and a.person_id = v_person and a.period_start = p_period_start) then
      v_missing := v_missing || to_jsonb(v_person);
    elsif not exists (
      select 1 from public.timesheet_approvals a
      where a.company_id=p_company_id and a.person_id=v_person and a.period_start=p_period_start
        and a.period_end=v_end
        and a.regular_minutes=(v_row->>'regular_minutes')::int + coalesce((v_row->>'holiday_worked_minutes')::int,0)
        and a.overtime_minutes=(v_row->>'overtime_minutes')::int
        and a.regular_minutes+a.overtime_minutes <= v_len*1440+60
      for share
    ) then
      return jsonb_build_object('ok',false,'reason','invalid');
    end if;
  end loop;
  if jsonb_array_length(v_missing) > 0 then return jsonb_build_object('ok', false, 'reason', 'not_approved', 'people', v_missing); end if;

  if exists(select 1 from public.timesheet_approvals a where a.company_id=p_company_id and a.period_start=p_period_start
   and not exists(select 1 from jsonb_array_elements(p_rows) x where (x->>'person_id')::uuid=a.person_id))
  then return jsonb_build_object('ok',false,'reason','invalid'); end if;
  insert into public.pay_period_locks (account_id, company_id, period_start, period_end, rows, locked_by)
  values (v_c.account_id, p_company_id, p_period_start, v_end, p_rows, app.my_person_id())
  returning id into v_lock;

  return jsonb_build_object('ok',true,'lock_id',v_lock);
exception when unique_violation then
  return jsonb_build_object('ok',false,'reason','already_locked');
end $$;
