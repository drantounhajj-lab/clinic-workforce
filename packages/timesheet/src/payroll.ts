/**
 * Payroll for a pay period — pure functions, no I/O.
 *
 * Statutory holiday pay:
 *  - Quebec (LNT s. 62): 1/20 of the wages earned during the 4 complete weeks of pay before the week
 *    of the holiday, overtime excluded.
 *  - Ontario (ESA s. 24): regular wages earned plus vacation pay payable in the 4 work weeks before
 *    the work week of the holiday, divided by 20.
 * With one hourly rate, both come to (regular hours + paid leave hours in those 4 weeks) / 20, so
 * holiday pay is given in hours: payroll multiplies by the rate. Hours worked on the holiday are
 * reported under their own code (payroll applies the premium or gives a substitute day).
 * Working the day before and after is required (unless authorised): a missed scheduled day is flagged,
 * not refused, since a manager must judge the reason.
 */
import { addDays, localDate, type Province } from "@clinic-workforce/rules";
import { buildTimesheets, type PayPeriod, type TimesheetInput, type TimesheetRow, type TsTimeOff } from "./index";

export interface Holiday {
  date: string;
  province: Province;
  nameFr: string;
  nameEn: string;
}

export interface HolidayLine {
  date: string;
  /** Regular + paid leave minutes in the 4 weeks before the holiday's week */
  baseMinutes: number;
  /** Holiday pay, in minutes at the regular rate */
  payMinutes: number;
  /** Minutes worked on the holiday */
  workedMinutes: number;
  /** A scheduled shift the working day before or after was missed (no punch, no approved leave) */
  absentAround: boolean;
}

export interface PayrollRow {
  personId: string;
  companyId: string;
  /** Regular minutes, minus those worked on a holiday */
  regularMinutes: number;
  overtimeMinutes: number;
  holidayWorkedMinutes: number;
  holidayPayMinutes: number;
  /** Paid leave minutes in the period, by type */
  leaveMinutes: Record<string, number>;
  /** Wages (in minutes at the regular rate) that earn vacation pay: everything but vacation pay itself */
  accrualBaseMinutes: number;
  holidays: HolidayLine[];
  timesheet: TimesheetRow | null;
}

export interface PayrollInput extends TimesheetInput {
  /** Punches, shifts and time off must start 5 weeks before the period (36 days to be safe) */
  holidays: Holiday[];
}

const DAY_MS = 86_400_000;
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
const PAID_LEAVE = ["vacation", "sick", "personal", "other"];

/** Paid leave minutes per type falling between `from` (inclusive) and `to` (exclusive), prorated by day. */
export function leaveMinutesBetween(timeOff: TsTimeOff[], personId: string, from: string, to: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of timeOff) {
    if (t.personId !== personId || !t.paidHours || !PAID_LEAVE.includes(t.type)) continue;
    const a = t.startDate > from ? t.startDate : from;
    const lastDay = addDays(to, -1);
    const b = t.endDate < lastDay ? t.endDate : lastDay;
    if (a > b) continue;
    const minutes = Math.round((t.paidHours * 60 * (daysBetween(a, b) + 1)) / (daysBetween(t.startDate, t.endDate) + 1));
    out[t.type] = (out[t.type] ?? 0) + minutes;
  }
  return out;
}

const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);

export function buildPayroll(input: PayrollInput): PayrollRow[] {
  const { period } = input;
  const extStart = addDays(period.start, -35);
  const current = buildTimesheets(input);
  const extended = buildTimesheets({ ...input, period: { start: extStart, end: period.end } });
  const provinceOf = new Map<string, Province>();
  for (const l of input.locations) if (!provinceOf.has(l.companyId)) provinceOf.set(l.companyId, l.province);
  const holidaysIn = (companyId: string) =>
    input.holidays.filter((h) => h.province === provinceOf.get(companyId) && h.date >= period.start && h.date < period.end);
  const empIds = (personId: string, companyId: string) =>
    new Set(input.employments.filter((e) => e.personId === personId && e.companyId === companyId).map((e) => e.id));

  const keys = new Set([...current, ...extended].map((r) => `${r.personId}|${r.companyId}`));
  const rows: PayrollRow[] = [];
  for (const key of keys) {
    const [personId, companyId] = key.split("|");
    const cur = current.find((r) => r.personId === personId && r.companyId === companyId) ?? null;
    const ext = extended.find((r) => r.personId === personId && r.companyId === companyId);
    const defaultCompany = input.employments.find(e => e.personId === personId)?.companyId;
    const timeOff = (input.timeOff ?? []).filter(t => t.personId === personId && (t.companyId ?? defaultCompany) === companyId);
    const leave = { ...cur?.timeOffMinutes };
    const holidays: HolidayLine[] = [];
    for (const h of holidaysIn(companyId)) {
      const week = Math.floor(daysBetween(extStart, h.date) / 7);
      let base = 0;
      for (let w = week - 4; w < week; w++) {
        const ws = addDays(extStart, w * 7);
        base += ext?.weeks[w]?.regularMinutes ?? 0;
        base += sum(leaveMinutesBetween(timeOff, personId, ws, addDays(ws, 7)));
      }
      const worked = (cur?.entries ?? []).filter((e) => e.date === h.date).reduce((a, e) => a + e.paidMinutes, 0);
      holidays.push({ date: h.date, baseMinutes: base, payMinutes: Math.round(base / 20), workedMinutes: worked, absentAround: missedAround({ ...input, timeOff }, personId, empIds(personId, companyId), h.date, ext) });
    }
    const holidayPay = holidays.reduce((a, h) => a + h.payMinutes, 0);
    const holidayWorked = holidays.reduce((a, h) => a + h.workedMinutes, 0);
    if (!cur && holidayPay === 0 && sum(leave) === 0) continue;
    const regular = Math.max(0, (cur?.regularMinutes ?? 0) - holidayWorked);
    const overtime = cur?.overtimeMinutes ?? 0;
    const accrualBase =
      regular + holidayWorked + Math.round(overtime * 1.5) + holidayPay + Object.entries(leave).filter(([k]) => k !== "vacation").reduce((a, [, v]) => a + v, 0);
    rows.push({
      personId,
      companyId,
      regularMinutes: regular,
      overtimeMinutes: overtime,
      holidayWorkedMinutes: holidayWorked,
      holidayPayMinutes: holidayPay,
      leaveMinutes: leave,
      accrualBaseMinutes: accrualBase,
      holidays,
      timesheet: cur,
    });
  }
  return rows;
}

