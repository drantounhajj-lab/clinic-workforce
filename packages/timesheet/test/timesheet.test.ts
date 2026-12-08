import { zonedToUtc } from "@clinic-workforce/rules";
import { describe, expect, it } from "vitest";
import { aggregateAppointments, buildPayroll, buildTimesheets, guessActivityColumns, type Holiday, payPeriodFor, type PayrollRow, parseMinutes, parseMoney, payrollCsv, recentPayPeriods, type TimesheetInput, type TsPunch, type TsShift, toHours } from "../src";

const TZ = "America/Toronto";
const at = (date: string, time: string) => zonedToUtc(date, time, TZ);
let n = 0;
const punch = (kind: TsPunch["kind"], date: string, time: string, extra: Partial<TsPunch> = {}): TsPunch => ({
  id: `p${++n}`,
  personId: "marie",
  employmentId: "marie-qc",
  locationId: "gatineau",
  kind,
  occurredAt: at(date, time),
  method: "phone_geofence",
  flags: [],
  ...extra,
});
const shift = (date: string, start: string, end: string, breakMin = 30, endDate = date): TsShift => ({
  id: `s${++n}`,
  employmentId: "marie-qc",
  locationId: "gatineau",
  startsAt: at(date, start),
  endsAt: at(endDate, end),
  unpaidBreakMinutes: breakMin,
});

const base = (punches: TsPunch[], shifts: TsShift[] = [], extra: Partial<TimesheetInput> = {}): TimesheetInput => ({
  period: { start: "2027-01-03", end: "2027-01-17" }, // two weeks, Sunday to Saturday
  timezone: TZ,
  locations: [
    { id: "gatineau", companyId: "co-qc", province: "QC", timezone: TZ },
    { id: "ottawa", companyId: "co-on", province: "ON", timezone: TZ },
  ],
  employments: [
    { id: "marie-qc", personId: "marie", companyId: "co-qc" },
    { id: "marie-on", personId: "marie", companyId: "co-on" },
  ],
  punches,
  shifts,
  now: at("2027-01-20", "12:00"),
  ...extra,
});

describe("pay periods", () => {
  it("finds the biweekly period containing a date from any anchor", () => {
    expect(payPeriodFor("2026-01-04", "biweekly", "2027-01-05")).toEqual({ start: "2027-01-03", end: "2027-01-17" });
    expect(payPeriodFor("2026-01-04", "weekly", "2027-01-05")).toEqual({ start: "2027-01-03", end: "2027-01-10" });
    expect(payPeriodFor("2027-06-06", "biweekly", "2027-01-05")).toEqual({ start: "2027-01-03", end: "2027-01-17" });
    expect(recentPayPeriods("2026-01-04", "biweekly", "2027-01-05", 2).map((p) => p.start)).toEqual(["2027-01-03", "2026-12-20"]);
  });
});

