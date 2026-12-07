-- Dec 8: payroll.
--  * Statutory holidays by province (Quebec and Ontario seeded every year; editable).
--  * Pay codes and the payroll file layout, per company.
--  * Vacation and sick-leave balances: a ledger in hours (opening balance, vacation accrued on each
--    locked pay period, yearly sick days, leave taken, adjustments).
--  * Locking a pay period: punches, approvals and leave decisions inside it can no longer change.
-- Holiday pay itself is calculated with the timesheets (packages/timesheet/src/payroll.ts).

-- ---------------------------------------------------------------- account of new rows

-- For tables from here on: the account comes from the row's person, else company, else clinic,
-- else the signed-in user's account.
create function app.fill_account() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  j jsonb := to_jsonb(new);
  v uuid;
begin
  if j ->> 'person_id' is not null then
    select account_id into v from public.persons where id = (j ->> 'person_id')::uuid;
  elsif j ->> 'company_id' is not null then
    select account_id into v from public.companies where id = (j ->> 'company_id')::uuid;
  elsif j ->> 'location_id' is not null then
    select account_id into v from public.locations where id = (j ->> 'location_id')::uuid;
  else
    v := coalesce(app.my_account_id(), new.account_id);
  end if;
  if v is null then
    raise exception 'Cannot determine the account for %', TG_TABLE_NAME using errcode = '23502';
  end if;
  new.account_id := v;
  return new;
end
$$;

-- ---------------------------------------------------------------- settings

alter table public.companies
  -- Our pay codes → the payroll software's codes, e.g. {"regular": "100", "overtime": "110"}. Missing = our name.
  add column pay_codes jsonb not null default '{}' check (jsonb_typeof(pay_codes) = 'object'),
  -- The payroll file: {"layout": "lines"|"columns", "delimiter": ","|";"|"tab", "decimal": "."|",", "header": true}
  add column payroll_export jsonb not null default '{}' check (jsonb_typeof(payroll_export) = 'object'),
  -- Vacation pay % for everyone in this company; null = by province and seniority (QC 4 %, 6 % after 3 years; ON 4 %, 6 % after 5 years)
  add column vacation_pct numeric(4, 2) check (vacation_pct is null or vacation_pct between 0 and 20),
  -- Paid sick days given every January 1; null = by province (QC 2 after 3 months of service, ON none)
  add column sick_days_per_year numeric(4, 1) check (sick_days_per_year is null or sick_days_per_year between 0 and 30),
  -- Unused sick hours are removed on January 1, before the new days are given
  add column sick_reset_yearly boolean not null default true,
  add column hours_per_day numeric(4, 2) not null default 8 check (hours_per_day between 1 and 24);

alter table public.employments
  add column vacation_pct numeric(4, 2) check (vacation_pct is null or vacation_pct between 0 and 20);

-- ---------------------------------------------------------------- statutory holidays

create table public.holidays (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  province public.province not null,
  date date not null,
  name_fr text not null check (length(btrim(name_fr)) between 1 and 80),
  name_en text not null check (length(btrim(name_en)) between 1 and 80),
  unique (account_id, province, date)
);
create trigger fill_account_id before insert or update of account_id on public.holidays
  for each row execute function app.fill_account();
alter table public.holidays enable row level security;
create policy "members read holidays" on public.holidays for select to authenticated
  using (account_id = (select app.my_account_id()));
create policy "admins add holidays" on public.holidays for insert to authenticated
  with check (account_id = (select app.my_account_id()) and (select app.is_admin()));
create policy "admins edit holidays" on public.holidays for update to authenticated
  using (account_id = (select app.my_account_id()) and (select app.is_admin()))
  with check (account_id = (select app.my_account_id()) and (select app.is_admin()));
create policy "admins remove holidays" on public.holidays for delete to authenticated
  using (account_id = (select app.my_account_id()) and (select app.is_admin()));

create function app.easter(p_year integer) returns date
language plpgsql immutable as $$
declare
  a int := p_year % 19; b int := p_year / 100; c int := p_year % 100;
  d int; e int; f int; g int; h int; i int; k int; l int; m int; n int;
begin
  d := b / 4; e := b % 4; f := (b + 8) / 25; g := (b - f + 1) / 3;
  h := (19 * a + b - d - g + 15) % 30; i := c / 4; k := c % 4;
  l := (32 + 2 * e + 2 * i - h - k) % 7; m := (a + 11 * h + 22 * l) / 451;
  n := h + l - 7 * m + 114;
  return make_date(p_year, n / 31, n % 31 + 1);