/** The last scheduled day before and the first after the holiday (within 7 days): worked or on approved leave? */
function missedAround(input: PayrollInput, personId: string, employmentIds: Set<string>, date: string, ext: TimesheetRow | undefined): boolean {
  const localDay = (d: Date) => localDate(d, input.timezone);
  const shiftDays = [...new Set(input.shifts.filter((s) => s.employmentId && employmentIds.has(s.employmentId)).map((s) => localDay(s.startsAt)))].sort();
  const before = shiftDays.filter((d) => d < date && d >= addDays(date, -7)).at(-1);
  const after = shiftDays.find((d) => d > date && d <= addDays(date, 7));
  const worked = new Set((ext?.entries ?? []).filter((e) => e.paidMinutes > 0 || e.inAt).map((e) => e.date));
  const onLeave = (d: string) => (input.timeOff ?? []).some((t) => t.personId === personId && t.startDate <= d && t.endDate >= d);
  const today = localDay(input.now);
  return [before, after].some((d) => d !== undefined && d < today && !worked.has(d) && !onLeave(d));
}

// ---------------------------------------------------------------- the payroll file

export const PAY_CODE_KEYS = ["regular", "overtime", "holiday_pay", "holiday_worked", "vacation", "sick", "personal", "other"] as const;
export type PayCodeKey = (typeof PAY_CODE_KEYS)[number];

export const DEFAULT_PAY_CODES: Record<PayCodeKey, string> = {
  regular: "REG",
  overtime: "OT",
  holiday_pay: "STAT",
  holiday_worked: "STATW",
  vacation: "VAC",
  sick: "SICK",
  personal: "PERS",
  other: "OTHER",
};

export interface ExportSettings {
  layout: "lines" | "columns";
  delimiter: "," | ";" | "tab";
  decimal: "." | ",";
  header: boolean;
}

export const DEFAULT_EXPORT: ExportSettings = { layout: "lines", delimiter: ",", decimal: ".", header: true };

export interface ExportPerson {
  payrollNumber: string;
  name: string;
  row: PayrollRow;
}

/** Minutes per pay code for one person. */
export function payLines(row: PayrollRow): Record<PayCodeKey, number> {
  const l = row.leaveMinutes;
  return {
    regular: row.regularMinutes,
    overtime: row.overtimeMinutes,
    holiday_pay: row.holidayPayMinutes,
    holiday_worked: row.holidayWorkedMinutes,
    vacation: l.vacation ?? 0,
    sick: l.sick ?? 0,
    personal: l.personal ?? 0,
    other: l.other ?? 0,
  };
}

/** CSV for the payroll software: one line per person and code ("lines") or one line per person ("columns"). */
export function payrollCsv(people: ExportPerson[], codes: Partial<Record<PayCodeKey, string>>, settings: Partial<ExportSettings> = {}): string {
  const s = { ...DEFAULT_EXPORT, ...settings };
  const sep = s.delimiter === "tab" ? "\t" : s.delimiter;
  const code = (k: PayCodeKey) => (codes[k] ?? "").trim() || DEFAULT_PAY_CODES[k];
  const hours = (minutes: number) => {
    const v = (Math.round((minutes / 60) * 100) / 100).toFixed(2);
    return cell(s.decimal === "," ? v.replace(".", ",") : v);
  };
  const cell = (v: string) => (v.includes(sep) || v.includes('"') || /[\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const out: string[] = [];
  const sorted = [...people].sort((a, b) => a.name.localeCompare(b.name));
  if (s.layout === "lines") {
    if (s.header) out.push(["employee_number", "name", "code", "hours"].join(sep));
    for (const p of sorted) {
      const lines = payLines(p.row);
      for (const k of PAY_CODE_KEYS) if (lines[k] > 0) out.push([cell(p.payrollNumber), cell(p.name), cell(code(k)), hours(lines[k])].join(sep));
    }
  } else {
    if (s.header) out.push(["employee_number", "name", ...PAY_CODE_KEYS.map((k) => cell(code(k)))].join(sep));
    for (const p of sorted) {
      const lines = payLines(p.row);
      out.push([cell(p.payrollNumber), cell(p.name), ...PAY_CODE_KEYS.map((k) => hours(lines[k]))].join(sep));
    }
  }
  return out.join("\r\n") + "\r\n";
}

export type { PayPeriod };
