import { payrollPages } from "../payrollPages";
import { useEscape } from "../useEscape";
import { addDays, localDate, zonedToUtc } from "@clinic-workforce/rules";
import { buildPayroll, type Holiday, type PayrollRow, payrollCsv, recentPayPeriods, type TimesheetRow, toHours } from "@clinic-workforce/timesheet";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { downloadBlob, exportTimesheetWorkbook } from "../excel";
import { formatDate, friendly } from "../i18n";
import { personName, useSession } from "../session";
import { type HolidayRow, must, type PayPeriodLock, type Punch, type Shift, supabase, type TimeOffRequest, type TimesheetApproval } from "../supabase";
import { usePayrollText } from "../payrollI18n";
import { Balances, Holidays } from "./Payroll";

const ALL = "__all__";

export function Timesheets() {
  const { t, lang, data, locationsWith, managesCompany } = useSession();
  const pt = usePayrollText();
  const [tab, setTab] = useState<"hours" | "balances" | "holidays">("hours");
  const [holidays, setHolidays] = useState<HolidayRow[]>([]);
  const [lock, setLock] = useState<PayPeriodLock | null>(null);
  const payrollLocations = locationsWith("punches");
  const companies = (data?.companies ?? []).filter((c) => payrollLocations.some((l) => l.company_id === c.id));
  const [companyId, setCompanyId] = useState<string>(companies[0]?.id ?? ALL);
  const ref = companies.find((c) => c.id === companyId) ?? companies[0];
  const periods = useMemo(
    () => (ref ? recentPayPeriods(ref.pay_period_anchor, ref.pay_frequency, localDate(new Date(), payrollLocations.find(l => l.company_id === ref.id)?.timezone ?? "America/Toronto"), 10) : []),
    [ref],
  );
  const [periodStart, setPeriodStart] = useState<string>("");
  const period = periods.find((p) => p.start === periodStart) ?? periods[1] ?? periods[0];
  const [punches, setPunches] = useState<Punch[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [timeOff, setTimeOff] = useState<(TimeOffRequest & { employer?: string })[]>([]);
  const [approvals, setApprovals] = useState<TimesheetApproval[]>([]);
  const [pendingCorrections, setPendingCorrections] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<{ personId: string; locationId: string; kind: "in" | "out"; date: string; time: string; note: string } | null>(null);
  useEscape(adding ? () => setAdding(null) : null);

  const scopeCompanies = companyId === ALL ? companies : companies.filter((c) => c.id === companyId);
  const scopeLocations = payrollLocations.filter((l) => scopeCompanies.some((c) => c.id === l.company_id));
  const tz = scopeLocations[0]?.timezone ?? "America/Toronto";

  const request = useRef(0);
  const [loaded, setLoaded] = useState("");
  const scopeKey = JSON.stringify([companyId, period?.start, period?.end, scopeLocations.map(l => l.id).sort()]);
  const ready = loaded === scopeKey;
  // Same rule as app.leave_company: a current employment first, then the earliest.
  const leaveCompany = (personId: string) => {
    const today = localDate(new Date(), tz);
    const current = (e: { end_date: string | null }) => Number(!e.end_date || e.end_date >= today);
    return (data?.employments ?? [])
      .filter((e) => e.person_id === personId)
      .sort((a, b) => current(b) - current(a) || a.start_date.localeCompare(b.start_date))[0]?.company_id;
  };
  const load = useCallback(async () => {
    const sequence = ++request.current;
    setLoaded("");
    setLock(null);
    if (!period || scopeLocations.length === 0) return;
    setError("");
    try {
      const locIds = scopeLocations.map((l) => l.id);
      // 5 weeks before the period too: holiday pay looks at the 4 weeks before the holiday's week
      const from = zonedToUtc(addDays(period.start, -36), "00:00", tz).toISOString();
      const to = zonedToUtc(addDays(period.end, 1), "00:00", tz).toISOString();
      const [pun, scheduled, a, c, h, k] = await Promise.all([
        payrollPages<Punch>((start, end) => supabase.from("punches").select("id,person_id,employment_id,location_id,kind,method,occurred_at,distance_m,flags", { count: "exact" }).in("location_id", locIds).gte("occurred_at", from).lt("occurred_at", to).order("occurred_at").order("id").range(start, end), pt.incomplete),
        payrollPages<Shift>((start, end) => supabase.from("shifts").select("*", { count: "exact" }).in("location_id", locIds).gte("starts_at", from).lt("starts_at", to).order("starts_at").order("id").range(start, end), pt.incomplete),
        supabase.from("timesheet_approvals").select("*").eq("period_start", period.start).in("company_id", scopeCompanies.map((x) => x.id)),
        supabase.from("punch_corrections").select("id", { count: "exact", head: true }).in("location_id", locIds).eq("status", "pending"),
        supabase.from("holidays").select("*").gte("date", period.start).lt("date", period.end),
        supabase.from("pay_period_locks").select("*").eq("period_start", period.start).in("company_id", scopeCompanies.map((x) => x.id)).is("unlocked_at", null),
      ]);
      if (c.error || c.count === null) throw new Error(pt.incomplete);
      const approved = must(a) as TimesheetApproval[];
      const stats = must(h) as HolidayRow[];
      const locks = must(k) as PayPeriodLock[];
      let leave: (TimeOffRequest & { employer?: string })[] = [];
      const people = [...new Set([...pun.map((x) => x.person_id), ...(data?.employments ?? []).filter((e) => scopeCompanies.some((co) => co.id === e.company_id)).map((e) => e.person_id)])];
      if (people.length) {
        const off = await supabase
          .from("time_off_requests")
          .select("*,leave_ledger(company_id)", { count: "exact" })
          .in("person_id", people)
          .eq("status", "approved")
          .lte("start_date", addDays(period.end, -1))
          .gte("end_date", addDays(period.start, -36));
        const list = must(off) as (TimeOffRequest & { leave_ledger: {company_id:string} | null })[];
        if (off.count !== list.length) throw new Error(pt.incomplete);
        // Paid vacation, sick and personal leave is charged to one employer in the leave ledger.
        // A ledger line we can't see belongs to an employer outside this view: leave it out here.
        leave = list
          .filter((o) => !(o.paid_hours && !o.leave_ledger && ["vacation", "sick", "personal"].includes(o.type)))
          .map((o) => ({ ...o, employer: o.leave_ledger?.company_id ?? leaveCompany(o.person_id) }));
      }
      if (sequence !== request.current) return;
      setPunches(pun);
      setShifts(scheduled);
      setApprovals(approved);
      setPendingCorrections(c.count);
      setHolidays(stats);
      setLock(locks[0] ?? null);
      setTimeOff(leave);
      setLoaded(scopeKey);
    } catch (e) {
      if (sequence === request.current) setError(e instanceof Error && e.message === pt.incomplete ? e.message : friendly(e, t));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, data]);

  useEffect(() => {
    load();
  }, [load]);

  const rows: PayrollRow[] = useMemo(() => {
    if (!ready || !data || !period) return [];
    return buildPayroll({
      period,
      timezone: tz,
      locations: data.locations.map((l) => ({ id: l.id, companyId: l.company_id, province: l.province, timezone: l.timezone })),
      employments: data.employments.map((e) => ({ id: e.id, personId: e.person_id, companyId: e.company_id })),
      punches: punches.map((p) => ({
        id: p.id,
        personId: p.person_id,
        employmentId: p.employment_id,
        locationId: p.location_id,
        kind: p.kind,
        occurredAt: new Date(p.occurred_at),
        method: p.method,
        flags: p.flags,
      })),
      shifts: shifts.map((s) => ({
        id: s.id,
        employmentId: s.employment_id,
        locationId: s.location_id,
        startsAt: new Date(s.starts_at),
        endsAt: new Date(s.ends_at),
        unpaidBreakMinutes: s.unpaid_break_minutes,
      })),
      timeOff: timeOff.map((o) => ({ companyId: o.employer, personId: o.person_id, type: o.type, startDate: o.start_date, endDate: o.end_date, paidHours: o.paid_hours })),
      holidays: holidays.map((h): Holiday => ({ date: h.date, province: h.province, nameFr: h.name_fr, nameEn: h.name_en })),
      now: new Date(),
    }).filter((r) => scopeCompanies.some((c) => c.id === r.companyId));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, data, period?.start, punches, shifts, timeOff, holidays, companyId]);

  if (!data) return null;
  if (companies.length === 0 || !period) return <p className="card">{t.noClinics}</p>;

  const companyName = (id: string) => data.companies.find((c) => c.id === id)?.legal_name ?? "";
  const tsOf = (r: PayrollRow): TimesheetRow =>
    r.timesheet ?? { personId: r.personId, companyId: r.companyId, entries: [], weeks: [], paidMinutes: 0, regularMinutes: 0, overtimeMinutes: 0, timeOffMinutes: r.leaveMinutes, issues: [] };
  const payrollNumber = (r: { personId: string; companyId: string }) => data.employments.find((e) => e.person_id === r.personId && e.company_id === r.companyId)?.payroll_number ?? "";
  const approvalOf = (r: PayrollRow) => approvals.find((a) => a.person_id === r.personId && a.company_id === r.companyId);
  const approvalState = (r: PayrollRow): "approved" | "changed" | "no" => {
    const a = approvalOf(r);
    if (!a) return "no";
    return a.regular_minutes === tsOf(r).regularMinutes && a.overtime_minutes === tsOf(r).overtimeMinutes ? "approved" : "changed";
  };
  const clinicName = (id: string) => data.locations.find((l) => l.id === id)?.name ?? "";
  const timezoneOf = (id: string) => data.locations.find((l) => l.id === id)?.timezone ?? tz;
  const timeOffHours = (r: PayrollRow) => toHours(Object.values(r.leaveMinutes).reduce((a, b) => a + b, 0));
  const time = (d: Date | null, locId: string) =>
    d ? new Intl.DateTimeFormat("en-CA", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: timezoneOf(locId) }).format(d) : "—";
  const lastDay = addDays(period.end, -1);
  const label = (p: { start: string; end: string }) =>
    `${formatDate(p.start, lang, { month: "short", day: "numeric" })} – ${formatDate(addDays(p.end, -1), lang, { month: "short", day: "numeric", year: "numeric" })}`;

  async function approve(r: PayrollRow, on: boolean, reload = true) {
    setError("");
    try {
      const existing = approvalOf(r);
      if (existing) must(await supabase.from("timesheet_approvals").delete().eq("id", existing.id));
      if (on) {
        must(
          await supabase.from("timesheet_approvals").insert({
            company_id: r.companyId,
            person_id: r.personId,
            period_start: period!.start,
            period_end: period!.end,
            regular_minutes: tsOf(r).regularMinutes,
            overtime_minutes: tsOf(r).overtimeMinutes,
            approved_by: data!.me.id,
          }),
        );
      }
      if (reload) await load();
      return "";
    } catch (e) {
      const message = friendly(e, t);
      setError(message);
      return message;
    }
  }

  const needsReview = (r: PayrollRow) => tsOf(r).entries.some(e =>
    e.issue !== null || e.notes.some(note => ["planned_break","auto_out","auto_lunch_end","auto_break_end"].includes(note)));
  async function approveAll() {
    // One reload at the end, not one per person; stop at the first error
    let failed = "";
    for (const r of rows.filter((x) => approvalState(x) !== "approved" && !needsReview(x))) {
      failed = await approve(r, true, false);
      if (failed) break;
    }
    await load();
    if (failed) setError(failed);
    else setNotice(t.saved);
  }

  async function exportExcel() {
    const unapproved = rows.filter((r) => approvalState(r) !== "approved").length;
    const problems = rows.filter(needsReview).length;
    if ((unapproved || problems || pendingCorrections) && !window.confirm(t.exportWarning(unapproved, problems, pendingCorrections))) return;
    setBusy(true);
    try {
      const blob = await exportTimesheetWorkbook({
        lang,
        periodStart: period!.start,
        periodEnd: period!.end,
        pendingCorrections,
        rows: rows.map((r) => ({
          companyName: companyName(r.companyId),
          employeeName: personName(data!.persons.find((p) => p.id === r.personId)),
          payrollNumber: payrollNumber(r),
          row: tsOf(r),
          approved: approvalState(r),
          clinicName,
          timezoneOf,
        })),
      });
      const scope = companyId === ALL ? "toutes" : companyName(companyId).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
      downloadBlob(blob, `${t.timesheetFile}-${scope}-${period!.start}_${lastDay}.xlsx`);
    } catch (e) {
      setError(friendly(e, t));
    } finally {
      setBusy(false);
    }
  }

  const single = companyId !== ALL ? companies.find((c) => c.id === companyId) : companies.length === 1 ? companies[0] : undefined;
  const periodOver = period.end <= localDate(new Date(), tz);

  function payrollFile() {
    if (!single || !ready) return setError(pt.pickCompany);
    const problems = rows.filter(needsReview).length;
    if ((toApprove || problems || pendingCorrections) && !window.confirm(t.exportWarning(toApprove, problems, pendingCorrections))) return;
    const csv = payrollCsv(
      rows.filter((r) => r.companyId === single.id).map((r) => ({ payrollNumber: payrollNumber(r), name: personName(data!.persons.find((x) => x.id === r.personId)), row: r })),
      single.pay_codes ?? {},
      single.payroll_export ?? {},
    );
    const scope = single.legal_name.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
    downloadBlob(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }), `paie-${scope}-${period!.start}_${lastDay}.csv`);
  }

  async function lockPeriod() {
    if (!single || !window.confirm(pt.lockConfirm)) return;
    setError("");
    const mine = rows.filter((r) => r.companyId === single.id);
    const { data: res, error: err } = await supabase.rpc("lock_pay_period", {
      p_company_id: single.id,
      p_period_start: period!.start,
      p_rows: mine.map((r) => ({
        person_id: r.personId,
        regular_minutes: r.regularMinutes,
        overtime_minutes: r.overtimeMinutes,
        holiday_pay_minutes: r.holidayPayMinutes,
        holiday_worked_minutes: r.holidayWorkedMinutes,
        leave_minutes: r.leaveMinutes,
        accrual_base_minutes: r.accrualBaseMinutes,
      })),
    });
    if (err) setError(friendly(err, t));
    else if (!res?.ok) setError(pt.lockErrors[res?.reason] ?? String(res?.reason));
    else await load();
  }

  async function unlockPeriod() {
    if (!lock) return;
    const reason = window.prompt(pt.unlockReason);
    if (!reason) return;
    const { data: res, error: err } = await supabase.rpc("unlock_pay_period", { p_lock_id: lock.id, p_reason: reason });
    if (err) setError(friendly(err, t));
    else if (!res?.ok) setError(pt.lockErrors[res?.reason] ?? String(res?.reason));
    else await load();
  }

  async function addPunch() {
    if (!adding) return;
    const { data: res, error: err } = await supabase.rpc("manager_add_punch", {
      p_person_id: adding.personId,
      p_location_id: adding.locationId,
      p_kind: adding.kind,
      p_occurred_at: zonedToUtc(adding.date, adding.time, timezoneOf(adding.locationId)).toISOString(),
      p_note: adding.note,
    });
    if (err) setError(friendly(err, t));
    else if (!res?.ok) setError(t.punchErrors[res?.reason] ?? String(res?.reason));
    else {
      setAdding(null);
      await load();
    }
  }

  const totals = rows.reduce(
    (a, r) => ({ regular: a.regular + r.regularMinutes, overtime: a.overtime + r.overtimeMinutes, holidayPay: a.holidayPay + r.holidayPayMinutes, holidayWorked: a.holidayWorked + r.holidayWorkedMinutes }),
    { regular: 0, overtime: 0, holidayPay: 0, holidayWorked: 0 },
  );
  const hasHolidays = rows.some((r) => r.holidays.length > 0);
  const holidayNames = [...new Set(holidays.filter((h) => scopeLocations.some((l) => l.province === h.province)).map((h) => `${lang === "fr" ? h.name_fr : h.name_en} (${formatDate(h.date, lang, { day: "numeric", month: "short" })})`))];
  const absent = rows.filter((r) => r.holidays.some((h) => h.absentAround)).map((r) => personName(data.persons.find((p) => p.id === r.personId)));
  const toApprove = rows.filter((r) => (!single || r.companyId === single.id) && approvalState(r) !== "approved").length;
  const lockedBy = lock ? personName(data.persons.find((p) => p.id === lock.locked_by)) : "";
  const cols = 8 + (hasHolidays ? 2 : 0);
  const sorted = [...rows].sort((a, b) => companyName(a.companyId).localeCompare(companyName(b.companyId)) || personName(data.persons.find((p) => p.id === a.personId)).localeCompare(personName(data.persons.find((p) => p.id === b.personId))));

  return (
    <div className="stack-lg">
      <div className="segmented wrap" role="tablist">
        {(["hours", "balances", "holidays"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {pt.tabs[k]}
          </button>
        ))}
      </div>
      {tab === "holidays" && <Holidays />}
      {tab === "balances" && (
        <>
          {companies.length > 1 && (
            <section className="controls card">
              <label className="field" htmlFor="bal-company">
                <span>{t.company}</span>
                <select id="bal-company" value={single?.id ?? companies[0].id} onChange={(e) => setCompanyId(e.target.value)}>
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.legal_name}
                    </option>
                  ))}
                </select>
              </label>
            </section>
          )}
          <Balances key={single?.id ?? companies[0].id} companyId={single?.id ?? companies[0].id} />
        </>
      )}
      {tab === "hours" && (
      <>
      <section className="controls card">
        <label className="field" htmlFor="ts-company">
          <span>{t.company}</span>
          <select id="ts-company" value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
            {companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.legal_name}
              </option>
            ))}
            {companies.length > 1 && <option value={ALL}>{t.allCompanies}</option>}
          </select>
        </label>
        <label className="field" htmlFor="ts-period">
          <span>{t.payPeriod}</span>
          <select id="ts-period" value={period.start} onChange={(e) => setPeriodStart(e.target.value)}>
            {periods.map((p, i) => (
              <option key={p.start} value={p.start}>
                {label(p)}
                {i === 0 ? ` (${t.current})` : ""}
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          <button type="button" onClick={approveAll}>
            {t.approveAllClean}
          </button>
          <button type="button" onClick={exportExcel} disabled={busy || !ready}>
            {busy ? t.loading : t.exportExcel}
          </button>
          <button type="button" className="primary" onClick={payrollFile} disabled={!single || !ready || rows.length === 0} title={single ? undefined : pt.pickCompany}>
            {pt.payrollFile}
          </button>
          {single && !lock && managesCompany(single.id) && periodOver && (
            <button type="button" onClick={lockPeriod} disabled={!ready || !rows.length || toApprove > 0} title={toApprove > 0 ? pt.needApproval(toApprove) : undefined}>
              🔒 {pt.lock}
            </button>
          )}
        </div>
      </section>
      {lock && (
        <p className="notice">
          🔒 {pt.locked(lockedBy, new Date(lock.locked_at).toLocaleString(lang === "fr" ? "fr-CA" : "en-CA"))}{" "}
          {single && managesCompany(single.id) && (
            <button type="button" className="link" onClick={unlockPeriod}>
              {pt.unlock}
            </button>
          )}
        </p>
      )}
      {holidayNames.length > 0 && <p className="notice">{pt.holidaysInPeriod(holidayNames.join(", "))}</p>}
      {absent.length > 0 && <p className="notice warn-text">{pt.absentAround(absent.join(", "))}</p>}

      {(error || notice) && <p className={error ? "error" : "notice"}>{error || notice}</p>}
      {rows.some(needsReview) && <p className="notice warn-text">{lang === "fr" ? "À vérifier individuellement avant approbation" : "Review individually before approval"} — {rows.filter(needsReview).map(r=>personName(data.persons.find(p=>p.id===r.personId))).join(", ")}</p>}
      {pendingCorrections > 0 && (
        <p className="notice">
          {t.pendingCorrectionsBanner(pendingCorrections)} <a href="#requests">{t.nav.requests}</a>
        </p>
      )}

      <section className="card table-wrap">
        <table className="table">
          <thead>
            <tr>
              {companyId === ALL && <th>{t.company}</th>}
              <th>{t.employee}</th>
              <th>{t.payrollNumber}</th>
              <th className="num">{t.regularHours}</th>
              <th className="num">{t.overtimeHours}</th>
              <th className="num">{t.timeOffHours}</th>
              {hasHolidays && <th className="num">{pt.holidayPay}</th>}
              {hasHolidays && <th className="num">{pt.holidayWorked}</th>}
              <th>{t.problems}</th>
              <th>{t.approval}</th>
            </tr>
          </thead>
          <tbody>
            {sorted.length === 0 && (
              <tr>
                <td colSpan={cols} className="muted">
                  {t.noPunchesPeriod}
                </td>
              </tr>
            )}
            {sorted.map((r) => {
              const key = `${r.personId}|${r.companyId}`;
              const state = approvalState(r);
              const ts = tsOf(r);
              return (
                <Fragment key={key}>
                  <tr className={ts.issues.length ? "warn-row" : ""}>
                    {companyId === ALL && <td className="small">{companyName(r.companyId)}</td>}
                    <td>
                      <button type="button" className="link" onClick={() => setOpen(open === key ? null : key)} aria-expanded={open === key}>
                        {personName(data.persons.find((p) => p.id === r.personId))}
                      </button>
                    </td>
                    <td className="small">{payrollNumber(r) || <span className="warn-text">{t.missingPayroll}</span>}</td>
                    <td className="num mono">{toHours(r.regularMinutes).toFixed(2)}</td>
                    <td className="num mono">{toHours(r.overtimeMinutes).toFixed(2)}</td>
                    <td className="num mono">{timeOffHours(r).toFixed(2)}</td>
                    {hasHolidays && <td className="num mono">{toHours(r.holidayPayMinutes).toFixed(2)}</td>}
                    {hasHolidays && <td className="num mono">{toHours(r.holidayWorkedMinutes).toFixed(2)}</td>}
                    <td className="small">
                      {ts.issues.length === 0 ? <span className="ok-text">—</span> : <span className="warn-text">{t.issueCount(ts.issues.length)}</span>}
                    </td>
                    <td>
                      {state === "approved" ? (
                        <button type="button" className="pill ok" onClick={() => approve(r, false)} title={t.withdrawApproval} disabled={!!lock}>
                          {t.approvedLabel}
                        </button>
                      ) : (
                        <button type="button" onClick={() => approve(r, true)} disabled={!!lock}>
                          {state === "changed" ? t.reapprove : t.approve}
                        </button>
                      )}
                    </td>
                  </tr>
                  {open === key && (
                    <tr>
                      <td colSpan={cols}>
                        <table className="table inner">
                          <thead>
                            <tr>
                              <th>{t.day}</th>
                              <th>{t.clinic}</th>
                              <th>{t.in}</th>
                              <th>{t.out}</th>
                              <th className="num">{t.breakMin}</th>
                              <th className="num">{t.hoursLabel}</th>
                              <th>{t.notesLabel}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {ts.entries.map((e, i) => (
                              <tr key={i} className={e.issue && e.issue !== "in_progress" ? "warn-row" : ""}>
                                <td>{formatDate(e.date, lang, { weekday: "short", day: "numeric", month: "short" })}</td>
                                <td>{clinicName(e.locationId)}</td>
                                <td className="mono">{time(e.inAt, e.locationId)}</td>
                                <td className="mono">{time(e.outAt, e.locationId)}</td>
                                <td className="num mono" title={e.breakSource === "punched" ? t.breakPunched : e.breakSource === "scheduled" ? t.breakPlanned : undefined}>
                                  {e.breakMinutes || ""}
                                  {e.breakSource === "punched" ? " ⏱" : ""}
                                </td>
                                <td className="num mono">{toHours(e.paidMinutes).toFixed(2)}</td>
                                <td className="small">
                                  {e.issue && <strong className="warn-text">{t.entryIssues[e.issue]} </strong>}
                                  {e.notes.map((n) => t.entryNotes[n] ?? n).join(", ")}
                                  {(e.issue === "missing_out" || e.issue === "missing_in") && (
                                    <button
                                      type="button"
                                      className="link"
                                      onClick={() =>
                                        setAdding({
                                          personId: r.personId,
                                          locationId: e.locationId,
                                          kind: e.issue === "missing_out" ? "out" : "in",
                                          date: e.date,
                                          time: e.issue === "missing_out" ? "17:00" : "09:00",
                                          note: "",
                                        })
                                      }
                                    >
                                      {" "}
                                      {e.issue === "missing_out" ? t.addOut : t.addIn}
                                    </button>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        {ts.weeks.length > 1 && (
                          <p className="muted small">
                            {ts.weeks.map((w) => `${t.weekOfShort(formatDate(w.start, lang, { day: "numeric", month: "short" }))} : ${toHours(w.paidMinutes).toFixed(2)} h`).join(" · ")}
                          </p>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          {sorted.length > 0 && (
            <tfoot>
              <tr>
                {companyId === ALL && <td />}
                <td>
                  <strong>{t.total}</strong>
                </td>
                <td />
                <td className="num mono">
                  <strong>{toHours(totals.regular).toFixed(2)}</strong>
                </td>
                <td className="num mono">
                  <strong>{toHours(totals.overtime).toFixed(2)}</strong>
                </td>
                <td />
                {hasHolidays && (
                  <td className="num mono">
                    <strong>{toHours(totals.holidayPay).toFixed(2)}</strong>
                  </td>
                )}
                {hasHolidays && (
                  <td className="num mono">
                    <strong>{toHours(totals.holidayWorked).toFixed(2)}</strong>
                  </td>
                )}
                <td colSpan={2} />
              </tr>
            </tfoot>
          )}
        </table>
        <p className="muted small pad">{t.timesheetHint}</p>
      </section>
      </>
      )}

      {adding && (
        <div className="overlay" onClick={() => setAdding(null)}>
          <form
            className="dialog"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              addPunch();
            }}
          >
            <h2>{adding.kind === "out" ? t.addOut : t.addIn}</h2>
            <p className="muted">
              {personName(data.persons.find((p) => p.id === adding.personId))} · {clinicName(adding.locationId)}
            </p>
            <div className="grid2">
              <label className="field" htmlFor="ap-date">
                <span>{t.day}</span>
                <input id="ap-date" type="date" value={adding.date} onChange={(e) => setAdding({ ...adding, date: e.target.value })} required />
              </label>
              <label className="field" htmlFor="ap-time">
                <span>{t.timeLabel}</span>
                <input id="ap-time" type="time" value={adding.time} onChange={(e) => setAdding({ ...adding, time: e.target.value })} required />
              </label>
            </div>
            <label className="field" htmlFor="ap-note">
              <span>{t.reason}</span>
              <input id="ap-note" value={adding.note} onChange={(e) => setAdding({ ...adding, note: e.target.value })} required minLength={3} maxLength={500} />
            </label>
            <div className="row">
              <span className="spacer" />
              <button type="button" onClick={() => setAdding(null)}>
                {t.cancel}
              </button>
              <button type="submit" className="primary">
                {t.save}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
