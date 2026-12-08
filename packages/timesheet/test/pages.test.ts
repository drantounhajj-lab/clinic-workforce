import { expect, it } from "vitest";
import { payrollPages } from "../../../apps/manager/src/payrollPages";

it("collects 1,207 punches when the server only returns 200 per request", async () => {
  const all = Array.from({length:1207}, (_,i) => ({id:String(i)}));
  const rows = await payrollPages(async (start,end) => ({
    data:all.slice(start,Math.min(end+1,start+200)), count:all.length, error:null,
  }),"incomplete");
  expect(rows).toEqual(all);
});

it("fails closed on duplicate, incomplete or changing page results", async () => {
  for (const mode of ["duplicate","incomplete","changed"]) {
    await expect(payrollPages(async start => ({
      data:!start ? [{id:"1"}] : mode==="incomplete" ? [] : [{id:mode==="duplicate"?"1":"2"}],
      count:start && mode==="changed" ? 3:2, error:null,
    }),"incomplete")).rejects.toThrow("incomplete");
  }
});