end
$$;

-- The first Monday on or after a date.
create function app.monday_from(p_date date) returns date
language sql immutable as $$ select p_date + ((8 - extract(isodow from p_date)::int) % 7) $$;

-- Statutory holidays: Quebec (Act respecting labour standards, Fête nationale act) and Ontario (ESA).
-- Quebec employers may use Easter Monday instead of Good Friday: edit the date.
create function app.default_holidays(p_province public.province, p_year integer)
returns table (date date, name_fr text, name_en text)
language sql immutable as $$
  select * from (values
    (make_date(p_year, 1, 1), 'Jour de l''An', 'New Year''s Day'),
    (app.easter(p_year) - 2, 'Vendredi saint', 'Good Friday'),
    (make_date(p_year, 5, 24) - (extract(isodow from make_date(p_year, 5, 24))::int - 1),
       case p_province when 'QC' then 'Journée nationale des patriotes' else 'Fête de la Reine' end,
       case p_province when 'QC' then 'National Patriots'' Day' else 'Victoria Day' end),
    (case when extract(isodow from make_date(p_year, 7, 1)) = 7 and p_province = 'QC' then make_date(p_year, 7, 2) else make_date(p_year, 7, 1) end,
       'Fête du Canada', 'Canada Day'),
    (app.monday_from(make_date(p_year, 9, 1)), 'Fête du Travail', 'Labour Day'),
    (app.monday_from(make_date(p_year, 10, 1)) + 7, 'Action de grâce', 'Thanksgiving'),
    (make_date(p_year, 12, 25), 'Noël', 'Christmas Day')
  ) v (date, name_fr, name_en)
  where p_province in ('QC', 'ON')
  union all
  select make_date(p_year, 6, 24) + case when extract(isodow from make_date(p_year, 6, 24)) = 7 then 1 else 0 end,
         'Fête nationale du Québec', 'Quebec National Holiday'
  where p_province = 'QC'
  union all
  select * from (values
    (app.monday_from(make_date(p_year, 2, 1)) + 14, 'Jour de la Famille', 'Family Day'),
    (make_date(p_year, 12, 26), 'Lendemain de Noël', 'Boxing Day')
  ) o (date, name_fr, name_en)
  where p_province = 'ON'
$$;

-- Adds the year's holidays for the provinces where the account has clinics (existing dates are kept).
create function app.seed_holidays(p_account_id uuid, p_year integer) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_n integer;
begin
  insert into public.holidays (account_id, province, date, name_fr, name_en)
  select p_account_id, pr.province, h.date, h.name_fr, h.name_en
  from (select distinct province from public.locations where account_id = p_account_id) pr
  cross join lateral app.default_holidays(pr.province, p_year) h
  on conflict (account_id, province, date) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end
$$;

create function public.add_default_holidays(p_year integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not app.is_admin() or p_year not between 2020 and 2100 then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  return jsonb_build_object('ok', true, 'added', app.seed_holidays(app.my_account_id(), p_year));
end
$$;

create function app.seed_holidays_for_location() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform app.seed_holidays(new.account_id, extract(year from now())::int);
  perform app.seed_holidays(new.account_id, extract(year from now())::int + 1);
  return null;
end
$$;
create trigger seed_holidays after insert or update of province on public.locations
  for each row execute function app.seed_holidays_for_location();

select app.seed_holidays(a.id, y) from public.accounts a cross join (values (2026), (2027)) v (y);

-- ---------------------------------------------------------------- pay period locks

create table public.pay_period_locks (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  company_id uuid not null references public.companies on delete cascade,
  period_start date not null,
  period_end date not null,
  -- What was sent to payroll, per person
  rows jsonb not null default '[]',
  locked_by uuid references public.persons on delete set null,
  locked_at timestamptz not null default now(),
  unlocked_by uuid references public.persons on delete set null,
  unlocked_at timestamptz,
  unlock_reason text check (length(unlock_reason) <= 500),
  check (period_end > period_start)
);
create unique index pay_period_locks_active on public.pay_period_locks (company_id, period_start) where unlocked_at is null;
create trigger fill_account_id before insert or update of account_id on public.pay_period_locks
  for each row execute function app.fill_account();
alter table public.pay_period_locks enable row level security;
create policy "payroll reads locks" on public.pay_period_locks for select to authenticated
  using (app.can_in_company(company_id, 'punches'));

create function app.period_locked(p_company_id uuid, p_date date) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.pay_period_locks
                 where company_id = p_company_id and unlocked_at is null and p_date >= period_start and p_date < period_end)