describe("buildTimesheets", () => {
  it("pairs in/out and deducts the scheduled unpaid break once", () => {
    const [row] = buildTimesheets(base([punch("in", "2027-01-04", "08:58"), punch("out", "2027-01-04", "17:02")], [shift("2027-01-04", "09:00", "17:00")]));
    expect(row.entries).toHaveLength(1);
    expect(row.entries[0]).toMatchObject({ minutes: 484, breakMinutes: 30, paidMinutes: 454, issue: null });
    expect(row.regularMinutes).toBe(454);
  });

  it("uses punched breaks instead of the planned one", () => {
    const [row] = buildTimesheets(
      base(
        [
          punch("in", "2027-01-05", "09:00"),
          punch("break_start", "2027-01-05", "12:00"),
          punch("break_end", "2027-01-05", "12:45"),
          punch("break_start", "2027-01-05", "15:00"),
          punch("break_end", "2027-01-05", "15:10"),
          punch("out", "2027-01-05", "17:00"),
        ],
        [shift("2027-01-05", "09:00", "17:00", 30)],
      ),
    );
    expect(row.entries).toHaveLength(1);
    expect(row.entries[0]).toMatchObject({ minutes: 480, breakMinutes: 55, breakSource: "punched", paidMinutes: 425 });
    // Without break punches: the planned 30 minutes
    const [plain] = buildTimesheets(base([punch("in", "2027-01-06", "09:00"), punch("out", "2027-01-06", "17:00")], [shift("2027-01-06", "09:00", "17:00", 30)]));
    expect(plain.entries[0]).toMatchObject({ breakMinutes: 30, breakSource: "scheduled" });
  });

  it("shows automatic punches: punch-out at the end of the shift, lunch ended at its planned length, planned lunch deducted", () => {
    const [row] = buildTimesheets(
      base(
        [
          punch("in", "2027-01-11", "09:00"),
          punch("break_start", "2027-01-11", "12:00"),
          punch("break_end", "2027-01-11", "12:30", { method: "auto", flags: ["auto_lunch_end"] }),
          punch("out", "2027-01-11", "17:00", { method: "auto", flags: ["auto_out"] }),
          punch("in", "2027-01-12", "09:00"),
          punch("out", "2027-01-12", "17:00", { method: "auto", flags: ["auto_out"] }),
        ],
        [shift("2027-01-11", "09:00", "17:00", 30), shift("2027-01-12", "09:00", "17:00", 30)],
      ),
    );
    expect(row.entries[0]).toMatchObject({ breakMinutes: 30, breakSource: "punched", paidMinutes: 450 });
    expect(row.entries[0].notes).toEqual(expect.arrayContaining(["auto_out", "auto_lunch_end"]));
    expect(row.entries[1]).toMatchObject({ breakMinutes: 30, breakSource: "scheduled", paidMinutes: 450 });
    expect(row.entries[1].notes).toEqual(expect.arrayContaining(["auto_out", "planned_break"]));
    expect(row.issues).toEqual([]);
  });

  it("keeps a shift that crosses midnight on the day it started", () => {
    const [row] = buildTimesheets(base([punch("in", "2027-01-08", "22:00"), punch("out", "2027-01-09", "06:00")], [shift("2027-01-08", "22:00", "06:00", 0, "2027-01-09")]));
    expect(row.entries[0]).toMatchObject({ date: "2027-01-08", minutes: 480, paidMinutes: 480 });
  });

  it("flags a missing out and a missing in", () => {
    const [row] = buildTimesheets(base([punch("in", "2027-01-04", "09:00"), punch("in", "2027-01-05", "09:00"), punch("out", "2027-01-05", "17:00"), punch("out", "2027-01-06", "17:00")]));
    expect(row.entries.map((e) => e.issue)).toEqual(["missing_out", null, "missing_in"]);
    expect(row.issues).toEqual(["missing_out", "missing_in"]);
    expect(row.paidMinutes).toBe(480);
  });

  it("splits overtime per week: Quebec after 40 h", () => {
    const punches: TsPunch[] = [];
    for (const d of ["2027-01-04", "2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08"]) {
      punches.push(punch("in", d, "08:00"), punch("out", d, "17:00")); // 9 h × 5 = 45 h
    }
    const [row] = buildTimesheets(base(punches));
    expect(row.weeks[0]).toMatchObject({ paidMinutes: 45 * 60, regularMinutes: 40 * 60, overtimeMinutes: 5 * 60, thresholdMinutes: 40 * 60 });
    expect(row.weeks[1].paidMinutes).toBe(0);
    expect(toHours(row.overtimeMinutes)).toBe(5);
  });

  it("keeps each employer separate and adds prorated paid time off", () => {
    const rows = buildTimesheets(
      base([
        punch("in", "2027-01-04", "09:00"),
        punch("out", "2027-01-04", "13:00"),
        punch("in", "2027-01-05", "09:00", { employmentId: "marie-on", locationId: "ottawa" }),
        punch("out", "2027-01-05", "13:00", { employmentId: "marie-on", locationId: "ottawa" }),
      ], [], { timeOff: [{ personId: "marie", type: "vacation", startDate: "2027-01-14", endDate: "2027-01-19", paidHours: 36 }] }),
    );
    expect(rows.map((r) => r.companyId).sort()).toEqual(["co-on", "co-qc"]);
    const qc = rows.find((r) => r.companyId === "co-qc")!;
    expect(qc.paidMinutes).toBe(240);
    // 3 of the 6 vacation days fall in this period: 18 h
    expect(qc.timeOffMinutes.vacation).toBe(18 * 60);
  });

  it("marks an open punch from today as in progress, not as an issue", () => {
    const [row] = buildTimesheets(base([punch("in", "2027-01-15", "09:00")], [], { now: at("2027-01-15", "11:00") }));
    expect(row.entries[0].issue).toBe("in_progress");
    expect(row.issues).toEqual([]);
  });
});

