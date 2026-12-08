import { localDate, localWeekStart } from "./time";
import { validateSchedule, travelMinutes, type ValidationInput, type ShiftInput } from "./validate";

export interface Proposal {
  shiftId: string;
  employmentId: string | null;
  minutes: number;
  reason: "assigned" | "role" | "unavailable" | "review" | "past";
}

/** Deterministic, draft-only suggestions. Each choice becomes a constraint for the next one. */
export function proposeWeek(input: ValidationInput, locationId: string, week: string): Proposal[] {
  const here = input.locations.find(l => l.id === locationId);
  if (!here || !["QC","ON"].includes(here.province)) return [];
  const staff = input.employments.filter(e=>e.companyId===here.companyId && e.locationIds.includes(locationId));
  const byId = new Map(input.employments.map(e=>[e.id,e]));
  const shifts = input.shifts.slice();
  const open = shifts.filter(s=>s.locationId===locationId && !s.employmentId && localWeekStart(s.startsAt,here.timezone)===week);
  const eligible = (s: ShiftInput) => staff.filter(e=>s.jobRoleId && s.jobRoleId===e.jobRoleId
    && (!e.startDate || e.startDate<=localDate(s.startsAt,here.timezone))
    && (!e.endDate || e.endDate>=localDate(new Date(+s.endsAt-1),here.timezone)));
  open.sort((a,b)=>eligible(a).length-eligible(b).length || +a.startsAt- +b.startsAt || a.id.localeCompare(b.id));
  const results: Proposal[]=[];
  for (const slot of open) {
    const day=localDate(slot.startsAt,here.timezone);
    const skip=(reason:Proposal["reason"])=>results.push({shiftId:slot.id,employmentId:null,minutes:0,reason});
    if (!slot.jobRoleId) {skip("role");continue;}
    if (slot.startsAt<=input.now) {skip("past");continue;}
    // Keep overnight work for manual allocation until breaks have exact scheduled times.
    if (localDate(new Date(+slot.endsAt-1),here.timezone)!==day) {skip("review");continue;}
    const choices=[];
    let review=false;
    for (const e of eligible(slot)) {
      const personal = shifts.filter(s => s.employmentId && byId.get(s.employmentId)?.personId===e.personId);
      const trial=validateSchedule({...input, shifts:[...personal,{...slot,employmentId:e.id}],
        changedShiftIds:[slot.id],weeks:[week],requireDeclaredAvailability:true,coverageRules:[],staffingRatios:[]});
      const risks=trial.issues.filter(i=>i.shiftIds.includes(slot.id) && !["below_min_hours","credential_expiring"].includes(i.code));
      if (risks.length) {
        if (risks.some(i=>["short_notice_refusable","weekly_rest","meal_break_missing","between_shifts","daily_rest","daily_limit_review","weekly_limit_review","overtime","above_max_hours"].includes(i.code))) review=true;
        continue;
      }
      const minutes=trial.hours.find(h=>h.employmentId===e.id && h.week===week)?.scheduledMinutes ?? 0;
      const target=e.desiredWeeklyMinutes || e.minWeeklyMinutes || e.maxWeeklyMinutes || 2400;
      const other=shifts.filter(s=>s.employmentId && byId.get(s.employmentId)?.personId===e.personId
        && s.locationId!==locationId && localDate(s.startsAt,here.timezone)===day);
      const travel=other.reduce((n,s)=>n+travelMinutes(here,input.locations.find(l=>l.id===s.locationId)!),0);
      choices.push({id:e.id,minutes,ratio:minutes/target,travel,preferred:e.preferredLocationIds?.includes(locationId)??false});
    }
    choices.sort((a,b)=>a.ratio-b.ratio || a.travel-b.travel || Number(b.preferred)-Number(a.preferred) || a.id.localeCompare(b.id));
    const best=choices[0];
    if (!best) {skip(review?"review":"unavailable");continue;}
    shifts[shifts.indexOf(slot)]={...slot,employmentId:best.id};
    results.push({shiftId:slot.id,employmentId:best.id,minutes:best.minutes,reason:"assigned"});
  }
  return results;
}