$$;

create function app.punch_locked(p_employment_id uuid, p_location_id uuid, p_at timestamptz) returns boolean
language sql stable security definer set search_path = '' as $$
  select app.period_locked(e.company_id, (p_at at time zone l.timezone)::date)
  from public.employments e, public.locations l where e.id = p_employment_id and l.id = p_location_id
$$;

-- Punches inside a locked pay period can't be added, moved or removed (removing a person still works).
create function app.check_punch_lock() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if TG_OP = 'DELETE' and pg_trigger_depth() > 1 then return old; end if;
  if TG_OP in ('UPDATE', 'DELETE') and coalesce(app.punch_locked(old.employment_id, old.location_id, old.occurred_at), false) then
    raise exception 'period_locked' using errcode = 'P0001';
  end if;
  if TG_OP in ('INSERT', 'UPDATE') and coalesce(app.punch_locked(new.employment_id, new.location_id, new.occurred_at), false) then
    raise exception 'period_locked' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end
$$;
create trigger check_punch_lock before insert or update or delete on public.punches
  for each row execute function app.check_punch_lock();

create function app.check_approval_lock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v public.timesheet_approvals := coalesce(new, old);
begin
  if TG_OP = 'DELETE' and pg_trigger_depth() > 1 then return old; end if;
  if app.period_locked(v.company_id, v.period_start) then
    raise exception 'period_locked' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end
$$;
create trigger check_approval_lock before insert or delete on public.timesheet_approvals
  for each row execute function app.check_approval_lock();

-- Leave decisions on days inside a locked period of the person's employer can't change either.
create function app.check_leave_lock() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (old.status = 'approved' or new.status = 'approved')
     and (old.status is distinct from new.status or old.paid_hours is distinct from new.paid_hours)
     and exists (
       select 1 from public.employments e
       join public.pay_period_locks k on k.company_id = e.company_id and k.unlocked_at is null
       where e.person_id = new.person_id
         and daterange(k.period_start, k.period_end) && daterange(new.start_date, new.end_date, '[]')) then
    raise exception 'period_locked' using errcode = 'P0001';
  end if;
  return new;
end
$$;
create trigger check_leave_lock before update on public.time_off_requests
  for each row execute function app.check_leave_lock();

-- ---------------------------------------------------------------- balances

create table public.leave_ledger (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.accounts on delete cascade,
  person_id uuid not null references public.persons on delete cascade,
  company_id uuid not null references public.companies on delete cascade,
  kind text not null check (kind in ('vacation', 'sick', 'personal')),
  hours numeric(8, 2) not null check (hours between -10000 and 10000),
  source text not null check (source in ('opening', 'accrual', 'grant', 'reset', 'taken', 'adjustment', 'payout')),
  effective_on date not null default current_date,
  time_off_id uuid unique references public.time_off_requests on delete cascade,
  lock_id uuid references public.pay_period_locks on delete cascade,
  note text check (length(note) <= 300),
  created_by uuid references public.persons on delete set null,
  created_at timestamptz not null default now()
);
create index on public.leave_ledger (person_id, company_id, kind);
create trigger fill_account_id before insert or update of account_id on public.leave_ledger
  for each row execute function app.fill_account();
alter table public.leave_ledger enable row level security;
create policy "the person and payroll read balances" on public.leave_ledger for select to authenticated
  using (person_id = (select app.my_person_id()) or app.can_hr(person_id) or app.can_in_company(company_id, 'punches'));

-- The employer a leave counts against: the person's employer (the earliest when several).
create function app.leave_company(p_person_id uuid) returns uuid
language sql stable security definer set search_path = '' as $$
  select company_id from public.employments where person_id = p_person_id
  order by (end_date is null or end_date >= current_date) desc, start_date limit 1
$$;

create function app.province_of_company(p_company_id uuid) returns public.province
language sql stable security definer set search_path = '' as $$
  select province from public.locations where company_id = p_company_id order by created_at limit 1
$$;

-- Vacation pay %: the employment's, else the company's, else the province's by seniority.
create function app.vacation_pct(p_person_id uuid, p_company_id uuid, p_on date) returns numeric
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select e.vacation_pct from public.employments e where e.person_id = p_person_id and e.company_id = p_company_id and e.vacation_pct is not null limit 1),
    (select c.vacation_pct from public.companies c where c.id = p_company_id),
    (select case
       when app.province_of_company(p_company_id) = 'QC' and age(p_on, min(e.start_date)) >= interval '3 years' then 6
       when app.province_of_company(p_company_id) = 'ON' and age(p_on, min(e.start_date)) >= interval '5 years' then 6
       else 4 end
     from public.employments e where e.person_id = p_person_id and e.company_id = p_company_id),
    4)