describe("payroll: holiday pay, codes, file", () => {
  // Quebec, period Jan 3–16 2027 has no holiday; use one that holds Good Friday (Mar 26 2027): Mar 21 – Apr 3
  const period = { start: "2027-03-21", end: "2027-04-04" };
  const holidays: Holiday[] = [{ date: "2027-03-26", province: "QC", nameFr: "Vendredi saint", nameEn: "Good Friday" }];
  const weekdays = (from: string, days: number) =>
    Array.from({ length: days }, (_, i) => {
      const d = new Date(Date.parse(`${from}T12:00:00Z`) + i * 86_400_000);
      return d.getUTCDay() === 0 || d.getUTCDay() === 6 ? null : d.toISOString().slice(0, 10);
    }).filter((x): x is string => !!x);

  it("Quebec: 1/20 of the 4 weeks before the holiday's week, overtime excluded; worked hours on the holiday apart", () => {
    const punches: TsPunch[] = [];
    // Feb 21 – Mar 20: 4 weeks of 8 h a day, Monday to Friday, plus 2 h of overtime once (a 42 h week)
    for (const d of weekdays("2027-02-21", 28)) punches.push(punch("in", d, "09:00"), punch("out", d, d === "2027-03-01" ? "19:00" : "17:00"));
    // Works on Good Friday: 4 h
    punches.push(punch("in", "2027-03-26", "09:00"), punch("out", "2027-03-26", "13:00"));
    const rows = buildPayroll({ ...base(punches, [], { period, now: at("2027-04-05", "12:00") }), holidays });
    const r = rows.find((x) => x.companyId === "co-qc")!;
    // 20 days × 8 h = 160 h regular (+2 h overtime that week, excluded) → 8 h of holiday pay
    expect(r.holidays[0]).toMatchObject({ baseMinutes: 160 * 60, payMinutes: 8 * 60, workedMinutes: 240 });
    expect(r.holidayPayMinutes).toBe(480);
    expect(r.holidayWorkedMinutes).toBe(240);
    expect(r.regularMinutes).toBe(0);
    expect(r.accrualBaseMinutes).toBe(240 + 480);
  });

  it("paid leave counts in the base; a missed scheduled day before the holiday is flagged", () => {
    const punches: TsPunch[] = [];
    for (const d of weekdays("2027-02-21", 21)) punches.push(punch("in", d, "09:00"), punch("out", d, "17:00")); // 3 weeks
    const timeOff = [{ personId: "marie", type: "vacation", startDate: "2027-03-15", endDate: "2027-03-19", paidHours: 40 }];
    const shifts = [shift("2027-03-25", "09:00", "17:00", 0)]; // scheduled the day before, never came
    const rows = buildPayroll({ ...base(punches, shifts, { period, now: at("2027-04-05", "12:00"), timeOff }), holidays });
    const r = rows.find((x) => x.companyId === "co-qc")!;
    expect(r.holidays[0].baseMinutes).toBe(160 * 60);
    expect(r.holidays[0].absentAround).toBe(true);
  });

  it("writes the payroll file in either layout with the company's codes", () => {
    const row: PayrollRow = {
      personId: "marie", companyId: "co-qc", regularMinutes: 4530, overtimeMinutes: 90, holidayWorkedMinutes: 0, holidayPayMinutes: 480,
      leaveMinutes: { vacation: 480 }, accrualBaseMinutes: 0, holidays: [], timesheet: null,
    };
    const people = [{ payrollNumber: "0042", name: "Tremblay, Marie", row }];
    expect(payrollCsv(people, { regular: "100" })).toBe(
      'employee_number,name,code,hours\r\n0042,"Tremblay, Marie",100,75.50\r\n0042,"Tremblay, Marie",OT,1.50\r\n0042,"Tremblay, Marie",STAT,8.00\r\n0042,"Tremblay, Marie",VAC,8.00\r\n',
    );
    expect(payrollCsv(people, {}, { decimal: "," })).toContain('0042,"Tremblay, Marie",REG,"75,50"');
    expect(payrollCsv(people, {}, { decimal: ",", layout: "columns" })).toContain('"75,50","1,50"');
    const cols = payrollCsv(people, {}, { layout: "columns", delimiter: ";", decimal: ",", header: false });
    expect(cols).toBe("0042;Tremblay, Marie;75,50;1,50;8,00;0,00;8,00;0,00;0,00;0,00\r\n");
  });
});

