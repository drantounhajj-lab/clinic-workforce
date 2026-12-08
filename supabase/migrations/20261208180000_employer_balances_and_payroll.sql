-- Restrict leave access to the employer and shared clinic. Preserve employee self-service.
create or replace function app.balance_permission(p_person uuid, p_company uuid, p_perm text)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_perm in ('hr','punches') and (
    app.manages_company(p_company) or (
      p_person <> app.my_person_id() and exists (
        select 1 from public.employments e
        join public.employment_locations el on el.employment_id=e.id
        join public.locations l on l.id=el.location_id and l.company_id=e.company_id
        where e.person_id=p_person and e.company_id=p_company
          and l.account_id=app.my_account_id() and app.can(l.id,p_perm)
      )
    )
  )
$$;
revoke all on function app.balance_permission(uuid,uuid,text) from public, anon;
grant execute on function app.balance_permission(uuid,uuid,text) to authenticated;

alter policy "the person and payroll read balances" on public.leave_ledger
  using (person_id = (select app.my_person_id()) or app.balance_permission(person_id,company_id,'hr')
         or app.balance_permission(person_id,company_id,'punches'));

create or replace function app.balances_json(p_person_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
      'company_id', b.company_id, 'company_name', c.legal_name, 'kind', b.kind, 'hours', b.hours,
      'vacation_pct', app.vacation_pct(p_person_id, b.company_id, current_date),
      'entries', (select coalesce(jsonb_agg(jsonb_build_object('id', l.id, 'hours', l.hours, 'source', l.source, 'effective_on', l.effective_on, 'note', l.note)
                                            order by l.effective_on desc, l.created_at desc), '[]'::jsonb)
                  from (select * from public.leave_ledger l where l.person_id = p_person_id and l.company_id = b.company_id and l.kind = b.kind
                        order by l.effective_on desc, l.created_at desc limit 30) l)
    ) order by c.legal_name, b.kind), '[]'::jsonb)
  from (
    select company_id, kind, sum(hours) as hours from public.leave_ledger where person_id = p_person_id group by company_id, kind
    union all
    -- an employer with nothing recorded yet still shows vacation at 0
    select e.company_id, 'vacation', 0 from public.employments e
    where e.person_id = p_person_id and (e.end_date is null or e.end_date >= current_date)
      and not exists (select 1 from public.leave_ledger l where l.person_id = p_person_id and l.company_id = e.company_id and l.kind = 'vacation')
  ) b
  join public.companies c on c.id = b.company_id
  where p_person_id = app.my_person_id() or app.balance_permission(p_person_id,b.company_id,'hr')
     or app.balance_permission(p_person_id,b.company_id,'punches')
$$;

create or replace function public.company_balances(p_company_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not app.can_in_company(p_company_id, 'punches') then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  return jsonb_build_object('ok', true, 'people', (
    select coalesce(jsonb_agg(jsonb_build_object(
        'person_id', p.id, 'name', p.first_name || ' ' || p.last_name,
        'vacation', coalesce((select sum(hours) from public.leave_ledger l where l.person_id = p.id and l.company_id = p_company_id and l.kind = 'vacation'), 0),
        'sick', coalesce((select sum(hours) from public.leave_ledger l where l.person_id = p.id and l.company_id = p_company_id and l.kind = 'sick'), 0),
        'personal', coalesce((select sum(hours) from public.leave_ledger l where l.person_id = p.id and l.company_id = p_company_id and l.kind = 'personal'), 0),
        'vacation_pct', app.vacation_pct(p.id, p_company_id, current_date)
      ) order by p.last_name, p.first_name), '[]'::jsonb)
    from public.persons p
    where exists (select 1 from public.employments e where e.person_id = p.id and e.company_id = p_company_id
                  and (e.end_date is null or e.end_date >= current_date - 90))
      and app.balance_permission(p.id, p_company_id, 'punches')));
end
$$;

-- Opening balance, correction or payout (owner, the employer's admins, HR).
create or replace function public.adjust_balance(p_person_id uuid, p_company_id uuid, p_kind text, p_hours numeric, p_source text, p_note text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not coalesce(app.balance_permission(p_person_id,p_company_id,'hr'),false) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  if not exists (select 1 from public.employments where person_id = p_person_id and company_id = p_company_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_employed');
  end if;
  if p_kind not in ('vacation', 'sick', 'personal') or p_source not in ('opening', 'adjustment', 'payout')
     or p_hours is null or p_hours = 0 or abs(p_hours) > 5000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  insert into public.leave_ledger (person_id, company_id, kind, hours, source, note, created_by)
  values (p_person_id, p_company_id, p_kind, round(case when p_source = 'payout' then -abs(p_hours) else p_hours end, 2), p_source,
          nullif(btrim(coalesce(p_note, '')), ''), app.my_person_id());
  return jsonb_build_object('ok', true, 'balances', app.balances_json(p_person_id));
end
$$;

-- ---------------------------------------------------------------- lock and unlock

-- p_rows: [{person_id, regular_minutes, overtime_minutes, holiday_pay_minutes, holiday_worked_minutes,
--           leave_minutes: {vacation, sick, ...}, accrual_base_minutes}] as calculated with the timesheets.
-- Everyone in it must be approved. Vacation is accrued on the base (wages other than vacation pay).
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
  v_hours numeric;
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
       or not (v_row ?& array['regular_minutes','overtime_minutes','accrual_base_minutes'])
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
        and (v_row->>'accrual_base_minutes')::int = a.regular_minutes + round(a.overtime_minutes*1.5)
          + coalesce((v_row->>'holiday_pay_minutes')::int,0)
          + coalesce((select sum(value::int) from jsonb_each_text(v_row->'leave_minutes') where key <> 'vacation'),0)
      for share
    ) then
      return jsonb_build_object('ok',false,'reason','invalid');
    end if;
  end loop;
  if jsonb_array_length(v_missing) > 0 then return jsonb_build_object('ok', false, 'reason', 'not_approved', 'people', v_missing); end if;
  -- Every approval of the period must be in the rows: nobody is left out of the lock.
  if exists (select 1 from public.timesheet_approvals a where a.company_id = p_company_id and a.period_start = p_period_start
             and not exists (select 1 from jsonb_array_elements(p_rows) x where (x->>'person_id')::uuid = a.person_id)) then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;

  insert into public.pay_period_locks (account_id, company_id, period_start, period_end, rows, locked_by)
  values (v_c.account_id, p_company_id, p_period_start, v_end, p_rows, app.my_person_id())
  returning id into v_lock;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_person := (v_row ->> 'person_id')::uuid;
    v_hours := round(greatest(0, coalesce((v_row ->> 'accrual_base_minutes')::numeric, 0)) / 60
                     * app.vacation_pct(v_person, p_company_id, v_end - 1) / 100, 2);
    if v_hours > 0 then
      insert into public.leave_ledger (account_id, person_id, company_id, kind, hours, source, effective_on, lock_id, created_by)
      values (v_c.account_id, v_person, p_company_id, 'vacation', v_hours, 'accrual', v_end - 1, v_lock, app.my_person_id());
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'lock_id', v_lock);
exception when unique_violation then
  return jsonb_build_object('ok', false, 'reason', 'already_locked');
end
$$;
