import { expect,it } from "vitest";
import { proposeWeek,zonedToUtc,type ValidationInput } from "../src";
const week="2027-01-04", tz="America/Toronto";
const time=(t:string)=>zonedToUtc(week,t,tz);
const staff=["alex","bea"];
const make=():ValidationInput=>({
  now:new Date("2026-12-22T15:00:00Z"),
  locations:[{id:"gat",companyId:"qc",province:"QC",timezone:tz}],
  employments:staff.map(id=>({id,personId:id,companyId:"qc",locationIds:["gat"],jobRoleId:"front",desiredWeeklyMinutes:1800,usualDayMinutes:480})),
  shifts:["one","two"].map(id=>({id,employmentId:null,locationId:"gat",jobRoleId:"front",startsAt:time("08:00"),endsAt:time("12:00"),unpaidBreakMinutes:0})),
  availabilityRules:staff.map(personId=>({personId,status:"approved",weekday:0,start:"08:00",end:"17:00"}))
});
const plan=(x:ValidationInput)=>proposeWeek(x,"gat",week).map(r=>r.employmentId);
it("fills simultaneous shifts once each and does not mutate the original",()=>{
  const x=make();expect(plan(x)).toEqual(staff);expect(x.shifts.every(s=>!s.employmentId)).toBe(true);
});
it("excludes leave, expired credentials and unconfirmed availability",()=>{
  const x=make();
  x.timeOff=[{personId:"alex",startDate:week,endDate:week,type:"personal"}];
  x.credentials=[{personId:"bea",name:"CPR",expiresOn:"2026-12-31",blocksSchedulingWhenExpired:true}];
  expect(plan(x)).toEqual([null,null]);
  expect(plan({...make(),availabilityRules:[]})).toEqual([null,null]);
});
it("respects role, employment start, short notice and maximum hours",()=>{
  const x=make(); x.employments[0].jobRoleId="nurse";x.employments[1].startDate="2027-01-05";
  expect(plan(x)).toEqual([null,null]);
  expect(plan({...make(),now:new Date("2027-01-03T15:00:00Z")})).toEqual([null,null]);
  const y=make();y.employments[0].maxWeeklyMinutes=180;
  expect(plan(y)).toEqual(["bea",null]);
});
it("favours the employee further below target and leaves published/assigned work intact",()=>{
  const x=make();x.employments[0].desiredWeeklyMinutes=600;
  x.shifts[1].employmentId="alex";x.shifts[1].startsAt=time("13:00");x.shifts[1].endsAt=time("15:00");
  expect(plan(x)).toEqual(["bea"]);
});