describe("appointments from the patient schedule", () => {
  it("reads French and English exports: columns, dates, times, durations, amounts, no-shows and cancellations", () => {
    const header = ["Date du rendez-vous", "Heure début", "Heure fin", "Praticien", "Statut", "Montant ($)"];
    const col = guessActivityColumns(header);
    expect(col).toMatchObject({ date: 0, start: 1, end: 2, provider: 3, status: 4, amount: 5, duration: -1 });
    const table = [
      ["02/11/2026", "09:00", "09:45", "Marie  Tremblay", "Complété", "1 085,50 $"],
      ["2026-11-02 10:00", "10h00", "10h30", "marie tremblay", "Absent", "25,00"],
      ["2026-11-02", "11:00", "11:30", "Marie Tremblay", "Annulé", "85"],
      ["2026-11-03", "1:00 PM", "2:00 PM", "Dr Visiteur", "", "$1,200.00"],
      ["", "", "", "", "", ""],
      ["pas une date", "", "", "", "", ""],
    ];
    const { rows, skipped } = aggregateAppointments(table, col);
    expect(rows).toEqual([
      { date: "2026-11-02", provider: "Marie Tremblay", appointments: 2, booked_minutes: 75, no_shows: 1, cancellations: 1, revenue_cents: 111050 },
      { date: "2026-11-03", provider: "Dr Visiteur", appointments: 1, booked_minutes: 60, no_shows: 0, cancellations: 0, revenue_cents: 120000 },
    ]);
    expect(skipped).toEqual([5]);
    expect(guessActivityColumns(["Date", "Provider", "Duration", "Fee", "Date of birth"])).toMatchObject({ date: 0, provider: 1, duration: 2, amount: 3 });
    expect(parseMoney("(12.50)")).toBe(-1250);
    expect(parseMinutes("1h30")).toBe(90);
  });
});

it("does not deduct an Ottawa break from Gatineau work", () => {
  const day = "2027-01-05";
  const other = {...shift(day,"08:00","16:00"), employmentId:"marie-on",locationId:"ottawa"};
  const [row] = buildTimesheets(base([punch("in",day,"08:00"),punch("out",day,"16:00")],[other]));
  expect(row.paidMinutes).toBe(480);
  expect(row.entries[0].shiftId).toBeNull();
});

it("does not repeat vacation in a second company's historical payroll row", () => {
  const on = {employmentId:"marie-on",locationId:"ottawa"};
  const input = base([punch("in","2026-12-29","08:00",on),punch("out","2026-12-29","16:00",on),
    punch("in","2027-01-04","08:00"),punch("out","2027-01-04","16:00")],[],
    {timeOff:[{personId:"marie",type:"vacation",startDate:"2027-01-05",endDate:"2027-01-05",paidHours:8}]});
  expect(buildPayroll({...input,holidays:[]}).reduce((s,r)=>s+(r.leaveMinutes.vacation??0),0)).toBe(480);
});

it("exports recorded time without assuming the planned lunch was taken",()=>{
  const day="2027-01-04";
  const [r]=buildTimesheets(base([punch("in",day,"08:00"),punch("out",day,"16:00")],[shift(day,"08:00","16:00")],{recordedBreaksOnly:true}));
  expect(r.paidMinutes).toBe(480);
  expect(r.entries[0].notes).toContain("planned_break");
});