$$;

-- Approved paid leave comes off the balance; refused or cancelled afterwards, it goes back.
create function app.sync_leave_ledger() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_company uuid;
begin
  if new.status = 'approved' and coalesce(new.paid_hours, 0) > 0 and new.type in ('vacation', 'sick', 'personal') then
    v_company := app.leave_company(new.person_id);
    if v_company is null then return new; end if;
    insert into public.leave_ledger (account_id, person_id, company_id, kind, hours, source, effective_on, time_off_id, created_by)
    values (new.account_id, new.person_id, v_company, new.type::text, -new.paid_hours, 'taken', new.start_date, new.id, new.decided_by)
    on conflict (time_off_id) do update set hours = excluded.hours, kind = excluded.kind, effective_on = excluded.effective_on;
  else
    delete from public.leave_ledger where time_off_id = new.id;
  end if;
  return new;
end
$$;
create trigger sync_leave_ledger after insert or update of status, paid_hours, type on public.time_off_requests
  for each row execute function app.sync_leave_ledger();

-- Leave already approved before today counts too.
insert into public.leave_ledger (account_id, person_id, company_id, kind, hours, source, effective_on, time_off_id, created_by)
select t.account_id, t.person_id, app.leave_company(t.person_id), t.type::text, -t.paid_hours, 'taken', t.start_date, t.id, t.decided_by
from public.time_off_requests t
where t.status = 'approved' and coalesce(t.paid_hours, 0) > 0 and t.type in ('vacation', 'sick', 'personal')
  and app.leave_company(t.person_id) is not null
on conflict (time_off_id) do nothing;

create function app.balances_json(p_person_id uuid) returns jsonb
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
$$;

create function public.my_balances() returns jsonb
language sql stable security definer set search_path = '' as $$
  select app.balances_json(app.my_person_id())
$$;

create function public.person_balances(p_person_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not (app.can_hr(p_person_id) or app.can_for_person(p_person_id, 'punches')) then
    return jsonb_build_object('ok', false, 'reason', 'not_allowed');
  end if;
  return jsonb_build_object('ok', true, 'balances', app.balances_json(p_person_id));
end
$$;

-- Everyone at an employer, with their balances (payroll view).
create function public.company_balances(p_company_id uuid) returns jsonb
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
      and app.can_for_person(p.id, 'punches')));
end
$$;

