import { beforeEach, expect, it, vi } from "vitest";
import { enqueuePunch, flushQueue, hasLegacyPunches, readQueue } from "../src/punchQueue";
const store = new Map<string,string>();
const vault = new Map<string,string>();
const secureWrite = vi.fn(async (key:string,value:string) => { vault.set(key,value); });
vi.mock("expo-secure-store",()=>({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY:6,
  getItemAsync:async (key:string)=>vault.get(key) ?? null,
  setItemAsync:(key:string,value:string)=>secureWrite(key,value),
  deleteItemAsync:async (key:string)=>{vault.delete(key);},
}));
let signedIn = "a";
const send = vi.fn(async (_name:string,_value:string) => ({data:{accepted:true},error:null}));
vi.mock("@react-native-async-storage/async-storage", () => ({default:{
  removeItem: async (key:string)=>{store.delete(key);},
  getItem: async (key:string) => store.get(key) ?? null,
  setItem: async (key:string,value:string) => { store.set(key,value); },
}}));
vi.mock("../src/supabase", () => ({supabase:{
  auth:{getSession:async () => ({data:{session:{user:{id:signedIn},access_token:signedIn}}})},
  rpc:() => ({setHeader:send}),
}}));
const entry = {kind:"in",locationId:"clinic",locationName:"Clinic",occurredAt:"2026-12-07T13:00:00Z",method:"location"} as const;
beforeEach(()=>{store.clear(); vault.clear(); signedIn="a"; send.mockClear();});
it("never replays another login's punches or unowned legacy records", async()=>{
  store.set("cw-punch-queue",JSON.stringify([entry]));
  expect(await hasLegacyPunches()).toBe(true);
  await enqueuePunch("a",entry);
  signedIn="b";
  await flushQueue("b");
  await flushQueue("a");
  expect(send).not.toHaveBeenCalled();
  expect(await readQueue("b")).toEqual([]);
  expect(await readQueue("a")).toHaveLength(1);
});
it("preserves an out punch saved during the network request",async()=>{
  await enqueuePunch("a",entry);
  send.mockImplementationOnce(async()=>{
    await enqueuePunch("a",{...entry,kind:"out"});
    return {data:{accepted:true},error:null};
  });
  const first=flushQueue("a");
  expect(flushQueue("a")).toBe(first);
  expect(await first).toMatchObject({sent:1,remaining:1});
  expect(send).toHaveBeenCalledWith("Authorization","Bearer a");
  expect((await readQueue("a")).map(p=>p.kind)).toEqual(["out"]);
});
it("keeps simultaneous writes in order",async()=>{
  await Promise.all([enqueuePunch("a",entry),enqueuePunch("a",{...entry,kind:"out"})]);
  expect((await readQueue("a")).map(p=>p.kind)).toEqual(["in","out"]);
});

it("protects location and QR payloads and removes sent secrets",async()=>{
  await enqueuePunch("a",{...entry,latitude:45.123456,wifiBssid:"private-wifi"});
  await enqueuePunch("a",{...entry,method:"qr",code:"private-code"});
  expect([...store.values()].join()).not.toMatch(/45.123456|private|Clinic|occurredAt/);
  expect(vault.size).toBe(2);
  expect((await flushQueue("a")).sent).toBe(2);
  expect(vault.size).toBe(0);
});
it("retries a failed scoped migration without loss or cross-login replay",async()=>{
  const old=JSON.stringify([{...entry,id:"123-x",latitude:45.12}]);
  store.set("cw-punch-queue:a",old);
  expect(await readQueue("b")).toEqual([]);
  secureWrite.mockRejectedValueOnce(new Error("locked"));
  await expect(readQueue("a")).rejects.toThrow("locked");
  expect(store.get("cw-punch-queue:a")).toBe(old);
  expect(await readQueue("a")).toEqual(JSON.parse(old));
  expect(store.has("cw-punch-queue:a")).toBe(false);
});
it("does not fall back to plaintext when protected storage fails",async()=>{
  secureWrite.mockRejectedValueOnce(new Error("locked"));
  await expect(enqueuePunch("a",{...entry,latitude:45.123})).rejects.toThrow("locked");
  expect([...store.values()].join()).not.toContain("45.123");
  expect(await readQueue("a")).toEqual([]);
});