-- Opening balance, correction or payout (owner, the employer's admins, HR).
create function public.adjust_balance(p_person_id uuid, p_company_id uuid, p_kind text, p_hours numeric, p_source text, p_note text default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not (app.manages_company(p_company_id) or app.can_hr(p_person_id)) then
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
create function public.lock_pay_period(p_company_id uuid, p_period_start date, p_rows jsonb) returns jsonb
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
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then return jsonb_build_object('ok', false, 'reason', 'invalid'); end if;
  if app.period_locked(p_company_id, p_period_start) then return jsonb_build_object('ok', false, 'reason', 'already_locked'); end if;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_person := (v_row ->> 'person_id')::uuid;
    if not exists (select 1 from public.timesheet_approvals a
                   where a.company_id = p_company_id and a.person_id = v_person and a.period_start = p_period_start) then
      v_missing := v_missing || to_jsonb(v_person);
    end if;
  end loop;
  if jsonb_array_length(v_missing) > 0 then return jsonb_build_object('ok', false, 'reason', 'not_approved', 'people', v_missing); end if;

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
end
$$;

-- Unlocking removes the vacation accrued with the lock; it is accrued again at the next lock.
create function public.unlock_pay_period(p_lock_id uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.pay_period_locks;
begin
  select * into v from public.pay_period_locks where id = p_lock_id and unlocked_at is null;
  if v.id is null or not app.manages_company(v.company_id) then return jsonb_build_object('ok', false, 'reason', 'not_allowed'); end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then return jsonb_build_object('ok', false, 'reason', 'reason_required'); end if;
  delete from public.leave_ledger where lock_id = v.id;
  update public.pay_period_locks set unlocked_at = now(), unlocked_by = app.my_person_id(), unlock_reason = btrim(p_reason) where id = v.id;
  return jsonb_build_object('ok', true);
end
$$;

-- ---------------------------------------------------------------- forgotten punches and phone punches respect locks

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
  if app.punch_locked(employment_id, p_location_id, p_at) then
    rejection := jsonb_build_object('accepted', false, 'reason', 'period_locked');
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

-- An automatic punch can't land in a locked period: that person is skipped, the others carry on.
create or replace function app.auto_close_punches() returns integer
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
   begin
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
   exception when others then
    -- e.g. a locked pay period: this person is skipped, the others carry on
    raise warning 'auto_close_punches %: %', v.person_id, sqlerrm;
   end;
  end loop;
  return v_count;
end
$$;

-- ---------------------------------------------------------------- yearly sick days, holidays for next year

create function app.payroll_daily(p_today date default null) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v record;
  v_today date := coalesce(p_today, (now() at time zone 'America/Toronto')::date);
  v_year integer := extract(year from v_today)::int;
  v_left numeric;
  v_grants integer := 0;
  v_days numeric;
begin
  -- Next year's holidays, from December
  if extract(month from v_today) = 12 then
    perform app.seed_holidays(a.id, v_year + 1) from public.accounts a;
  end if;
  -- Sick days of the year: once per person and employer, once they qualify (QC: 3 months of service).
  -- From 2027: balances for 2026 are entered by hand as opening balances.
  if v_year < 2027 then return jsonb_build_object('sick_grants', 0); end if;
  for v in
    select e.person_id, e.company_id, e.account_id, min(e.start_date) as since, c.sick_days_per_year, c.sick_reset_yearly, c.hours_per_day,
           app.province_of_company(e.company_id) as province
    from public.employments e
    join public.companies c on c.id = e.company_id
    join public.persons p on p.id = e.person_id and p.access_revoked_at is null
    where e.end_date is null or e.end_date >= v_today
    group by e.person_id, e.company_id, e.account_id, c.sick_days_per_year, c.sick_reset_yearly, c.hours_per_day
  loop
    v_days := coalesce(v.sick_days_per_year, case v.province when 'QC' then 2 else 0 end);
    continue when v_days <= 0;
    continue when v.province = 'QC' and v.sick_days_per_year is null and v.since > v_today - interval '3 months';
    continue when not app.remind_once('sick-grant-' || v_year || '-' || v.person_id || '-' || v.company_id);
    if v.sick_reset_yearly then
      select coalesce(sum(hours), 0) into v_left from public.leave_ledger
      where person_id = v.person_id and company_id = v.company_id and kind = 'sick';
      if v_left > 0 then
        insert into public.leave_ledger (account_id, person_id, company_id, kind, hours, source, effective_on, note)
        values (v.account_id, v.person_id, v.company_id, 'sick', -v_left, 'reset', make_date(v_year, 1, 1), 'Fin d''année / Year end');
      end if;
    end if;
    insert into public.leave_ledger (account_id, person_id, company_id, kind, hours, source, effective_on, note)
    values (v.account_id, v.person_id, v.company_id, 'sick', round(v_days * v.hours_per_day, 2), 'grant', greatest(make_date(v_year, 1, 1), v_today),
            v_days || ' j / days');
    v_grants := v_grants + 1;
  end loop;
  return jsonb_build_object('sick_grants', v_grants);
end
$$;

do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'payroll-daily') then perform cron.unschedule('payroll-daily'); end if;
  perform cron.schedule('payroll-daily', '25 12 * * *', 'select app.payroll_daily()');
exception when others then
  raise notice 'pg_cron not available (%): run app.payroll_daily() every day another way', sqlerrm;
end
$$;

-- ---------------------------------------------------------------- grants

revoke execute on function app.easter(integer), app.monday_from(date), app.default_holidays(public.province, integer),
  app.seed_holidays(uuid, integer), app.period_locked(uuid, date), app.punch_locked(uuid, uuid, timestamptz),
  app.leave_company(uuid), app.province_of_company(uuid), app.vacation_pct(uuid, uuid, date), app.balances_json(uuid),
  app.payroll_daily(date) from public, anon, authenticated;
grant execute on function app.period_locked(uuid, date) to authenticated;
revoke execute on function public.add_default_holidays(integer), public.my_balances(), public.person_balances(uuid),
  public.company_balances(uuid), public.adjust_balance(uuid, uuid, text, numeric, text, text),
  public.lock_pay_period(uuid, date, jsonb), public.unlock_pay_period(uuid, text) from public, anon;
grant execute on function public.add_default_holidays(integer), public.my_balances(), public.person_balances(uuid),
  public.company_balances(uuid), public.adjust_balance(uuid, uuid, text, numeric, text, text),
  public.lock_pay_period(uuid, date, jsonb), public.unlock_pay_period(uuid, text) to authenticated;
