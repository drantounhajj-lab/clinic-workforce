import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { TestDb, type TestUser } from "./harness";

// Gatineau clinic and points ~40 m and ~5 km away
const GAT = { lat: 45.4765, lon: -75.7013 };
const NEAR = { lat: 45.4768, lon: -75.7016 };
const FAR = { lat: 45.43, lon: -75.69 };

let db: TestDb;
let tony: TestUser; // owner
let julie: TestUser; // clinic manager, Gatineau
let marie: TestUser; // employee, Gatineau
let luc: TestUser; // employee, Ottawa
let stranger: TestUser; // signed in, not invited
let ipad: TestUser; // anonymous kiosk login
const ids: Record<string, string> = {};

beforeAll(async () => {
  db = await TestDb.start();
  tony = await db.createUser("tony@example.com");
  const created = await db.rpc<{ ok: boolean; account_id: string }>(tony, "create_account", ["Pilot group", "Antoun", "Hajj"]);
  expect(created.ok).toBe(true);

  const [coQc] = await db.as<{ id: string }>(tony, "insert into public.companies (legal_name) values ('Clinique Gatineau inc.') returning id");
  const [coOn] = await db.as<{ id: string }>(tony, "insert into public.companies (legal_name) values ('Ottawa Foot Clinic Ltd.') returning id");
  const [gat] = await db.as<{ id: string }>(
    tony,
    "insert into public.locations (company_id, name, province, latitude, longitude) values ($1, 'Gatineau', 'QC', $2, $3) returning id",
    [coQc.id, GAT.lat, GAT.lon],
  );
  const [ott] = await db.as<{ id: string }>(
    tony,
    "insert into public.locations (company_id, name, province, latitude, longitude) values ($1, 'Ottawa', 'ON', 45.4215, -75.6972) returning id",
    [coOn.id],
  );
  Object.assign(ids, { coQc: coQc.id, coOn: coOn.id, gat: gat.id, ott: ott.id });

  const people = await db.as<{ id: string; email: string }>(
    tony,
    `insert into public.persons (first_name, last_name, email) values
       ('Julie', 'Gagnon', 'Julie@Example.com'), ('Marie', 'Tremblay', 'marie@example.com'), ('Luc', 'Martin', 'luc@example.com')
     returning id, email`,
  );
  for (const p of people) ids[p.email.split("@")[0]] = p.id;

  await db.as(tony, "insert into public.role_assignments (person_id, role, location_id) values ($1, 'clinic_manager', $2)", [ids.julie, ids.gat]);
  const [empM] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id) values ($1, $2) returning id", [ids.marie, ids.coQc]);
  await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [empM.id, ids.gat]);
  const [empL] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id) values ($1, $2) returning id", [ids.luc, ids.coOn]);
  await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [empL.id, ids.ott]);
  Object.assign(ids, { empMarie: empM.id, empLuc: empL.id });

  // Invited people sign in for the first time
  julie = await db.createUser("julie@example.com");
  marie = await db.createUser("marie@example.com");
  luc = await db.createUser("luc@example.com");
  stranger = await db.createUser("stranger@example.com");
  ipad = await db.createUser(null, true);
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

const thisMonday = () => {
  const d = new Date();
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
};

describe("accounts and invitations", () => {
  it("links an invited person to their login by email (case-insensitive)", async () => {
    const rows = await db.admin<{ email: string; user_id: string | null }>("select email, user_id from public.persons order by email");
    const byEmail = Object.fromEntries(rows.map((r) => [r.email, r.user_id]));
    expect(byEmail["julie@example.com"]).toBe(julie.id);
    expect(byEmail["marie@example.com"]).toBe(marie.id);
  });

  it("gives a signed-in stranger nothing", async () => {
    expect(await db.as(stranger, "select * from public.persons")).toHaveLength(0);
    expect(await db.as(stranger, "select * from public.locations")).toHaveLength(0);
    expect(await db.rpc(stranger, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon])).toMatchObject({ accepted: false, reason: "not_a_member" });
  });

  it("blocks visitors who are not signed in", async () => {
    await expect(db.as("anon", "select * from public.persons")).rejects.toThrow(/permission denied/);
    await expect(db.as("anon", "select public.kiosk_punch('4821')")).rejects.toThrow(/permission denied/);
  });

  it("refuses a second account for an existing member, and accounts for anonymous logins", async () => {
    expect(await db.rpc(marie, "create_account", ["X", "M", "T"])).toMatchObject({ ok: false, reason: "already_member" });
    expect(await db.rpc(ipad, "create_account", ["X", "I", "P"])).toMatchObject({ ok: false, reason: "sign_in_required" });
  });

  it("does not let anyone attach a login to a profile", async () => {
    await expect(db.as(tony, "update public.persons set user_id = $1 where id = $2", [stranger.id, ids.luc])).rejects.toThrow(/permission denied/);
  });
});

describe("manager permissions", () => {
  it("lets a clinic manager schedule at their clinic only", async () => {
    const week = thisMonday();
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start) values ($1, $2)", [ids.gat, week]);
    await expect(db.as(julie, "insert into public.schedule_weeks (location_id, week_start) values ($1, $2)", [ids.ott, week])).rejects.toThrow(
      /row-level security/,
    );
  });

  it("does not let a clinic manager edit people from another clinic", async () => {
    const rows = await db.as(julie, "update public.persons set phone = '555' where id = $1 returning id", [ids.luc]);
    expect(rows).toHaveLength(0);
    const own = await db.as(julie, "update public.persons set phone = '555' where id = $1 returning id", [ids.marie]);
    expect(own).toHaveLength(1);
  });

  it("does not let a clinic manager make someone owner", async () => {
    await expect(db.as(julie, "insert into public.role_assignments (person_id, role) values ($1, 'owner')", [ids.marie])).rejects.toThrow(
      /row-level security/,
    );
  });

  it("rejects assigning a clinic of another company to an employment", async () => {
    await expect(
      db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [ids.empMarie, ids.ott]),
    ).rejects.toThrow(/another company/);
  });
});

describe("schedules seen by staff", () => {
  it("hides draft weeks and shows published ones", async () => {
    const week = thisMonday();
    const start = new Date(Date.now() + 3 * 3600_000).toISOString();
    const end = new Date(Date.now() + 11 * 3600_000).toISOString();
    const [shift] = await db.as<{ id: string }>(
      julie,
      "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5) returning id",
      [ids.gat, week, ids.empMarie, start, end],
    );
    ids.shift = shift.id;
    expect(await db.as(marie, "select id from public.shifts")).toHaveLength(0);
    await db.as(julie, "update public.schedule_weeks set status = 'published' where location_id = $1 and week_start = $2", [ids.gat, week]);
    expect(await db.as(marie, "select id from public.shifts")).toHaveLength(1);
    expect(await db.as(luc, "select id from public.shifts")).toHaveLength(0);
  });

  it("lets staff confirm their own shift but not edit it", async () => {
    expect(await db.rpc(marie, "respond_to_shift", [ids.shift, "confirmed"])).toEqual({ ok: true });
    expect(await db.rpc(luc, "respond_to_shift", [ids.shift, "declined"])).toMatchObject({ ok: false });
    const rows = await db.as(marie, "update public.shifts set notes = 'x' where id = $1 returning id", [ids.shift]);
    expect(rows).toHaveLength(0);
  });
});

describe("punch by location", () => {
  it("refuses clocking in more than 15 minutes before the shift", async () => {
    // Marie's shift starts in 3 hours
    expect(await db.rpc(marie, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10])).toMatchObject({
      accepted: false,
      reason: "too_early",
    });
  });

  it("accepts inside the zone once the shift is near, then clocks out", async () => {
    await db.admin("update public.shifts set starts_at = now() + interval '5 minutes', ends_at = now() + interval '8 hours' where id = $1", [ids.shift]);
    const inPunch = await db.rpc<{ accepted: boolean; kind: string; distance_m: number }>(marie, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10]);
    expect(inPunch).toMatchObject({ accepted: true, kind: "in" });
    expect(inPunch.distance_m).toBeGreaterThan(20);
    expect(inPunch.distance_m).toBeLessThan(60);
    const outPunch = await db.rpc(marie, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10]);
    expect(outPunch).toMatchObject({ accepted: true, kind: "out" });
  });

  it("refuses outside the zone, unless the phone is on the clinic Wi-Fi", async () => {
    const far = await db.rpc<{ accepted: boolean; reason: string; distance_m: number }>(marie, "punch_with_location", [ids.gat, FAR.lat, FAR.lon, 10]);
    expect(far).toMatchObject({ accepted: false, reason: "outside_geofence" });
    expect(far.distance_m).toBeGreaterThan(4000);

    await db.as(julie, "insert into public.location_wifi (location_id, ssid, bssid) values ($1, 'Clinique', 'aa:bb:cc:dd:ee:01')", [ids.gat]);
    const wifi = await db.rpc<{ accepted: boolean; flags: string[] }>(marie, "punch_with_location", [ids.gat, FAR.lat, FAR.lon, 10, "AA:BB:CC:DD:EE:01"]);
    expect(wifi.accepted).toBe(true);
    expect(wifi.flags).toContain("outside_geofence_wifi_ok");
  });

  it("refuses a fake location", async () => {
    expect(await db.rpc(marie, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10, null, true])).toMatchObject({
      accepted: false,
      reason: "mock_location",
    });
  });

  it("refuses a clinic where the person doesn't work", async () => {
    expect(await db.rpc(marie, "punch_with_location", [ids.ott, 45.4215, -75.6972, 10])).toMatchObject({ accepted: false, reason: "not_assigned" });
  });

  it("never lets staff write punches directly", async () => {
    await expect(
      db.as(marie, "insert into public.punches (person_id, employment_id, location_id, kind, method) values ($1, $2, $3, 'in', 'manual')", [
        ids.marie,
        ids.empMarie,
        ids.gat,
      ]),
    ).rejects.toThrow(/row-level security/);
  });

  it("shows punches to the person and their clinic's managers only", async () => {
    expect((await db.as(marie, "select id from public.punches")).length).toBeGreaterThan(0);
    expect((await db.as(julie, "select id from public.punches")).length).toBeGreaterThan(0);
    expect(await db.as(luc, "select id from public.punches")).toHaveLength(0);
  });
});

describe("clinic iPad", () => {
  it("pairs an iPad with a clinic using a code entered by a manager", async () => {
    const pairing = await db.rpc<{ ok: boolean; code: string }>(ipad, "kiosk_request_pairing");
    expect(pairing.ok).toBe(true);
    expect(pairing.code).toMatch(/^\d{6}$/);
    expect(await db.rpc(julie, "kiosk_approve_pairing", [pairing.code, ids.ott, "iPad"])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "kiosk_approve_pairing", ["000000", ids.gat, "iPad"])).toMatchObject({ ok: false });
    expect(await db.rpc(julie, "kiosk_approve_pairing", [pairing.code, ids.gat, "iPad accueil"])).toMatchObject({ ok: true });
    expect(await db.rpc(ipad, "kiosk_me")).toMatchObject({ location_name: "Gatineau" });
  });

  it("shows a code on the iPad that staff can scan, and rejects stale codes", async () => {
    const code = await db.rpc<{ ok: boolean; code: string; payload: string }>(ipad, "kiosk_current_code", [ids.gat]);
    expect(code.ok).toBe(true);
    expect(code.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(code.payload).toBe(`cw1:${ids.gat}:${code.code}`);
    expect(await db.rpc(ipad, "kiosk_current_code", [ids.ott])).toMatchObject({ ok: false });

    expect(await db.rpc(marie, "punch_with_qr", [ids.gat, code.code])).toMatchObject({ accepted: true });
    expect(await db.rpc(marie, "punch_with_qr", [ids.gat, "AAAAAA"])).toMatchObject({ accepted: false, reason: "invalid_qr" });
  });

  it("punches with a personal PIN, unique within the account", async () => {
    expect(await db.rpc(marie, "set_my_pin", ["1234"])).toMatchObject({ ok: false, reason: "pin_too_simple" });
    expect(await db.rpc(marie, "set_my_pin", ["48a1"])).toMatchObject({ ok: false, reason: "invalid_pin" });
    expect(await db.rpc(marie, "set_my_pin", ["4821"])).toEqual({ ok: true });
    expect(await db.rpc(luc, "set_my_pin", ["4821"])).toMatchObject({ ok: false, reason: "pin_taken" });
    expect(await db.rpc(marie, "has_pin")).toBe(true);

    expect(await db.rpc(ipad, "kiosk_punch", ["9876"])).toMatchObject({ accepted: false, reason: "wrong_pin" });
    expect(await db.rpc(ipad, "kiosk_punch", ["4821"])).toMatchObject({ accepted: true, first_name: "Marie" });
    expect(await db.rpc(marie, "kiosk_punch", ["4821"])).toMatchObject({ accepted: false, reason: "not_a_kiosk" });

    await db.rpc(luc, "set_my_pin", ["5937"]);
    expect(await db.rpc(ipad, "kiosk_punch", ["5937"])).toMatchObject({ accepted: false, reason: "not_assigned" });
  });

  it("never exposes PINs or QR secrets", async () => {
    await expect(db.as(tony, "select * from app.person_pins")).rejects.toThrow(/permission denied/);
    await expect(db.as(tony, "select * from app.location_secrets")).rejects.toThrow(/permission denied/);
  });
});

describe("linking logins to invited people", () => {
  const linkedUser = async (email: string) =>
    (await db.admin<{ user_id: string | null }>("select user_id from public.persons where email = $1", [email]))[0]?.user_id ?? null;

  it("links only once the email code is confirmed", async () => {
    await db.as(tony, "insert into public.persons (first_name, last_name, email) values ('Nadia', 'Roy', 'nadia@example.com')");
    const nadia = await db.createUser("nadia@example.com", false, { confirmed: false });
    expect(await linkedUser("nadia@example.com")).toBeNull();
    await db.admin("update auth.users set email_confirmed_at = now() where id = $1", [nadia.id]);
    expect(await linkedUser("nadia@example.com")).toBe(nadia.id);
  });

  it("gives a password session nothing, even once linked", async () => {
    await db.as(tony, "insert into public.persons (first_name, last_name, email) values ('Paul', 'Roy', 'paul@example.com')");
    // Someone registers Paul's email with a password before Paul's first sign-in...
    const squatter = await db.createUser("paul@example.com", false, { confirmed: false, password: true });
    // ...then Paul signs in with his email code, which confirms that same login.
    await db.admin("update auth.users set email_confirmed_at = now() where id = $1", [squatter.id]);
    expect(await linkedUser("paul@example.com")).toBe(squatter.id);
    // Paul's code session works; the squatter's password session sees nothing and can't punch.
    const paulByCode: TestUser = { ...squatter, method: "otp" };
    expect(await db.as(paulByCode, "select first_name from public.persons where user_id = auth.uid()")).toEqual([{ first_name: "Paul" }]);
    expect(await db.as(squatter, "select * from public.persons")).toHaveLength(0);
    expect(await db.rpc(squatter, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon])).toMatchObject({ accepted: false, reason: "not_a_member" });
    expect(await db.rpc(squatter, "create_account", ["X", "Y", "Z"])).toMatchObject({ ok: false });
  });

  it("does not let a manager create a password-allowed person", async () => {
    await expect(
      db.as(tony, "insert into public.persons (first_name, last_name, email, password_login_allowed) values ('A', 'B', 'ab@example.com', true)"),
    ).rejects.toThrow(/row-level security/);
    await expect(db.as(tony, "update public.persons set password_login_allowed = true where id = $1", [ids.marie])).rejects.toThrow(/permission denied/);
  });

  it("links logins that signed in before this fix", async () => {
    await db.as(tony, "insert into public.persons (first_name, last_name, email) values ('Old', 'Login', 'old@example.com')");
    const old = await db.createUser("old@example.com");
    await db.admin("update public.persons set user_id = null where email = 'old@example.com'");
    const [{ n }] = await db.admin<{ n: number }>("select app.link_pending_logins() as n");
    expect(n).toBeGreaterThanOrEqual(1);
    expect(await linkedUser("old@example.com")).toBe(old.id);
  });

  it("links someone who signed in before a manager added them", async () => {
    const early = await db.createUser("early@example.com");
    await db.as(tony, "insert into public.persons (first_name, last_name, email) values ('Eve', 'Early', ' Early@Example.com ')");
    expect(await linkedUser("early@example.com")).toBe(early.id);
    expect(await db.as(early, "select first_name from public.persons where user_id = auth.uid()")).toEqual([{ first_name: "Eve" }]);
  });

  it("does not move a login that already belongs to someone", async () => {
    await db.as(tony, "insert into public.persons (first_name, last_name, email) values ('Copy', 'Marie', 'marie.copy@example.com')");
    await db.as(tony, "update public.persons set email = 'stranger2@example.com' where email = 'marie.copy@example.com'");
    const rows = await db.admin<{ n: number }>("select count(*)::int as n from public.persons where user_id = $1", [marie.id]);
    expect(rows[0].n).toBe(1);
  });
});

describe("App Review demo account (supabase/snippets/review-account.sql)", () => {
  it("creates a separate demo organization the reviewer can use", async () => {
    const reviewer = await db.createUser("apple.review@example.com", false, { password: true });
    const sql = readFileSync(new URL("../snippets/review-account.sql", import.meta.url), "utf8").replace("'review@example.com'", "'apple.review@example.com'");
    await db.admin(sql);

    const me = await db.as<{ first_name: string }>(reviewer, "select first_name from public.persons where user_id = auth.uid()");
    expect(me).toEqual([{ first_name: "App" }]);
    // Sees only the demo organization
    const clinics = await db.as<{ name: string }>(reviewer, "select name from public.locations");
    expect(clinics.map((c) => c.name)).toEqual(["Demo Clinic"]);
    expect(await db.as(reviewer, "select * from public.persons where email = 'marie@example.com'")).toHaveLength(0);
    // Sees published shifts and can punch at the demo clinic once it saves its location there
    const shifts = await db.as(reviewer, "select id from public.shifts");
    expect(shifts).toHaveLength(20);
    const [loc] = await db.as<{ id: string }>(reviewer, "update public.locations set latitude = 37.3349, longitude = -122.009 returning id");
    // Same result at any time of day: put the demo shift nearest to now in progress (at night the next
    // morning's shift would otherwise make the punch "too early").
    await db.admin(
      `update public.shifts set starts_at = now() - interval '1 hour', ends_at = now() + interval '7 hours'
       where id = (select s.id from public.shifts s join public.locations l on l.id = s.location_id
                   where l.name = 'Demo Clinic' order by abs(extract(epoch from s.starts_at - now())) limit 1)`,
    );
    const punch = await db.rpc(reviewer, "punch_with_location", [loc.id, 37.335, -122.0091, 10]);
    expect(punch).toMatchObject({ accepted: true });
    // Running it twice is refused
    await expect(db.admin(sql)).rejects.toThrow(/already set up/);
  });
});

describe("punch-only staff, shift exchanges and custom roles", () => {
  let ana: TestUser; // employee, Gatineau
  let ben: TestUser; // employee, Gatineau
  let coord: TestUser; // custom role "Coordonnatrice" (schedule only), Gatineau
  const s: Record<string, string> = {};
  const nextMonday = () => {
    const d = new Date(`${thisMonday()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 7);
    return d.toISOString().slice(0, 10);
  };
  const at = (day: number, hour: number) => {
    const d = new Date(`${nextMonday()}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + day);
    d.setUTCHours(hour);
    return d.toISOString();
  };
  const addShift = async (emp: string, day: number, from: number, to: number) =>
    (
      await db.as<{ id: string }>(
        julie,
        "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5) returning id",
        [ids.gat, nextMonday(), emp, at(day, from), at(day, to)],
      )
    )[0].id;
  const ownerOf = async (shift: string) =>
    (await db.admin<{ employment_id: string }>("select employment_id from public.shifts where id = $1", [shift]))[0].employment_id;

  beforeAll(async () => {
    const people = await db.as<{ id: string; email: string }>(
      tony,
      `insert into public.persons (first_name, last_name, email) values
         ('Ana', 'Roy', 'ana@example.com'), ('Ben', 'Roy', 'ben@example.com'), ('Coord', 'Roy', 'coord@example.com')
       returning id, email`,
    );
    for (const p of people) s[p.email.split("@")[0]] = p.id;
    for (const who of ["ana", "ben", "coord"]) {
      const [e] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id) values ($1, $2) returning id", [s[who], ids.coQc]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [e.id, ids.gat]);
      s[`emp_${who}`] = e.id;
    }
    ana = await db.createUser("ana@example.com");
    ben = await db.createUser("ben@example.com");
    coord = await db.createUser("coord@example.com");
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now())", [ids.gat, nextMonday()]);
    s.anaMon = await addShift(s.emp_ana, 0, 13, 21);
    s.benTue = await addShift(s.emp_ben, 1, 13, 21);
    s.anaWed = await addShift(s.emp_ana, 2, 13, 21);
    s.benWed = await addShift(s.emp_ben, 2, 14, 18);
  });

  it("staff can't create, edit or decline shifts, only acknowledge them", async () => {
    await expect(
      db.as(ana, "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5)", [
        ids.gat, nextMonday(), s.emp_ana, at(3, 13), at(3, 21),
      ]),
    ).rejects.toThrow(/row-level security/);
    expect(await db.as(ana, "update public.shifts set ends_at = ends_at + interval '2 hours' where id = $1 returning id", [s.anaMon])).toHaveLength(0);
    expect(await db.as(ana, "delete from public.shifts where id = $1 returning id", [s.anaMon])).toHaveLength(0);
    expect(await db.rpc(ana, "respond_to_shift", [s.anaMon, "declined"])).toMatchObject({ ok: false });
    expect(await db.rpc(ana, "respond_to_shift", [s.anaMon, "confirmed"])).toMatchObject({ ok: true });
  });

  it("gives a shift away: colleague accepts, manager approves", async () => {
    const cands = await db.rpc<{ ok: boolean; colleagues: { employment_id: string; first_name: string }[] }>(ana, "swap_candidates", [s.anaMon]);
    expect(cands.colleagues.map((c) => c.first_name)).toEqual(expect.arrayContaining(["Ben", "Marie"]));
    expect(cands.colleagues.map((c) => c.first_name)).not.toContain("Ana");
    expect(await db.rpc(ben, "swap_candidates", [s.anaMon])).toMatchObject({ ok: false });

    const req = await db.rpc<{ ok: boolean; id: string }>(ana, "request_shift_swap", [s.anaMon, s.emp_ben, null, "Rendez-vous"]);
    expect(req.ok).toBe(true);
    expect(await db.rpc(ana, "request_shift_swap", [s.anaMon, s.emp_ben, null, null])).toMatchObject({ ok: false, reason: "already_requested" });
    // Not visible to people outside the exchange; the manager can't approve before the colleague accepts
    expect(await db.as(marie, "select * from public.shift_swaps")).toHaveLength(0);
    expect(await db.rpc(julie, "decide_swap", [req.id, true, null])).toMatchObject({ ok: false, reason: "not_pending" });
    expect(await db.rpc(ana, "respond_to_swap", [req.id, true])).toMatchObject({ ok: false });
    expect(await db.rpc(ben, "respond_to_swap", [req.id, true])).toMatchObject({ ok: true });
    expect(await db.rpc(ben, "decide_swap", [req.id, true, null])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "decide_swap", [req.id, true, "OK"])).toMatchObject({ ok: true });
    expect(await ownerOf(s.anaMon)).toBe(s.emp_ben);
  });

  it("exchanges two shifts, and refuses one that would overlap", async () => {
    // Ana gives Wednesday to Ben, who already works Wednesday afternoon: refused for overlap
    const clash = await db.rpc<{ id: string }>(ana, "request_shift_swap", [s.anaWed, s.emp_ben, null, null]);
    await db.rpc(ben, "respond_to_swap", [clash.id, true]);
    expect(await db.rpc(julie, "decide_swap", [clash.id, true, null])).toMatchObject({ ok: false, reason: "overlap" });
    expect(await db.rpc(julie, "decide_swap", [clash.id, false, "Conflit"])).toMatchObject({ ok: true });

    // Ana's Wednesday for Ben's Tuesday
    const ex = await db.rpc<{ ok: boolean; id: string }>(ana, "request_shift_swap", [s.anaWed, s.emp_ben, s.benTue, null]);
    expect(ex.ok).toBe(true);
    await db.rpc(ben, "respond_to_swap", [ex.id, true]);
    expect(await db.rpc(julie, "decide_swap", [ex.id, true, null])).toMatchObject({ ok: false, reason: "overlap" });
    // Remove the overlap (Ben's other Wednesday shift), then it goes through
    await db.as(julie, "delete from public.shifts where id = $1", [s.benWed]);
    expect(await db.rpc(julie, "decide_swap", [ex.id, true, null])).toMatchObject({ ok: true });
    expect(await ownerOf(s.anaWed)).toBe(s.emp_ben);
    expect(await ownerOf(s.benTue)).toBe(s.emp_ana);
  });

  it("lets the colleague refuse and the requester cancel", async () => {
    const r1 = await db.rpc<{ id: string }>(ana, "request_shift_swap", [s.benTue, s.emp_ben, null, null]);
    expect(await db.rpc(ben, "respond_to_swap", [r1.id, false])).toMatchObject({ ok: true });
    const r2 = await db.rpc<{ id: string }>(ana, "request_shift_swap", [s.benTue, s.emp_ben, null, null]);
    expect(await db.rpc(ana, "cancel_swap", [r2.id])).toMatchObject({ ok: true });
    const rows = await db.as<{ status: string }>(ana, "select status from public.shift_swaps where id in ($1, $2) order by created_at", [r1.id, r2.id]);
    expect(rows.map((r) => r.status)).toEqual(["refused_colleague", "cancelled"]);
    // The phone app's list: names and times for both people, nothing for others
    const mine = await db.rpc<{ incoming: boolean; requester_name: string; target_name: string; shift: { starts_at: string } }[]>(ben, "my_swaps", []);
    expect(mine.length).toBeGreaterThanOrEqual(4);
    expect(mine.every((m) => m.incoming)).toBe(true);
    expect(mine[0]).toMatchObject({ requester_name: "Ana Roy", target_name: "Ben Roy" });
    expect(await db.rpc(marie, "my_swaps", [])).toEqual([]);
  });

  it("custom roles grant only their permissions, at the clinics where they're assigned", async () => {
    await expect(
      db.as(julie, "insert into public.custom_roles (company_id, name, permissions) values ($1, 'X', '{schedule}')", [ids.coQc]),
    ).rejects.toThrow(/row-level security/);
    await expect(
      db.as(tony, "insert into public.custom_roles (company_id, name, permissions) values ($1, 'Bad', '{everything}')", [ids.coQc]),
    ).rejects.toThrow(/check constraint/);
    const [role] = await db.as<{ id: string }>(
      tony,
      "insert into public.custom_roles (company_id, name, permissions) values ($1, 'Coordonnatrice', '{schedule}') returning id",
      [ids.coQc],
    );
    // Clinic manager assigns it at her clinic; not at a clinic of another company
    await db.as(julie, "insert into public.custom_role_assignments (person_id, custom_role_id, location_id) values ($1, $2, $3)", [s.coord, role.id, ids.gat]);
    await expect(
      db.as(tony, "insert into public.custom_role_assignments (person_id, custom_role_id, location_id) values ($1, $2, $3)", [s.coord, role.id, ids.ott]),
    ).rejects.toThrow(/same company/);

    // Schedule: yes
    await db.as(coord, "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5)", [
      ids.gat, nextMonday(), s.emp_ana, at(4, 13), at(4, 17),
    ]);
    expect(await db.as(coord, "select id from public.shifts where location_id = $1", [ids.ott])).toHaveLength(0);
    // Employees, punches, clinic settings, iPads: no
    await expect(
      db.as(coord, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [ids.empLuc, ids.gat]),
    ).rejects.toThrow();
    expect(await db.as(coord, "select id from public.punches where person_id <> app.my_person_id()")).toHaveLength(0);
    expect(await db.as(coord, "update public.locations set geofence_radius_m = 999 where id = $1 returning id", [ids.gat])).toHaveLength(0);
    expect(await db.rpc(coord, "kiosk_current_code", [ids.gat])).toMatchObject({ ok: false });

    // ...and she can approve exchanges at that clinic
    const shift = await addShift(s.emp_ana, 5, 13, 17);
    const r = await db.rpc<{ id: string }>(ana, "request_shift_swap", [shift, s.emp_ben, null, null]);
    await db.rpc(ben, "respond_to_swap", [r.id, true]);
    expect(await db.rpc(coord, "decide_swap", [r.id, true, null])).toMatchObject({ ok: true });

    // Removing the role removes the rights
    await db.as(julie, "delete from public.custom_role_assignments where person_id = $1", [s.coord]);
    await expect(
      db.as(coord, "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5)", [
        ids.gat, nextMonday(), s.emp_ana, at(6, 13), at(6, 17),
      ]),
    ).rejects.toThrow(/row-level security/);
  });
});

describe("review fixes: acknowledgements, changed shifts, duplicates", () => {
  let ana: TestUser;
  let ben: TestUser;
  const e: Record<string, string> = {};
  const week = () => {
    const d = new Date(`${thisMonday()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 14);
    return d.toISOString().slice(0, 10);
  };
  const at = (day: number, hour: number) => {
    const d = new Date(`${week()}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + day);
    d.setUTCHours(hour);
    return d.toISOString();
  };
  const shift = async (emp: string, day: number, from: number, to: number) =>
    (
      await db.as<{ id: string }>(
        julie,
        "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5) returning id",
        [ids.gat, week(), emp, at(day, from), at(day, to)],
      )
    )[0].id;
  const row = async (id: string) =>
    (await db.admin<{ response: string; employment_id: string }>("select response, employment_id from public.shifts where id = $1", [id]))[0];

  beforeAll(async () => {
    ana = { ...(await db.admin<{ user_id: string }>("select user_id from public.persons where email = 'ana@example.com'").then((r) => ({ id: r[0].user_id }))), email: "ana@example.com", method: "otp" };
    ben = { ...(await db.admin<{ user_id: string }>("select user_id from public.persons where email = 'ben@example.com'").then((r) => ({ id: r[0].user_id }))), email: "ben@example.com", method: "otp" };
    for (const who of ["ana", "ben"]) {
      const [x] = await db.admin<{ id: string }>(
        "select e.id from public.employments e join public.persons p on p.id = e.person_id where p.email = $1",
        [`${who}@example.com`],
      );
      e[who] = x.id;
    }
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now())", [ids.gat, week()]);
  });

  it("a reassigned or moved shift must be acknowledged again", async () => {
    const id = await shift(e.ana, 0, 13, 17);
    await db.rpc(ana, "respond_to_shift", [id, "confirmed"]);
    expect((await row(id)).response).toBe("confirmed");
    await db.as(julie, "update public.shifts set employment_id = $2 where id = $1", [id, e.ben]);
    expect(await row(id)).toMatchObject({ response: "pending", employment_id: e.ben });

    await db.rpc(ben, "respond_to_shift", [id, "confirmed"]);
    await db.as(julie, "update public.shifts set ends_at = ends_at + interval '1 hour' where id = $1", [id]);
    expect((await row(id)).response).toBe("pending");

    // A note or break change doesn't need a new acknowledgement
    await db.rpc(ben, "respond_to_shift", [id, "confirmed"]);
    await db.as(julie, "update public.shifts set unpaid_break_minutes = 30 where id = $1", [id]);
    expect((await row(id)).response).toBe("confirmed");
  });

  it("changing a shift sends an agreed exchange back to the colleague, so nobody is approved for other hours", async () => {
    const id = await shift(e.ana, 1, 13, 17);
    const r = await db.rpc<{ id: string }>(ana, "request_shift_swap", [id, e.ben, null, null]);
    await db.rpc(ben, "respond_to_swap", [r.id, true]);
    await db.as(julie, "update public.shifts set starts_at = $2, ends_at = $3 where id = $1", [id, at(1, 18), at(1, 22)]);
    expect(await db.rpc(julie, "decide_swap", [r.id, true, null])).toMatchObject({ ok: false, reason: "not_pending" });
    expect((await row(id)).employment_id).toBe(e.ana);
    const [swap] = await db.admin<{ status: string }>("select status from public.shift_swaps where id = $1", [r.id]);
    expect(swap.status).toBe("pending_colleague");
  });

  it("an approved exchange leaves both shifts confirmed", async () => {
    const a = await shift(e.ana, 2, 13, 17);
    const b = await shift(e.ben, 3, 13, 17);
    const r = await db.rpc<{ id: string }>(ana, "request_shift_swap", [a, e.ben, b, null]);
    await db.rpc(ben, "respond_to_swap", [r.id, true]);
    expect(await db.rpc(julie, "decide_swap", [r.id, true, null])).toMatchObject({ ok: true });
    expect(await row(a)).toMatchObject({ employment_id: e.ben, response: "confirmed" });
    expect(await row(b)).toMatchObject({ employment_id: e.ana, response: "confirmed" });
    // ...and a later manager change still resets it
    await db.as(julie, "update public.shifts set starts_at = starts_at + interval '30 minutes' where id = $1", [a]);
    expect((await row(a)).response).toBe("pending");
  });

  it("refuses the same shift twice for the same employee, but allows repeated open shifts", async () => {
    await shift(e.ana, 4, 9, 12);
    await expect(shift(e.ana, 4, 9, 12)).rejects.toThrow(/shifts_no_duplicate/);
    const open = "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, null, $3, $4)";
    await db.as(julie, open, [ids.gat, week(), at(4, 9), at(4, 12)]);
    await db.as(julie, open, [ids.gat, week(), at(4, 9), at(4, 12)]);
  });
});

describe("timesheets, requests, open shifts, cross-company view, notifications", () => {
  let zoe: TestUser; // employee, Gatineau
  let yan: TestUser; // employee at Gatineau (QC company) and Ottawa (ON company)
  const e: Record<string, string> = {};
  const p: Record<string, string> = {};
  const week = () => {
    const d = new Date(`${thisMonday()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 21);
    return d.toISOString().slice(0, 10);
  };
  const at = (day: number, hour: number) => {
    const d = new Date(`${week()}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + day);
    d.setUTCHours(hour);
    return d.toISOString();
  };
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

  beforeAll(async () => {
    // Fake pg_net so notifications can be checked
    await db.admin(`
      create schema if not exists net;
      create table if not exists net.calls (id bigserial primary key, url text, body jsonb);
      create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
        headers jsonb default '{}', timeout_milliseconds integer default 5000) returns bigint
      language sql as $f$ insert into net.calls (url, body) values (url, body) returning id $f$;
    `);
    const people = await db.as<{ id: string; email: string }>(
      tony,
      "insert into public.persons (first_name, last_name, email) values ('Zoe', 'Roy', 'zoe@example.com'), ('Yan', 'Roy', 'yan@example.com') returning id, email",
    );
    for (const x of people) p[x.email.split("@")[0]] = x.id;
    for (const [key, person, company, loc] of [
      ["zoe", p.zoe, ids.coQc, ids.gat],
      ["yanQc", p.yan, ids.coQc, ids.gat],
      ["yanOn", p.yan, ids.coOn, ids.ott],
    ]) {
      const [row] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id) values ($1, $2) returning id", [person, company]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [row.id, loc]);
      e[key] = row.id;
    }
    zoe = await db.createUser("zoe@example.com");
    yan = await db.createUser("yan@example.com");
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now())", [ids.gat, week()]);
    await db.as(tony, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now())", [ids.ott, week()]);
  });

  it("missed punches: employee asks, manager approves, originals are kept", async () => {
    const req = await db.rpc<{ ok: boolean; id: string }>(zoe, "request_punch_correction", [ids.gat, "in", hoursAgo(5), "Oublié en arrivant"]);
    expect(req.ok).toBe(true);
    expect(await db.rpc(zoe, "request_punch_correction", [ids.ott, "in", hoursAgo(5), "x".repeat(5)])).toMatchObject({ reason: "not_assigned" });
    expect(await db.rpc(zoe, "request_punch_correction", [ids.gat, "in", new Date(Date.now() + 3_600_000).toISOString(), "Plus tard"])).toMatchObject({ reason: "future" });
    expect(await db.as(marie, "select * from public.punch_corrections")).toHaveLength(0);
    expect(await db.rpc(zoe, "decide_punch_correction", [req.id, true, null])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "decide_punch_correction", [req.id, true, "OK"])).toMatchObject({ ok: true });
    const [punch] = await db.admin<{ id: string; method: string; flags: string[] }>("select id, method, flags from public.punches where person_id = $1", [p.zoe]);
    expect(punch).toMatchObject({ method: "manual", flags: ["correction"] });

    // Correcting an existing punch keeps the original in the history
    const fix = await db.rpc<{ id: string }>(zoe, "request_punch_correction", [ids.gat, "in", hoursAgo(6), "Arrivée réelle 1 h plus tôt", punch.id]);
    await db.rpc(julie, "decide_punch_correction", [fix.id, true, null]);
    const history = await db.as<{ action: string }>(julie, "select action from public.punch_history where punch_id = $1", [punch.id]);
    expect(history).toEqual([{ action: "update" }]);
    expect(await db.as(zoe, "select id from public.punch_history where punch_id = $1", [punch.id])).toHaveLength(1);

    // A manager adds a forgotten "out"
    expect(await db.rpc(julie, "manager_add_punch", [p.zoe, ids.gat, "out", hoursAgo(1), "Parti sans pointer"])).toMatchObject({ ok: true });
    expect(await db.rpc(julie, "manager_add_punch", [p.zoe, ids.ott, "out", hoursAgo(1), "Pas sa clinique"])).toMatchObject({ ok: false });
    // Notification recorded for the employee
    const notes = await db.admin<{ title: string }>("select title from app.notifications where person_id = $1 order by created_at", [p.zoe]);
    expect(notes.map((n) => n.title)).toContain("Correction de pointage approuvée");
  });

  it("timesheet approvals: payroll people only", async () => {
    const row = [ids.coQc, p.zoe, "2026-11-01", "2026-11-15", 600, 0];
    await expect(
      db.as(zoe, "insert into public.timesheet_approvals (company_id, person_id, period_start, period_end, regular_minutes, overtime_minutes) values ($1, $2, $3, $4, $5, $6)", row),
    ).rejects.toThrow(/row-level security/);
    await db.as(julie, "insert into public.timesheet_approvals (company_id, person_id, period_start, period_end, regular_minutes, overtime_minutes) values ($1, $2, $3, $4, $5, $6)", row);
    expect(await db.as(zoe, "select regular_minutes from public.timesheet_approvals")).toEqual([{ regular_minutes: 600 }]);
  });

  it("time off: request, decision with paid hours, cancel", async () => {
    const r = await db.rpc<{ ok: boolean; id: string }>(zoe, "request_time_off", ["vacation", "2027-01-04", "2027-01-08", null, null, "Ski"]);
    expect(r.ok).toBe(true);
    expect(await db.rpc(zoe, "request_time_off", ["sick", "2027-01-05", "2027-01-04", null, null, null])).toMatchObject({ reason: "invalid_dates" });
    expect(await db.rpc(yan, "decide_time_off", [r.id, true, 40, null])).toMatchObject({ ok: false });
    expect(await db.rpc(julie, "decide_time_off", [r.id, true, 40, "Bonnes vacances"])).toMatchObject({ ok: true });
    const [row] = await db.as<{ status: string; paid_hours: string }>(zoe, "select status, paid_hours from public.time_off_requests where id = $1", [r.id]);
    expect(row).toMatchObject({ status: "approved", paid_hours: "40.00" });
    expect(await db.rpc(zoe, "cancel_time_off", [r.id])).toMatchObject({ ok: true }); // future: can still cancel
    expect(await db.as(marie, "select * from public.time_off_requests")).toHaveLength(0);
  });

  it("availability: new weekly availability replaces the old one when approved", async () => {
    await db.as(zoe, "insert into public.availability_rules (person_id, weekday, start_time, end_time) values ($1, 0, '08:00', '16:00')", [p.zoe]);
    await db.rpc(julie, "decide_availability", [p.zoe, true]);
    await db.as(zoe, "insert into public.availability_rules (person_id, weekday, start_time, end_time) values ($1, 1, '09:00', '17:00')", [p.zoe]);
    expect(await db.rpc(julie, "decide_availability", [p.zoe, true])).toMatchObject({ ok: true });
    const rules = await db.as<{ weekday: number; status: string }>(zoe, "select weekday, status from public.availability_rules where person_id = $1", [p.zoe]);
    expect(rules).toEqual([{ weekday: 1, status: "approved" }]);
  });

  it("open shifts: staff volunteer, a scheduler assigns, others are told no", async () => {
    const [open] = await db.as<{ id: string }>(
      julie,
      "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, null, $3, $4) returning id",
      [ids.gat, week(), at(2, 13), at(2, 17)],
    );
    expect(await db.as(zoe, "select id from public.shifts where id = $1", [open.id])).toHaveLength(1); // visible to staff
    expect(await db.rpc(zoe, "claim_open_shift", [open.id])).toMatchObject({ ok: true });
    expect(await db.rpc(yan, "claim_open_shift", [open.id])).toMatchObject({ ok: true });
    expect(await db.rpc(luc, "claim_open_shift", [open.id])).toMatchObject({ ok: false, reason: "not_assigned" });
    // Not while on approved leave that day
    const day = at(2, 13).slice(0, 10);
    const [leave] = await db.admin<{ id: string }>(
      "insert into public.time_off_requests (account_id, person_id, type, start_date, end_date, status) select account_id, id, 'sick', $2, $2, 'approved' from public.persons where id = $1 returning id",
      [p.zoe, day],
    );
    await db.admin("delete from public.shift_claims where shift_id = $1 and employment_id in (select id from public.employments where person_id = $2)", [open.id, p.zoe]);
    expect(await db.rpc(zoe, "claim_open_shift", [open.id])).toMatchObject({ ok: false, reason: "time_off" });
    await db.admin("delete from public.time_off_requests where id = $1", [leave.id]);
    expect(await db.rpc(zoe, "claim_open_shift", [open.id])).toMatchObject({ ok: true });
    const asked = await db.rpc<{ ok: boolean; notified: number }>(julie, "request_coverage", [open.id]);
    expect(asked.ok).toBe(true);
    expect(asked.notified).toBeGreaterThanOrEqual(2);
    expect(await db.as(julie, "select * from public.shift_claims where shift_id = $1", [open.id])).toHaveLength(2);
    expect(await db.rpc(julie, "assign_open_shift", [open.id, e.zoe])).toMatchObject({ ok: true });
    const [s] = await db.admin<{ employment_id: string; response: string }>("select employment_id, response from public.shifts where id = $1", [open.id]);
    expect(s).toMatchObject({ employment_id: e.zoe, response: "confirmed" });
    const claims = await db.as<{ status: string }>(yan, "select status from public.shift_claims where shift_id = $1", [open.id]);
    expect(claims).toEqual([{ status: "refused" }]);
    expect(await db.rpc(julie, "assign_open_shift", [open.id, e.yanQc])).toMatchObject({ ok: false, reason: "not_open" });
  });

  it("one schedule across companies: a QC manager sees the person's Ontario shifts", async () => {
    await db.as(tony, "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5)", [
      ids.ott, week(), e.yanOn, at(3, 13), at(3, 17),
    ]);
    // Julie can't read Ottawa shifts directly...
    expect(await db.as(julie, "select id from public.shifts where location_id = $1", [ids.ott])).toHaveLength(0);
    // ...but sees when the people she schedules are busy elsewhere
    const busy = await db.rpc<{ shifts: { location_id: string }[]; employments: { company_id: string }[] }>(julie, "busy_shifts", [
      [p.yan, ids.luc], at(0, 0), at(7, 0),
    ]);
    expect(busy.shifts.map((x) => x.location_id)).toContain(ids.ott);
    expect(busy.employments.map((x) => x.company_id).sort()).toEqual([ids.coOn, ids.coQc].sort());
    // Luc doesn't work at her clinic: nothing about him
    expect(busy.employments.every((x) => x.company_id !== ids.coOn || busy.shifts.length > 0)).toBe(true);
    const lucOnly = await db.rpc<{ shifts: unknown[]; employments: unknown[] }>(julie, "busy_shifts", [[ids.luc], at(0, 0), at(7, 0)]);
    expect(lucOnly).toEqual({ shifts: [], employments: [] });
  });

  it("schedule changes are pushed to the people concerned, in their language", async () => {
    expect(await db.rpc(yan, "register_push_token", ["ExponentPushToken[abcdefghijklmn]", "ios"])).toMatchObject({ ok: true });
    expect(await db.rpc(yan, "register_push_token", ["not-a-token", "ios"])).toMatchObject({ ok: false });
    await db.rpc(yan, "set_my_locale", ["en-CA"]);
    await db.admin("delete from net.calls");
    const [shift] = await db.as<{ id: string }>(
      julie,
      "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5) returning id",
      [ids.gat, week(), e.yanQc, at(4, 13), at(4, 17)],
    );
    await db.as(julie, "update public.shifts set ends_at = $2 where id = $1", [shift.id, at(4, 18)]);
    await db.as(julie, "delete from public.shifts where id = $1", [shift.id]);
    const calls = await db.admin<{ body: { to: string; title: string; body: string }[] }>("select body from net.calls order by id");
    expect(calls.map((c) => c.body[0].title)).toEqual(["New shift", "Shift changed", "Shift cancelled"]);
    expect(calls[0].body[0].to).toBe("ExponentPushToken[abcdefghijklmn]");
    expect(calls[1].body[0].body).toMatch(/Gatineau.*\(was /);
    // Draft weeks don't notify
    const draft = new Date(`${week()}T12:00:00Z`);
    draft.setUTCDate(draft.getUTCDate() + 7);
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start) values ($1, $2)", [ids.gat, draft.toISOString().slice(0, 10)]);
    await db.admin("delete from net.calls");
    const d = new Date(draft);
    d.setUTCHours(13);
    const d2 = new Date(draft);
    d2.setUTCHours(17);
    await db.as(julie, "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5)", [
      ids.gat, draft.toISOString().slice(0, 10), e.yanQc, d.toISOString(), d2.toISOString(),
    ]);
    expect(await db.admin("select * from net.calls")).toHaveLength(0);
    // Publishing that week notifies once
    await db.as(julie, "update public.schedule_weeks set status = 'published', published_at = now() where location_id = $1 and week_start = $2", [
      ids.gat, draft.toISOString().slice(0, 10),
    ]);
    const published = await db.admin<{ body: { title: string }[] }>("select body from net.calls");
    expect(published.map((c) => c.body[0].title)).toEqual(["Schedule published"]);
    expect(await db.rpc(yan, "unregister_push_token", ["ExponentPushToken[abcdefghijklmn]"])).toMatchObject({ ok: true, removed: 1 });
  });

  it("coverage rules and credentials follow permissions", async () => {
    const [pos] = await db.as<{ id: string }>(julie, "insert into public.job_roles (name_fr, name_en) values ('Réceptionniste', 'Receptionist') returning id");
    await db.as(julie, "insert into public.coverage_rules (location_id, job_role_id, start_time, end_time, min_count) values ($1, $2, '08:00', '17:00', 1)", [ids.gat, pos.id]);
    await expect(
      db.as(julie, "insert into public.coverage_rules (location_id, job_role_id, start_time, end_time) values ($1, $2, '08:00', '17:00')", [ids.ott, pos.id]),
    ).rejects.toThrow(/row-level security/);
    await db.as(julie, "insert into public.credentials (person_id, name, expires_on) values ($1, 'Permis OPPQ', '2027-03-31')", [p.zoe]);
    await expect(db.as(zoe, "insert into public.credentials (person_id, name) values ($1, 'Faux')", [p.zoe])).rejects.toThrow(/row-level security/);
    expect(await db.as(zoe, "select name from public.credentials")).toEqual([{ name: "Permis OPPQ" }]);
    expect(await db.as(luc, "select name from public.credentials")).toHaveLength(0);
  });

  it("positions: one per name; exchanges, volunteering and 'ask the team' respect them", async () => {
    await expect(db.as(julie, "insert into public.job_roles (name_fr, name_en) values (' réceptionniste ', 'Front desk')")).rejects.toThrow(/job_roles_account_name_key/);
    const [pod] = await db.as<{ id: string }>(julie, "insert into public.job_roles (name_fr, name_en) values ('Podiatre', 'Podiatrist') returning id");
    const [rec] = await db.as<{ id: string }>(julie, "select id from public.job_roles where name_fr = 'Réceptionniste'");
    await db.as(tony, "update public.employments set job_role_id = $1 where id = $2", [rec.id, e.zoe]);
    await db.as(tony, "update public.employments set job_role_id = $1 where id in ($2, $3)", [pod.id, e.yanQc, e.yanOn]);

    // Open podiatrist shift: the receptionist can't volunteer and isn't asked
    const [open] = await db.as<{ id: string }>(
      julie,
      "insert into public.shifts (location_id, week_start, employment_id, job_role_id, starts_at, ends_at) values ($1, $2, null, $3, $4, $5) returning id",
      [ids.gat, week(), pod.id, at(5, 13), at(5, 17)],
    );
    expect(await db.rpc(zoe, "claim_open_shift", [open.id])).toMatchObject({ ok: false, reason: "wrong_position" });
    expect(await db.rpc(yan, "claim_open_shift", [open.id])).toMatchObject({ ok: true });
    await db.rpc(julie, "request_coverage", [open.id]);
    const asked = await db.admin<{ person_id: string }>("select person_id from app.notifications where data ->> 'shift_id' = $1", [open.id]);
    expect(asked.map((x) => x.person_id)).toContain(p.yan);
    expect(asked.map((x) => x.person_id)).not.toContain(p.zoe);

    // The receptionist's shift can't be given to the podiatrist
    const [mine] = await db.as<{ id: string }>(
      julie,
      "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5) returning id",
      [ids.gat, week(), e.zoe, at(4, 13), at(4, 17)],
    );
    const cands = await db.rpc<{ ok: boolean; colleagues: { person_id: string }[] }>(zoe, "swap_candidates", [mine.id]);
    expect(cands.ok).toBe(true);
    expect(cands.colleagues.map((c) => c.person_id)).not.toContain(p.yan);
    expect(await db.rpc(zoe, "request_shift_swap", [mine.id, e.yanQc, null, null])).toMatchObject({ ok: false, reason: "wrong_position" });
  });
});

describe("phase 1: changed shifts, copy week, cross-company privacy", () => {
  let gina: TestUser; // employee, Gatineau
  let hugo: TestUser; // employee, Gatineau
  let olivia: TestUser; // clinic manager, Ottawa only
  const e: Record<string, string> = {};
  const p: Record<string, string> = {};
  const weekN = (n: number) => {
    const d = new Date(`${thisMonday()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 7 * n);
    return d.toISOString().slice(0, 10);
  };
  const W1 = () => weekN(6);
  const at = (day: number, hour: number, week = W1()) => {
    const d = new Date(`${week}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + day);
    d.setUTCHours(hour);
    return d.toISOString();
  };
  const add = async (emp: string | null, day: number, from: number, to: number, week = W1(), loc = ids.gat) =>
    (
      await db.as<{ id: string }>(
        loc === ids.gat ? julie : tony,
        "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5) returning id",
        [loc, week, emp, at(day, from, week), at(day, to, week)],
      )
    )[0].id;
  const swap = async (id: string) => (await db.admin<{ status: string; colleague_responded_at: string | null }>("select status, colleague_responded_at from public.shift_swaps where id = $1", [id]))[0];
  const row = async (id: string) => (await db.admin<{ employment_id: string; response: string }>("select employment_id, response from public.shifts where id = $1", [id]))[0];
  const notes = (swapId: string) => db.admin<{ person_id: string; title: string; body: string }>("select person_id, title, body from app.notifications where data ->> 'swap_id' = $1 order by created_at", [swapId]);

  beforeAll(async () => {
    const people = await db.as<{ id: string; email: string }>(
      tony,
      `insert into public.persons (first_name, last_name, email) values
         ('Gina', 'Roy', 'gina@example.com'), ('Hugo', 'Roy', 'hugo@example.com'),
         ('Olivia', 'Chen', 'olivia@example.com'), ('Paul', 'Roy', 'paul.r@example.com')
       returning id, email`,
    );
    for (const x of people) p[x.email.split("@")[0].replace(".r", "")] = x.id;
    const hire = async (who: string, company: string, loc: string, extra = "") =>
      (
        await db.as<{ id: string }>(
          tony,
          `insert into public.employments (person_id, company_id${extra ? ", hourly_rate_cents" : ""}) values ($1, $2${extra ? ", 3150" : ""}) returning id`,
          [p[who], company],
        )
      )[0].id;
    e.gina = await hire("gina", ids.coQc, ids.gat);
    e.hugo = await hire("hugo", ids.coQc, ids.gat);
    e.paulQc = await hire("paul", ids.coQc, ids.gat, "rate");
    e.paulOn = await hire("paul", ids.coOn, ids.ott);
    for (const [emp, loc] of [[e.gina, ids.gat], [e.hugo, ids.gat], [e.paulQc, ids.gat], [e.paulOn, ids.ott]]) {
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [emp, loc]);
    }
    await db.as(tony, "insert into public.role_assignments (person_id, role, location_id) values ($1, 'clinic_manager', $2)", [p.olivia, ids.ott]);
    gina = await db.createUser("gina@example.com");
    hugo = await db.createUser("hugo@example.com");
    olivia = await db.createUser("olivia@example.com");
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now())", [ids.gat, W1()]);
  });

  it("exchange agreed, then the offered shift's hours change: back to the colleague, who is told", async () => {
    const a = await add(e.gina, 0, 13, 17);
    const r = await db.rpc<{ ok: boolean; id: string }>(gina, "request_shift_swap", [a, e.hugo, null, null]);
    expect(await db.rpc(hugo, "respond_to_swap", [r.id, true])).toMatchObject({ ok: true });
    expect((await swap(r.id)).status).toBe("pending_manager");

    await db.as(julie, "update public.shifts set ends_at = $2 where id = $1", [a, at(0, 19)]);
    expect(await swap(r.id)).toMatchObject({ status: "pending_colleague", colleague_responded_at: null });
    expect(await db.rpc(julie, "decide_swap", [r.id, true, null])).toMatchObject({ ok: false, reason: "not_pending" });
    const [newWhen] = await db.admin<{ w: string }>("select app.fmt_when(starts_at, ends_at, 'America/Toronto', 'fr-CA') as w from public.shifts where id = $1", [a]);
    const told = (await notes(r.id)).filter((n) => n.title === "Échange à reconfirmer");
    expect(told).toHaveLength(1);
    expect(told[0].person_id).toBe(p.hugo);
    expect(told[0].body).toContain(newWhen.w); // the new hours, not the old ones

    expect(await db.rpc(hugo, "respond_to_swap", [r.id, true])).toMatchObject({ ok: true });
    expect(await db.rpc(julie, "decide_swap", [r.id, true, null])).toMatchObject({ ok: true });
    expect(await row(a)).toMatchObject({ employment_id: e.hugo, response: "confirmed" });
  });

  it("the shift asked in return changes, or the offered shift goes to someone else: cancelled, both told", async () => {
    const a = await add(e.gina, 1, 13, 17);
    const b = await add(e.hugo, 2, 13, 17);
    const r = await db.rpc<{ id: string }>(gina, "request_shift_swap", [a, e.hugo, b, null]);
    await db.rpc(hugo, "respond_to_swap", [r.id, true]);
    await db.as(julie, "update public.shifts set starts_at = $2 where id = $1", [b, at(2, 14)]);
    expect((await swap(r.id)).status).toBe("cancelled");
    expect((await notes(r.id)).filter((n) => n.title === "Échange annulé").map((n) => n.person_id).sort()).toEqual([p.gina, p.hugo].sort());

    const c = await add(e.gina, 3, 13, 17);
    const r2 = await db.rpc<{ id: string }>(gina, "request_shift_swap", [c, e.hugo, null, null]);
    await db.as(julie, "update public.shifts set employment_id = $2 where id = $1", [c, e.paulQc]);
    expect((await swap(r2.id)).status).toBe("cancelled");
    // The requester cancelling her own request: only the colleague is told
    const d = await add(e.gina, 4, 13, 17);
    const r3 = await db.rpc<{ id: string }>(gina, "request_shift_swap", [d, e.hugo, null, null]);
    await db.rpc(gina, "cancel_swap", [r3.id]);
    expect((await notes(r3.id)).filter((n) => n.title === "Échange annulé").map((n) => n.person_id)).toEqual([p.hugo]);
  });

  it("copy week: twice, or two managers at once, gives the same result as once; identical open shifts are kept", async () => {
    const from = weekN(9);
    const to = weekN(10);
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start) values ($1, $2)", [ids.gat, from]);
    await add(e.gina, 0, 13, 21, from);
    await add(null, 1, 13, 17, from);
    await add(null, 1, 13, 17, from); // two identical open shifts on purpose
    await add(e.hugo, 4, 23, 30, from); // overnight
    const count = async () => Number((await db.admin<{ n: string }>("select count(*) as n from public.shifts where location_id = $1 and week_start = $2", [ids.gat, to]))[0].n);

    expect(await db.rpc(gina, "copy_week", [ids.gat, from, to])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(olivia, "copy_week", [ids.gat, from, to])).toMatchObject({ ok: false, reason: "not_allowed" });

    expect(await db.rpc(julie, "copy_week", [ids.gat, from, to])).toMatchObject({ ok: true, copied: 4, source: 4 });
    expect(await db.rpc(julie, "copy_week", [ids.gat, from, to])).toMatchObject({ ok: true, copied: 0 });
    expect(await count()).toBe(4);

    await db.admin("delete from public.shifts where location_id = $1 and week_start = $2", [ids.gat, to]);
    const both = await Promise.all([db.rpcConcurrent<{ copied: number }>(julie, "copy_week", [ids.gat, from, to]), db.rpcConcurrent<{ copied: number }>(tony, "copy_week", [ids.gat, from, to])]);
    expect(both.map((x) => x.copied).sort()).toEqual([0, 4]);
    expect(await count()).toBe(4);
    const open = await db.admin<{ n: string }>("select count(*) as n from public.shifts where location_id = $1 and week_start = $2 and employment_id is null", [ids.gat, to]);
    expect(Number(open[0].n)).toBe(2);
  });

  it("copy week keeps local clock times across a daylight-saving change, overnight shifts included", async () => {
    // Daylight saving starts Sunday 2027-03-14 in Gatineau
    await db.as(julie, "insert into public.schedule_weeks (location_id, week_start) values ($1, '2027-03-08')", [ids.gat]);
    const ins = "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, '2027-03-08', $2, $3, $4)";
    await db.as(julie, ins, [ids.gat, e.gina, "2027-03-08 09:00-05", "2027-03-08 17:00-05"]);
    await db.as(julie, ins, [ids.gat, e.hugo, "2027-03-12 22:00-05", "2027-03-13 06:00-05"]);
    expect(await db.rpc(julie, "copy_week", [ids.gat, "2027-03-08", "2027-03-15"])).toMatchObject({ ok: true, copied: 2 });
    const rows = await db.admin<{ s: string; e: string }>(
      "select to_char(starts_at at time zone 'America/Toronto', 'YYYY-MM-DD HH24:MI') as s, to_char(ends_at at time zone 'America/Toronto', 'YYYY-MM-DD HH24:MI') as e from public.shifts where week_start = '2027-03-15' order by starts_at",
    );
    expect(rows).toEqual([
      { s: "2027-03-15 09:00", e: "2027-03-15 17:00" },
      { s: "2027-03-19 22:00", e: "2027-03-20 06:00" },
    ]);
  });

  it("an Ottawa manager sees that someone is busy in Gatineau, but nothing private about that job", async () => {
    await db.as(julie, "update public.employments set job_role_id = (select id from public.job_roles where name_fr = 'Réceptionniste') where id = $1", [e.paulQc]);
    const g = await add(e.paulQc, 0, 13, 21);
    await db.as(julie, "update public.shifts set notes = 'Formation confidentielle' where id = $1", [g]);
    // No direct access to the Gatineau shift or employment (pay, position)
    expect(await db.as(olivia, "select id from public.shifts where id = $1", [g])).toHaveLength(0);
    await expect(db.as(olivia, "select hourly_rate_cents from public.employments where id = $1", [e.paulQc])).rejects.toThrow(/permission denied/);
    // ...but the conflict is visible
    const busy = await db.rpc<{ shifts: Record<string, unknown>[]; employments: Record<string, unknown>[] }>(olivia, "busy_shifts", [[p.paul], at(0, 0), at(7, 0)]);
    const there = busy.shifts.find((x) => x.id === g)!;
    expect(there).toMatchObject({ location_id: ids.gat, starts_at: expect.any(String), ends_at: expect.any(String) });
    expect(Object.keys(there)).not.toContain("notes");
    expect(Object.keys(there)).not.toContain("job_role_id");
    for (const emp of busy.employments) {
      expect(Object.keys(emp).sort()).toEqual(["company_id", "id", "location_ids", "person_id"]);
    }
    // She schedules Paul in Ottawa at the same time: the schedule checks flag the overlap as an error
    const { validateSchedule } = await import("../../packages/rules/src/index");
    const mine = { id: "new", employmentId: e.paulOn, locationId: ids.ott, startsAt: new Date(at(0, 15)), endsAt: new Date(at(0, 19)), unpaidBreakMinutes: 0 };
    const result = validateSchedule({
      locations: [
        { id: ids.gat, companyId: ids.coQc, province: "QC", timezone: "America/Toronto" },
        { id: ids.ott, companyId: ids.coOn, province: "ON", timezone: "America/Toronto" },
      ],
      employments: busy.employments.map((x) => ({ id: x.id as string, personId: x.person_id as string, companyId: x.company_id as string, locationIds: x.location_ids as string[] })),
      shifts: [
        mine,
        ...busy.shifts.map((x) => ({ id: x.id as string, employmentId: x.employment_id as string, locationId: x.location_id as string, startsAt: new Date(x.starts_at as string), endsAt: new Date(x.ends_at as string), unpaidBreakMinutes: x.unpaid_break_minutes as number })),
      ],
      weeks: [W1()],
      now: new Date(),
    });
    const overlap = result.issues.find((i) => i.code === "shift_overlap");
    expect(overlap?.severity).toBe("error");
    expect(overlap?.shiftIds.sort()).toEqual(["new", g].sort());
  });
});

describe("phase 2: availability, leave, coverage, templates, acknowledgements", () => {
  let mia: TestUser; // clinic manager, Aylmer
  let sam: TestUser; // schedule-only role at Aylmer
  let ava: TestUser; // assistant, Aylmer
  let bea: TestUser; // assistant, Aylmer
  let cal: TestUser; // assistant, Aylmer
  const e: Record<string, string> = {};
  const p: Record<string, string> = {};
  const r: Record<string, string> = {};
  const weekN = (n: number) => {
    const d = new Date(`${thisMonday()}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 7 * n);
    return d.toISOString().slice(0, 10);
  };
  const W = () => weekN(12);
  // Local Gatineau/Aylmer time (EST in these test weeks is not guaranteed, so use the database to convert)
  const local = async (date: string, time: string) =>
    (await db.admin<{ t: string }>("select (($1::date + $2::time) at time zone 'America/Toronto')::text as t", [date, time]))[0].t;
  const dayOf = (week: string, d: number) => {
    const x = new Date(`${week}T12:00:00Z`);
    x.setUTCDate(x.getUTCDate() + d);
    return x.toISOString().slice(0, 10);
  };
  const shiftAt = async (emp: string | null, week: string, d: number, from: string, to: string, role: string | null = null) =>
    (
      await db.as<{ id: string }>(
        mia,
        "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at, job_role_id) values ($1, $2, $3, $4, $5, $6) returning id",
        [ids.ayl, week, emp, await local(dayOf(week, d), from), await local(dayOf(week, to <= from ? d + 1 : d), to), role],
      )
    )[0].id;
  const notesFor = (person: string, title: string) =>
    db.admin<{ body: string }>("select body from app.notifications where person_id = $1 and title = $2 order by created_at", [person, title]);

  beforeAll(async () => {
    const [ayl] = await db.as<{ id: string }>(tony, "insert into public.locations (company_id, name, province) values ($1, 'Aylmer', 'QC') returning id", [ids.coQc]);
    ids.ayl = ayl.id;
    const [asst] = await db.as<{ id: string }>(tony, "insert into public.job_roles (name_fr, name_en) values ('Assistante', 'Assistant') returning id");
    r.asst = asst.id;
    r.rec = (await db.as<{ id: string }>(tony, "select id from public.job_roles where name_fr = 'Réceptionniste'"))[0].id;
    const people = await db.as<{ id: string; email: string }>(
      tony,
      `insert into public.persons (first_name, last_name, email) values
         ('Mia', 'Roy', 'mia@example.com'), ('Sam', 'Roy', 'sam@example.com'), ('Ava', 'Roy', 'ava@example.com'),
         ('Bea', 'Roy', 'bea@example.com'), ('Cal', 'Roy', 'cal@example.com'), ('Dan', 'Roy', 'dan@example.com')
       returning id, email`,
    );
    for (const x of people) p[x.email.split("@")[0]] = x.id;
    await db.as(tony, "insert into public.role_assignments (person_id, role, location_id) values ($1, 'clinic_manager', $2)", [p.mia, ids.ayl]);
    const [role] = await db.as<{ id: string }>(tony, "insert into public.custom_roles (company_id, name, permissions) values ($1, 'Horaires Aylmer', '{schedule}') returning id", [ids.coQc]);
    await db.as(tony, "insert into public.custom_role_assignments (person_id, custom_role_id, location_id) values ($1, $2, $3)", [p.sam, role.id, ids.ayl]);
    for (const [who, jr] of [["ava", r.asst], ["bea", r.asst], ["cal", r.asst], ["dan", r.rec]] as const) {
      const [emp] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id, job_role_id) values ($1, $2, $3) returning id", [p[who], ids.coQc, jr]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [emp.id, ids.ayl]);
      e[who] = emp.id;
    }
    mia = await db.createUser("mia@example.com");
    sam = await db.createUser("sam@example.com");
    ava = await db.createUser("ava@example.com");
    bea = await db.createUser("bea@example.com");
    cal = await db.createUser("cal@example.com");
    await db.as(mia, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now())", [ids.ayl, W()]);
  });

  it("acceptance 1: Friday afternoon off → gap, approval frees the shift, two accept at once, one gets it", async () => {
    const friday = await shiftAt(e.ava, W(), 4, "13:00", "17:00", null);
    await shiftAt(e.bea, W(), 4, "08:00", "12:00");
    await shiftAt(e.cal, W(), 3, "13:00", "17:00");
    const types = await db.as<{ id: string; name_fr: string }>(ava, "select id, name_fr from public.leave_types where active order by sort");
    expect(types.map((x) => x.name_fr)).toEqual(["Vacances", "Maladie", "Personnel", "Sans solde", "Autre"]);
    const personal = types.find((x) => x.name_fr === "Personnel")!.id;

    const req = await db.rpc<{ ok: boolean; id: string }>(ava, "request_leave", [personal, dayOf(W(), 4), dayOf(W(), 4), "12:30", "17:00", "Rendez-vous médical"]);
    expect(req.ok).toBe(true);
    expect(await db.rpc(ava, "request_leave", [personal, dayOf(W(), 4), dayOf(W(), 4), "14:00", "15:00", null])).toMatchObject({ ok: false, reason: "overlaps" });

    // The reason: Ava and her manager; not the schedule-only role, not a colleague
    expect(await db.as(ava, "select reason from public.time_off_reasons where request_id = $1", [req.id])).toEqual([{ reason: "Rendez-vous médical" }]);
    expect(await db.as(mia, "select reason from public.time_off_reasons where request_id = $1", [req.id])).toHaveLength(1);
    expect(await db.as(sam, "select reason from public.time_off_reasons where request_id = $1", [req.id])).toHaveLength(0);
    expect(await db.as(bea, "select reason from public.time_off_reasons where request_id = $1", [req.id])).toHaveLength(0);
    expect((await db.as<{ note: string | null }>(sam, "select note from public.time_off_requests where id = $1", [req.id]))[0].note).toBeNull();

    // Before deciding: the shifts concerned
    const impact = await db.rpc<{ ok: boolean; shifts: { id: string; can_schedule: boolean }[] }>(mia, "time_off_impact", [req.id]);
    expect(impact.shifts).toEqual([expect.objectContaining({ id: friday, can_schedule: true })]);

    const decided = await db.rpc<{ ok: boolean; released: string[] }>(mia, "decide_leave", [req.id, true, 4.5, "OK, bon rendez-vous", true]);
    expect(decided).toEqual({ ok: true, released: [friday] });
    expect((await db.admin<{ employment_id: string | null; job_role_id: string }>("select employment_id, job_role_id from public.shifts where id = $1", [friday]))[0])
      .toEqual({ employment_id: null, job_role_id: r.asst });
    expect((await notesFor(p.ava, "Congé approuvé")).length).toBe(1);
    expect((await notesFor(p.ava, "Quart retiré")).length).toBe(1);

    // Offer to everyone eligible: the other assistants; not the receptionist, not Ava (on leave)
    const offer = await db.rpc<{ ok: boolean; offer_id: string; invited: number; skipped: { employment_id: string; reason: string }[] }>(mia, "offer_shift", [friday, null]);
    expect(offer.invited).toBe(2);
    expect(Object.fromEntries(offer.skipped.map((x) => [x.employment_id, x.reason]))).toEqual({ [e.dan]: "wrong_position", [e.ava]: "time_off" });
    expect((await notesFor(p.bea, "Quart offert")).length).toBe(1);
    expect(await db.rpc(sam, "offer_shift", [friday, null])).toMatchObject({ ok: true, invited: 0 }); // already invited
    const mine = await db.rpc<{ offer_id: string; status: string }[]>(bea, "my_offers");
    expect(mine).toEqual([expect.objectContaining({ offer_id: offer.offer_id, status: "invited" })]);

    const before = { bea: (await notesFor(p.bea, "Nouveau quart")).length, cal: (await notesFor(p.cal, "Nouveau quart")).length };
    // Both accept at the same moment
    const [a, b] = await Promise.all([
      db.rpcConcurrent<{ ok: boolean; reason?: string }>(bea, "respond_to_offer", [offer.offer_id, true]),
      db.rpcConcurrent<{ ok: boolean; reason?: string }>(cal, "respond_to_offer", [offer.offer_id, true]),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((x) => !x.ok)?.reason).toBe("taken");
    const winner = a.ok ? "bea" : "cal";
    const user = (who: string) => (who === "bea" ? bea : cal);
    const loser = a.ok ? "cal" : "bea";
    expect((await db.admin<{ employment_id: string; response: string }>("select employment_id, response from public.shifts where id = $1", [friday]))[0])
      .toEqual({ employment_id: e[winner], response: "confirmed" });
    expect((await db.admin<{ status: string }>("select status from public.coverage_offers where id = $1", [offer.offer_id]))[0].status).toBe("filled");
    expect((await notesFor(p[winner], "Nouveau quart")).length).toBe(before[winner] + 1);
    expect((await notesFor(p[loser], "Nouveau quart")).length).toBe(before[loser]);
    expect((await notesFor(p[loser], "Quart déjà pourvu")).length).toBe(1);
    expect((await notesFor(p.mia, "Remplacement trouvé")).length).toBe(1);
    expect(await db.rpc(user(loser), "respond_to_offer", [offer.offer_id, true])).toMatchObject({ ok: false, reason: "taken" });
  });

  it("a partial-day leave frees only its hours: the person keeps the rest of the shift", async () => {
    const day = await shiftAt(e.cal, W(), 1, "08:00", "17:00");
    await db.admin("update public.shifts set unpaid_break_minutes = 30 where id = $1", [day]);
    const [personal] = await db.as<{ id: string }>(cal, "select id from public.leave_types where name_fr = 'Personnel'");
    const req = await db.rpc<{ ok: boolean; id: string }>(cal, "request_leave", [personal.id, dayOf(W(), 1), dayOf(W(), 1), "13:00", "17:00", null]);
    const decided = await db.rpc<{ ok: boolean; released: string[] }>(mia, "decide_leave", [req.id, true, 4, null, true]);
    expect(decided.ok).toBe(true);
    expect(decided.released).toHaveLength(1);
    expect(decided.released[0]).not.toBe(day);
    const fmt = "to_char(starts_at at time zone 'America/Toronto', 'HH24:MI') || '-' || to_char(ends_at at time zone 'America/Toronto', 'HH24:MI')";
    const [kept] = await db.admin<{ employment_id: string; hours: string; unpaid_break_minutes: number }>(`select employment_id, ${fmt} as hours, unpaid_break_minutes from public.shifts where id = $1`, [day]);
    expect(kept).toEqual({ employment_id: e.cal, hours: "08:00-13:00", unpaid_break_minutes: 30 });
    const [freed] = await db.admin<{ employment_id: string | null; hours: string; job_role_id: string }>(`select employment_id, ${fmt} as hours, job_role_id from public.shifts where id = $1`, [decided.released[0]]);
    expect(freed).toEqual({ employment_id: null, hours: "13:00-17:00", job_role_id: r.asst });
  });

  it("an open shift assigned by the manager closes its offer and tells the people invited", async () => {
    const open = await shiftAt(null, W(), 2, "09:00", "12:00", r.asst);
    const offer = await db.rpc<{ offer_id: string; invited: number }>(mia, "offer_shift", [open, [e.bea, e.cal, e.dan]]);
    expect(offer.invited).toBe(2);
    expect(await db.rpc(mia, "assign_open_shift", [open, e.ava])).toMatchObject({ ok: true });
    expect((await db.admin<{ status: string }>("select status from public.coverage_offers where id = $1", [offer.offer_id]))[0].status).toBe("filled");
    expect((await notesFor(p.cal, "Quart déjà pourvu")).length).toBeGreaterThan(0);
    expect(await db.rpc(bea, "respond_to_offer", [offer.offer_id, true])).toMatchObject({ ok: false, reason: "taken" });
  });

  it("a new weekly availability replaces the approved one from its start date, keeping the old one", async () => {
    await db.as(ava, "insert into public.availability_rules (person_id, weekday, start_time, end_time, effective_from) values ($1, 0, '08:00', '16:00', '2027-01-04')", [p.ava]);
    await db.rpc(mia, "decide_availability", [p.ava, true]);
    await db.as(
      ava,
      "insert into public.availability_rules (person_id, weekday, start_time, end_time, effective_from, every_weeks, anchor_week, location_ids, kind) values ($1, 1, '09:00', '17:00', '2027-02-01', 2, '2027-02-01', $2, 'available'), ($1, 2, '00:00', '23:59', '2027-02-01', 1, null, null, 'unavailable')",
      [p.ava, [ids.ayl]],
    );
    await expect(
      db.as(ava, "insert into public.availability_rules (person_id, weekday, start_time, end_time, location_ids) values ($1, 3, '09:00', '17:00', $2)", [p.ava, [ids.ott]]),
    ).rejects.toThrow(/not one of this person/);
    expect(await db.rpc(mia, "decide_availability", [p.ava, true])).toMatchObject({ ok: true });
    const rows = await db.admin<{ weekday: number; effective_from: string; effective_to: string | null; status: string }>(
      "select weekday, effective_from::text, effective_to::text, status from public.availability_rules where person_id = $1 order by weekday",
      [p.ava],
    );
    expect(rows).toEqual([
      { weekday: 0, effective_from: "2027-01-04", effective_to: "2027-01-31", status: "approved" },
      { weekday: 1, effective_from: "2027-02-01", effective_to: null, status: "approved" },
      { weekday: 2, effective_from: "2027-02-01", effective_to: null, status: "approved" },
    ]);
    // One-off unavailability, decided separately
    const [x] = await db.as<{ id: string }>(ava, "insert into public.availability_exceptions (person_id, date, end_date, kind) values ($1, '2027-03-01', '2027-03-03', 'unavailable') returning id", [p.ava]);
    expect(await db.rpc(bea, "decide_availability_exception", [x.id, true])).toMatchObject({ ok: false });
    expect(await db.rpc(sam, "decide_availability_exception", [x.id, true])).toMatchObject({ ok: true });
  });

  it("templates and rotations: save weeks, apply them, repeat safely; someone who left becomes an open shift", async () => {
    const A = weekN(14);
    const B = weekN(15);
    await db.as(mia, "insert into public.schedule_weeks (location_id, week_start) values ($1, $2), ($1, $3)", [ids.ayl, A, B]);
    await shiftAt(e.bea, A, 0, "08:00", "16:00");
    await shiftAt(e.cal, B, 0, "08:00", "16:00");
    await shiftAt(null, A, 1, "22:00", "06:00", r.asst); // overnight open shift
    const saved = await db.rpc<{ ok: boolean; id: string; shifts: number }>(mia, "save_template", [ids.ayl, "Rotation A/B", A, 2]);
    expect(saved).toMatchObject({ ok: true, shifts: 3 });
    expect(await db.rpc(bea, "save_template", [ids.ayl, "X", A, 1])).toMatchObject({ ok: false, reason: "not_allowed" });

    const from = weekN(20);
    const applied = await db.rpc<{ added: number }>(mia, "apply_template", [saved.id, from, 4, A]);
    expect(applied.added).toBe(6); // weeks A, B, A, B
    expect(await db.rpc(mia, "apply_template", [saved.id, from, 4, A])).toMatchObject({ added: 0 });
    const monday = await db.admin<{ who: string | null }>(
      "select e.person_id::text as who from public.shifts s left join public.employments e on e.id = s.employment_id where s.location_id = $1 and s.week_start = any ($2::date[]) and extract(isodow from s.starts_at at time zone 'America/Toronto') = 1 order by s.week_start",
      [ids.ayl, [from, weekN(21), weekN(22), weekN(23)]],
    );
    expect(monday.map((x) => x.who)).toEqual([p.bea, p.cal, p.bea, p.cal]);
    const overnight = await db.admin<{ s: string; e: string }>(
      "select to_char(starts_at at time zone 'America/Toronto', 'HH24:MI') as s, to_char(ends_at at time zone 'America/Toronto', 'YYYY-MM-DD HH24:MI') as e from public.shifts where location_id = $1 and week_start = $2 and employment_id is null",
      [ids.ayl, from],
    );
    expect(overnight).toEqual([{ s: "22:00", e: `${dayOf(from, 2)} 06:00` }]);

    // Cal leaves: next time the rotation is applied, his shift is added as an open assistant shift
    await db.as(tony, "update public.employments set end_date = current_date where id = $1", [e.cal]);
    await db.rpc(mia, "apply_template", [saved.id, weekN(25), 1, A]); // week index 1 → week B
    const later = await db.admin<{ employment_id: string | null; job_role_id: string | null }>(
      "select employment_id, job_role_id from public.shifts where location_id = $1 and week_start = $2",
      [ids.ayl, weekN(25)],
    );
    expect(later).toEqual([{ employment_id: null, job_role_id: r.asst }]);
    await db.as(tony, "update public.employments set end_date = null where id = $1", [e.cal]);
  });

  it("recurring shifts: every week until a date, safe to repeat", async () => {
    const start = dayOf(weekN(30), 2);
    const until = dayOf(weekN(33), 2);
    const args = [ids.ayl, e.dan, null, start, "09:00", "13:00", 0, 1, until];
    expect(await db.rpc(mia, "create_recurring_shifts", args)).toMatchObject({ ok: true, added: 4 });
    expect(await db.rpc(mia, "create_recurring_shifts", args)).toMatchObject({ ok: true, added: 0 });
    // every 2 weeks to week 40: weeks 30 and 32 exist already, 34–40 are added
    expect(await db.rpc(mia, "create_recurring_shifts", [ids.ayl, e.dan, null, start, "09:00", "13:00", 0, 2, dayOf(weekN(40), 2)])).toMatchObject({ added: 4 });
    expect(await db.rpc(mia, "create_recurring_shifts", [ids.ott, e.dan, null, start, "09:00", "13:00", 0, 1, until])).toMatchObject({ ok: false, reason: "not_allowed" });
  });

  it("schedulers see shifts not yet acknowledged and can remind, at most once an hour; acknowledging isn't a change", async () => {
    const soon = weekN(2);
    await db.as(mia, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now())", [ids.ayl, soon]);
    const s = await shiftAt(e.dan, soon, 1, "09:00", "12:00");
    const list = await db.rpc<{ id: string }[]>(mia, "unacknowledged_shifts");
    expect(list.map((x) => x.id)).toContain(s);
    expect((await db.rpc<{ id: string }[]>(julie, "unacknowledged_shifts")).map((x) => x.id)).not.toContain(s);
    expect(await db.rpc(mia, "remind_unacknowledged", [[s]])).toEqual({ ok: true, reminded: 1 });
    expect(await db.rpc(mia, "remind_unacknowledged", [[s]])).toEqual({ ok: true, reminded: 0 });
    expect((await notesFor(p.dan, "Quart à confirmer")).length).toBe(1);
    const before = (await db.admin<{ u: string }>("select updated_at::text as u from public.shifts where id = $1", [s]))[0].u;
    await db.as(tony, "insert into public.persons (first_name, last_name, email) values ('X', 'Y', 'dan-login@example.com')").catch(() => undefined);
    const dan = await db.createUser("dan@example.com");
    expect(await db.rpc(dan, "respond_to_shift", [s, "confirmed"])).toMatchObject({ ok: true });
    expect((await db.admin<{ u: string }>("select updated_at::text as u from public.shifts where id = $1", [s]))[0].u).toBe(before);
    expect((await db.rpc<{ id: string }[]>(mia, "unacknowledged_shifts")).map((x) => x.id)).not.toContain(s);
  });

  it("staffing ratios: schedulers of the clinic only", async () => {
    const ins = "insert into public.staffing_ratio_rules (location_id, trigger_job_role_id, trigger_count, required_job_role_id, required_count) values ($1, $2, 2, $3, 1)";
    await db.as(sam, ins, [ids.ayl, r.asst, r.rec]);
    await expect(db.as(julie, ins, [ids.ayl, r.asst, r.rec])).rejects.toThrow(/row-level security/);
    expect(await db.as(bea, "select id from public.staffing_ratio_rules where location_id = $1", [ids.ayl])).toHaveLength(1);
  });
});

describe("Nov 28: breaks, offline, alerts, import, policies, forms, surveys, courses", () => {
  let omar: TestUser; // clinic manager, Hull
  let ines: TestUser; // employee, Hull
  let rita: TestUser; // employee, Hull
  let zed: TestUser; // employee, Gatineau only
  const p: Record<string, string> = {};
  const e: Record<string, string> = {};
  let acct = "";
  const notes = (person: string, title: string) => db.admin<{ body: string }>("select body from app.notifications where person_id = $1 and title = $2", [person, title]);
  const ago = async (minutes: number) => (await db.admin<{ t: string }>("select (now() - make_interval(mins => $1))::text as t", [minutes]))[0].t;

  beforeAll(async () => {
    const [hull] = await db.as<{ id: string }>(tony, "insert into public.locations (company_id, name, province, latitude, longitude) values ($1, 'Hull', 'QC', $2, $3) returning id", [ids.coQc, NEAR.lat, NEAR.lon]);
    ids.hull = hull.id;
    acct = (await db.admin<{ account_id: string }>("select account_id from public.locations where id = $1", [ids.hull]))[0].account_id;
    const people = await db.as<{ id: string; email: string }>(
      tony,
      `insert into public.persons (first_name, last_name, email) values
         ('Omar', 'Diallo', 'omar@example.com'), ('Ines', 'Diallo', 'ines@example.com'), ('Rita', 'Diallo', 'rita@example.com'),
         ('Zed', 'Diallo', 'zed@example.com'), ('Leo', 'Diallo', 'leo@example.com')
       returning id, email`,
    );
    for (const x of people) p[x.email.split("@")[0]] = x.id;
    await db.as(tony, "insert into public.role_assignments (person_id, role, location_id) values ($1, 'clinic_manager', $2)", [p.omar, ids.hull]);
    for (const [who, loc] of [["ines", ids.hull], ["rita", ids.hull], ["leo", ids.hull], ["zed", ids.gat]]) {
      const [emp] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id) values ($1, $2) returning id", [p[who], ids.coQc]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [emp.id, loc]);
      e[who] = emp.id;
    }
    omar = await db.createUser("omar@example.com");
    ines = await db.createUser("ines@example.com");
    rita = await db.createUser("rita@example.com");
    zed = await db.createUser("zed@example.com");
  });

  it("breaks: start, end, out during a break ends it; wrong order refused", async () => {
    const punch = (kind: string | null) => db.rpc<{ accepted: boolean; kind?: string; reason?: string }>(ines, "punch_with_location", [ids.hull, NEAR.lat, NEAR.lon, 10, null, false, false, null, kind]);
    expect(await punch("break_start")).toMatchObject({ accepted: false, reason: "not_working" });
    expect(await punch(null)).toMatchObject({ accepted: true, kind: "in" });
    expect(await punch("in")).toMatchObject({ accepted: false, reason: "already_in" });
    expect(await punch("break_start")).toMatchObject({ accepted: true, kind: "break_start" });
    expect(await db.rpc(ines, "my_punch_state")).toMatchObject({ state: "on_break", location_id: ids.hull });
    expect(await punch("break_start")).toMatchObject({ accepted: false, reason: "on_break" });
    expect(await punch(null)).toMatchObject({ accepted: true, kind: "break_end" }); // older apps: back from break
    expect(await punch("break_start")).toMatchObject({ accepted: true });
    expect(await punch("out")).toMatchObject({ accepted: true, kind: "out" });
    const kinds = await db.admin<{ kind: string; flags: string[] }>("select kind, flags from public.punches where person_id = $1 order by occurred_at, recorded_at", [p.ines]);
    expect(kinds.map((k) => k.kind)).toEqual(["in", "break_start", "break_end", "break_start", "break_end", "out"]);
    expect(kinds[4].flags).toEqual(["auto_break_end"]);
  });

  it("offline punches keep the phone's time for up to 72 hours, flagged", async () => {
    await db.admin("update public.employments set start_date = current_date - 10 where id = $1", [e.ines]);
    const t48 = await ago(48 * 60);
    const r = await db.rpc<{ accepted: boolean; occurred_at: string; flags: string[] }>(ines, "punch_with_location", [ids.hull, NEAR.lat, NEAR.lon, 10, null, false, true, t48, "in"]);
    expect(r.accepted).toBe(true);
    expect(Date.parse(r.occurred_at)).toBe(Date.parse(t48));
    expect(r.flags).toContain("offline");
    const t80 = await ago(80 * 60);
    const late = await db.rpc<{ occurred_at: string }>(ines, "punch_with_location", [ids.hull, NEAR.lat, NEAR.lon, 10, null, false, true, t80, "in"]);
    expect(late).toMatchObject({ accepted: true });
    expect(Date.now() - Date.parse(late.occurred_at)).toBeLessThan(60_000); // too old: the server's time is used
  });

  it("late and no punch-out alerts are sent once; today's attendance shows each person's status", async () => {
    const week = (await db.admin<{ w: string }>("select (date_trunc('week', now() at time zone 'America/Toronto'))::date::text as w"))[0].w;
    await db.as(omar, "insert into public.schedule_weeks (location_id, week_start, status, published_at) values ($1, $2, 'published', now()) on conflict (location_id, week_start) do update set status = 'published'", [ids.hull, week]);
    const ins = "insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, now() + make_interval(mins => $4), now() + make_interval(mins => $5)) returning id";
    const ritaShift = (await db.admin<{ id: string }>(ins, [ids.hull, week, e.rita, -20, 180]))[0].id;
    const leoShift = (await db.admin<{ id: string }>(ins, [ids.hull, week, e.leo, -300, -60]))[0].id;
    await db.rpc(omar, "manager_add_punch", [p.leo, ids.hull, "in", await ago(290), "test"]);

    const sent = await db.admin<{ n: number }>("select app.check_attendance() as n");
    expect(sent[0].n).toBeGreaterThanOrEqual(2);
    expect((await notes(p.omar, "Pas encore arrivé(e)")).some((n) => n.body.startsWith("Rita Diallo"))).toBe(true);
    expect((await notes(p.rita, "Arrivée non pointée")).length).toBe(1);
    expect((await notes(p.leo, "Départ non pointé")).length).toBe(1);
    await db.admin("select app.check_attendance()");
    expect((await notes(p.rita, "Arrivée non pointée")).length).toBe(1); // once

    const today = await db.rpc<{ shift_id: string; status: string }[]>(omar, "attendance_today");
    const status = Object.fromEntries(today.map((x) => [x.shift_id, x.status]));
    expect(status[ritaShift]).toBe("late");
    expect(status[leoShift]).toBe("working");
    expect(await db.rpc(zed, "attendance_today")).toEqual([]);
  });

  it("import a schedule: rows added once, overnight handled, people from elsewhere refused", async () => {
    const rows = [
      { employment_id: e.rita, date: "2027-04-05", start: "09:00", end: "17:00", break_minutes: 30 },
      { employment_id: null, date: "2027-04-06", start: "22:00", end: "06:00" },
      { employment_id: e.zed, date: "2027-04-07", start: "09:00", end: "12:00" },
      { employment_id: e.rita, date: "2027-04-08", start: "nope", end: "12:00" },
    ];
    expect(await db.rpc(omar, "import_shifts", [ids.hull, JSON.stringify(rows)])).toMatchObject({
      ok: true, added: 2, skipped: 0, errors: [{ row: 3, reason: "not_assigned" }, { row: 4, reason: "invalid" }],
    });
    expect(await db.rpc(omar, "import_shifts", [ids.hull, JSON.stringify(rows)])).toMatchObject({ added: 0, skipped: 2 });
    const night = await db.admin<{ e: string }>("select to_char(ends_at at time zone 'America/Toronto', 'YYYY-MM-DD HH24:MI') as e from public.shifts where location_id = $1 and employment_id is null and week_start = '2027-04-05'", [ids.hull]);
    expect(night).toEqual([{ e: "2027-04-07 06:00" }]);
    expect(await db.rpc(rita, "import_shifts", [ids.hull, "[]"])).toMatchObject({ ok: false, reason: "not_allowed" });
  });

  it("policies: the audience sees them, every opening is logged, the file is readable only after opening", async () => {
    const path = `${acct}/documents/11111111-1111-1111-1111-111111111111/politique-vacances.pdf`;
    // Upload (Storage checks the same rules as these inserts)
    await expect(db.as(rita, "insert into storage.objects (bucket_id, name) values ('workforce', $1)", [path])).rejects.toThrow(/row-level security/);
    await db.as(omar, "insert into storage.objects (bucket_id, name) values ('workforce', $1)", [path]);
    expect(await db.rpc(omar, "publish_document", [null, "Politique de vacances", "policy", null, null, [ids.hull], null, `other/${path}`, "x.pdf", "application/pdf", 10, null])).toMatchObject({ ok: false, reason: "bad_path" });
    const pub = await db.rpc<{ ok: boolean; id: string; version: number }>(omar, "publish_document", [null, "Politique de vacances", "policy", "Règles 2027", null, [ids.hull], null, path, "politique-vacances.pdf", "application/pdf", 12345, null]);
    expect(pub).toMatchObject({ ok: true, version: 1 });
    expect((await notes(p.rita, "Nouvelle politique")).length).toBe(1);
    expect((await notes(p.zed, "Nouvelle politique")).length).toBe(0);

    expect((await db.rpc<{ id: string }[]>(rita, "my_documents")).map((d) => d.id)).toContain(pub.id);
    expect((await db.rpc<{ id: string }[]>(zed, "my_documents")).map((d) => d.id)).not.toContain(pub.id);
    expect(await db.rpc(zed, "open_document", [pub.id, "ios"])).toMatchObject({ ok: false, reason: "not_allowed" });

    expect(await db.as(rita, "select name from storage.objects where name = $1", [path])).toHaveLength(0); // not opened yet
    expect(await db.rpc(rita, "open_document", [pub.id, "ios"])).toMatchObject({ ok: true, path, version: 1 });
    expect(await db.as(rita, "select name from storage.objects where name = $1", [path])).toHaveLength(1);
    expect(await db.as(zed, "select name from storage.objects where name = $1", [path])).toHaveLength(0);

    const report = await db.rpc<{ people: { person_id: string; opens: number; opened_latest: boolean }[] }>(omar, "document_report", [pub.id]);
    const byPerson = Object.fromEntries(report.people.map((x) => [x.person_id, x]));
    expect(byPerson[p.rita]).toMatchObject({ opens: 1, opened_latest: true });
    expect(byPerson[p.ines]).toMatchObject({ opens: 0, opened_latest: false });
    expect(byPerson[p.zed]).toBeUndefined();
    expect(await db.rpc(rita, "document_report", [pub.id])).toMatchObject({ ok: false });
    expect(await db.as(ines, "select id from public.document_views where person_id = $1", [p.rita])).toHaveLength(0);

    // A new version: Rita hasn't opened it yet
    const path2 = path.replace("vacances.pdf", "vacances-v2.pdf");
    await db.as(omar, "insert into storage.objects (bucket_id, name) values ('workforce', $1)", [path2]);
    expect(await db.rpc(omar, "publish_document", [pub.id, null, null, null, null, null, null, path2, "politique-vacances-v2.pdf", "application/pdf", 2000, "Nouveaux délais"])).toMatchObject({ ok: true, version: 2 });
    const again = await db.rpc<{ people: { person_id: string; opened_latest: boolean; opens: number }[] }>(omar, "document_report", [pub.id]);
    expect(again.people.find((x) => x.person_id === p.rita)).toMatchObject({ opens: 1, opened_latest: false });
    await expect(db.as(rita, "insert into public.documents (title) values ('x')")).rejects.toThrow(/row-level security/);
  });

  it("forms: required answers, own photos only, the right people see submissions", async () => {
    const fields = [
      { id: "temp", type: "number", label: "Température autoclave", required: true },
      { id: "ok", type: "check", label: "Cycle complété", required: true },
      { id: "pic", type: "photo", label: "Photo du rapport", required: false },
    ];
    const [tpl] = await db.as<{ id: string }>(omar, "insert into public.form_templates (title, fields, location_ids) values ('Registre autoclave', $1, $2) returning id", [JSON.stringify(fields), [ids.hull]]);
    expect(await db.rpc(rita, "submit_form", [tpl.id, ids.hull, JSON.stringify({ temp: 134 })])).toMatchObject({ ok: false, reason: "missing", field: "ok" });
    expect(await db.rpc(rita, "submit_form", [tpl.id, ids.hull, JSON.stringify({ temp: 134, ok: true, pic: `${acct}/forms/${p.ines}/x.jpg` })])).toMatchObject({ ok: false, reason: "invalid" });
    const photo = `${acct}/forms/${p.rita}/abc.jpg`;
    await db.as(rita, "insert into storage.objects (bucket_id, name) values ('workforce', $1)", [photo]);
    await expect(db.as(rita, "insert into storage.objects (bucket_id, name) values ('workforce', $1)", [`${acct}/forms/${p.ines}/y.jpg`])).rejects.toThrow(/row-level security/);
    expect(await db.rpc(rita, "submit_form", [tpl.id, ids.hull, JSON.stringify({ temp: 134, ok: true, pic: photo })])).toMatchObject({ ok: true });
    expect(await db.rpc(zed, "submit_form", [tpl.id, ids.gat, JSON.stringify({ temp: 134, ok: true })])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.as(omar, "select id from public.form_submissions where template_id = $1", [tpl.id])).toHaveLength(1);
    expect(await db.as(ines, "select id from public.form_submissions where template_id = $1", [tpl.id])).toHaveLength(0);
    expect(await db.as(omar, "select name from storage.objects where name = $1", [photo])).toHaveLength(1);
    expect(await db.as(ines, "select name from storage.objects where name = $1", [photo])).toHaveLength(0);
  });

  it("surveys: one answer each; anonymous answers carry no name; results hidden under 3 answers", async () => {
    const q = [{ id: "q1", type: "rating", label: "Satisfaction" }, { id: "q2", type: "text", label: "Commentaires" }];
    const [s] = await db.as<{ id: string }>(omar, "insert into public.surveys (title, questions, location_ids) values ('Climat de travail', $1, $2) returning id", [JSON.stringify(q), [ids.hull]]);
    expect((await db.rpc<{ id: string; answered: boolean }[]>(rita, "my_surveys")).find((x) => x.id === s.id)).toMatchObject({ answered: false });
    expect(await db.rpc(rita, "submit_survey", [s.id, JSON.stringify({ q1: 4, q2: "Bien" })])).toMatchObject({ ok: true });
    expect(await db.rpc(rita, "submit_survey", [s.id, JSON.stringify({ q1: 1 })])).toMatchObject({ ok: false, reason: "already_answered" });
    expect(await db.rpc(zed, "submit_survey", [s.id, JSON.stringify({ q1: 1 })])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.admin("select person_id from public.survey_responses where survey_id = $1", [s.id])).toEqual([{ person_id: null }]);
    expect(await db.rpc(omar, "survey_results", [s.id])).toMatchObject({ ok: true, responses: 1, hidden: true, answers: [] });
    expect(await db.as(omar, "select id from public.survey_responses")).toHaveLength(0); // only through survey_results
    await db.rpc(ines, "submit_survey", [s.id, JSON.stringify({ q1: 5 })]);
    const leo = await db.createUser("leo@example.com");
    await db.rpc(leo, "submit_survey", [s.id, JSON.stringify({ q1: 3 })]);
    const results = await db.rpc<{ hidden: boolean; answers: unknown[] }>(omar, "survey_results", [s.id]);
    expect(results.hidden).toBe(false);
    expect(results.answers).toHaveLength(3);
  });

  it("courses: assigned by managers, quiz answers never sent, marked on the server", async () => {
    const lessons = [{ id: "l1", title: "Hygiène des mains", kind: "text", body: "..." }, { id: "l2", title: "Vidéo", kind: "link", url: "https://example.com" }];
    const quiz = [{ id: "a", question: "Durée du lavage?", choices: ["5 s", "20 s"], answer: 1 }, { id: "b", question: "Gants?", choices: ["Oui", "Non"], answer: 0 }];
    const [c] = await db.as<{ id: string }>(omar, "insert into public.courses (title, lessons, quiz, pass_percent) values ('Prévention des infections', $1, $2, 100) returning id", [JSON.stringify(lessons), JSON.stringify(quiz)]);
    expect(await db.rpc(omar, "assign_course", [c.id, [p.rita, p.zed], "2027-01-31"])).toMatchObject({ ok: true, assigned: 1 });
    expect((await notes(p.rita, "Nouvelle formation")).length).toBe(1);
    const mine = await db.rpc<{ id: string; quiz: Record<string, unknown>[] }[]>(rita, "my_courses");
    expect(mine[0].id).toBe(c.id);
    expect(mine[0].quiz.every((x) => !("answer" in x))).toBe(true);
    expect(await db.as(rita, "select quiz from public.courses")).toHaveLength(0);
    await db.rpc(rita, "complete_lesson", [c.id, "l1"]);
    expect(await db.rpc(rita, "submit_quiz", [c.id, [1, 1]])).toMatchObject({ ok: true, score: 50, passed: false });
    expect(await db.rpc(rita, "submit_quiz", [c.id, [1, 0]])).toMatchObject({ ok: true, score: 100, passed: true });
    expect(await db.as(omar, "select attempts, best_score, passed_at is not null as passed from public.course_progress where person_id = $1", [p.rita])).toEqual([{ attempts: 2, best_score: 100, passed: true }]);
    expect(await db.rpc(zed, "submit_quiz", [c.id, [1, 0]])).toMatchObject({ ok: false, reason: "not_assigned" });
  });
});

describe("Phase 3: team chat and announcements", () => {
  let nadia: TestUser; // clinic manager, Hull (no employment)
  let hana: TestUser; // works at Hull and Gatineau
  let kim: TestUser; // Hull, with a position
  let max: TestUser; // Gatineau only
  let sam: TestUser; // Hull
  const p: Record<string, string> = {};
  let role = "";
  type Conv = { id: string; kind: string; title: string; location_id: string | null; job_role_id: string | null; unread: number; muted: boolean };
  const convs = (u: TestUser) => db.rpc<Conv[]>(u, "my_conversations");
  const channel = async (u: TestUser, loc: string) => (await convs(u)).find((c) => c.kind === "channel" && c.location_id === loc && !c.job_role_id);
  const pushes = (person: string, type: string) =>
    db.admin<{ title: string; body: string }>("select title, body from app.notifications where person_id = $1 and data->>'type' = $2 order by created_at", [person, type]);

  beforeAll(async () => {
    const people = await db.as<{ id: string; email: string }>(
      tony,
      `insert into public.persons (first_name, last_name, email) values
         ('Nadia', 'Roy', 'nadia.chat@example.com'), ('Hana', 'Roy', 'hana@example.com'), ('Kim', 'Roy', 'kim@example.com'),
         ('Max', 'Roy', 'max@example.com'), ('Sam', 'Roy', 'sam.chat@example.com')
       returning id, email`,
    );
    for (const x of people) p[x.email.split(/[.@]/)[0]] = x.id;
    await db.as(tony, "insert into public.role_assignments (person_id, role, location_id) values ($1, 'clinic_manager', $2)", [p.nadia, ids.hull]);
    [{ id: role }] = await db.admin<{ id: string }>("select id from public.job_roles where account_id = (select account_id from public.locations where id = $1) order by name_fr limit 1", [ids.hull]);
    for (const [who, locs, jobRole] of [["hana", [ids.hull, ids.gat], null], ["kim", [ids.hull], role], ["max", [ids.gat], null], ["sam", [ids.hull], null]] as const) {
      const [emp] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id, job_role_id) values ($1, $2, $3) returning id", [p[who], ids.coQc, jobRole]);
      for (const loc of locs) await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [emp.id, loc]);
    }
    nadia = await db.createUser("nadia.chat@example.com");
    hana = await db.createUser("hana@example.com");
    kim = await db.createUser("kim@example.com");
    max = await db.createUser("max@example.com");
    sam = await db.createUser("sam.chat@example.com");
  });

  it("every clinic has a channel; people in several clinics are in each; others can't read it", async () => {
    const hull = await channel(hana, ids.hull);
    const gat = await channel(hana, ids.gat);
    expect(hull?.title).toBe("Hull");
    expect(gat).toBeDefined();
    expect(await channel(kim, ids.hull)).toBeDefined();
    expect(await channel(kim, ids.gat)).toBeUndefined();
    expect(await channel(nadia, ids.hull)).toBeDefined(); // manages Hull without working there
    expect(await channel(max, ids.hull)).toBeUndefined();

    expect(await db.rpc(kim, "send_chat_message", [hull!.id, "Le stérilisateur est réparé"])).toMatchObject({ ok: true });
    expect(await db.rpc(max, "send_chat_message", [hull!.id, "intrus"])).toMatchObject({ ok: false, reason: "not_member" });
    expect(await db.rpc(max, "chat_messages_page", [hull!.id, null, 50])).toMatchObject({ ok: false, reason: "not_member" });
    expect(await db.as(max, "select id from public.chat_messages")).toHaveLength(0);
    expect(await db.as(max, "select id from public.chat_conversations where id = $1", [hull!.id])).toHaveLength(0);

    // Push to the others, not to the sender or outsiders
    expect(await pushes(p.hana, "chat")).toEqual([{ title: "Hull", body: "Kim Roy : Le stérilisateur est réparé" }]);
    expect(await pushes(p.nadia, "chat")).toHaveLength(1);
    expect(await pushes(p.kim, "chat")).toHaveLength(0);
    expect(await pushes(p.max, "chat")).toHaveLength(0);

    // A new clinic gets its channel; renaming the clinic renames it
    const [loc] = await db.as<{ id: string }>(tony, "insert into public.locations (company_id, name, province) values ($1, 'Aylmer test', 'QC') returning id", [ids.coQc]);
    await db.as(tony, "update public.locations set name = 'Aylmer B' where id = $1", [loc.id]);
    expect(await db.admin("select title from public.chat_conversations where location_id = $1", [loc.id])).toEqual([{ title: "Aylmer B" }]);
  });

  it("unread counts, mark as read, mute and the chat notification setting", async () => {
    const hull = (await channel(hana, ids.hull))!;
    expect(hull.unread).toBe(1);
    expect(await db.rpc(hana, "chat_badge")).toMatchObject({ messages: 1 });
    await db.rpc(hana, "mark_chat_read", [hull.id]);
    expect((await channel(hana, ids.hull))!.unread).toBe(0);

    await db.rpc(sam, "set_chat_muted", [hull.id, true]);
    await db.rpc(nadia, "set_notification_settings", [false]);
    expect(await db.rpc(nadia, "my_notification_settings")).toMatchObject({ chat_push: false });
    await db.rpc(kim, "send_chat_message", [hull.id, "Réunion à 12 h"]);
    expect(await pushes(p.sam, "chat")).toHaveLength(1); // only the first message: muted since
    expect(await pushes(p.nadia, "chat")).toHaveLength(1); // chat notifications off since
    expect(await pushes(p.hana, "chat")).toHaveLength(2);
    const samView = (await channel(sam, ids.hull))!;
    expect(samView).toMatchObject({ muted: true, unread: 2 });
    expect(await db.rpc(sam, "chat_badge")).toMatchObject({ messages: 0 }); // muted conversations don't count in the badge

    const page = await db.rpc<{ ok: boolean; messages: { body: string; sender: string; mine: boolean }[] }>(hana, "chat_messages_page", [hull.id, null, 50]);
    expect(page.messages.map((m) => m.body)).toEqual(["Réunion à 12 h", "Le stérilisateur est réparé"]);
    expect(page.messages[0]).toMatchObject({ sender: "Kim Roy", mine: false });
  });

  it("direct messages: one conversation per pair, private to the two", async () => {
    const a = await db.rpc<{ ok: boolean; id: string }>(hana, "start_direct_chat", [p.max]);
    const b = await db.rpc<{ ok: boolean; id: string }>(max, "start_direct_chat", [p.hana]);
    expect(a.ok).toBe(true);
    expect(b.id).toBe(a.id);
    await db.rpc(hana, "send_chat_message", [a.id, "Peux-tu me remplacer jeudi?"]);
    expect(await pushes(p.max, "chat")).toEqual([{ title: "Hana Roy", body: "Peux-tu me remplacer jeudi?" }]);
    expect((await convs(max)).find((c) => c.id === a.id)).toMatchObject({ kind: "direct", title: "Hana Roy", unread: 1 });
    expect(await db.rpc(sam, "chat_messages_page", [a.id, null, 50])).toMatchObject({ ok: false });
    expect(await db.rpc(hana, "start_direct_chat", [p.hana])).toMatchObject({ ok: false });
    // Own messages can be deleted, not someone else's
    const [m] = await db.admin<{ id: string }>("select id from public.chat_messages where conversation_id = $1", [a.id]);
    expect(await db.rpc(max, "delete_chat_message", [m.id])).toMatchObject({ ok: false, reason: "forbidden" });
    expect(await db.rpc(hana, "delete_chat_message", [m.id])).toMatchObject({ ok: true });
    const page = await db.rpc<{ messages: { body: string | null; deleted: boolean }[] }>(max, "chat_messages_page", [a.id, null, 50]);
    expect(page.messages[0]).toMatchObject({ body: null, deleted: true });
  });

  it("group chats: members only, add people, leave", async () => {
    const g = await db.rpc<{ ok: boolean; id: string }>(kim, "create_group_chat", ["Équipe soins de plaies", [p.hana, p.max]]);
    expect(g.ok).toBe(true);
    await db.rpc(max, "send_chat_message", [g.id, "Bonjour"]);
    expect(await db.rpc(sam, "chat_messages_page", [g.id, null, 50])).toMatchObject({ ok: false });
    expect(await db.rpc(sam, "add_to_group_chat", [g.id, [p.sam]])).toMatchObject({ ok: false });
    expect(await db.rpc(hana, "add_to_group_chat", [g.id, [p.sam]])).toMatchObject({ ok: true, added: 1 });
    expect((await convs(sam)).find((c) => c.id === g.id)).toMatchObject({ kind: "group", title: "Équipe soins de plaies" });
    expect(await db.rpc(max, "leave_group_chat", [g.id])).toEqual({ ok: true });
    expect(await db.rpc(max, "send_chat_message", [g.id, "?"])).toMatchObject({ ok: false, reason: "not_member" });
    const members = await db.rpc<{ people: { name: string }[] }>(kim, "chat_members_list", [g.id]);
    expect(members.people.map((x) => x.name)).toEqual(["Hana Roy", "Kim Roy", "Sam Roy"]);
  });

  it("channels by position: created by managers, only that position (and the clinic's managers)", async () => {
    expect(await db.rpc(sam, "create_channel", ["Assistantes Hull", ids.hull, role])).toMatchObject({ ok: false, reason: "forbidden" });
    const c = await db.rpc<{ ok: boolean; id: string }>(nadia, "create_channel", ["Assistantes Hull", ids.hull, role]);
    expect(c.ok).toBe(true);
    expect(await db.rpc(nadia, "create_channel", ["Doublon", ids.hull, role])).toMatchObject({ ok: false, reason: "exists", id: c.id });
    expect((await convs(kim)).some((x) => x.id === c.id)).toBe(true);
    expect((await convs(sam)).some((x) => x.id === c.id)).toBe(false);
    expect((await convs(nadia)).some((x) => x.id === c.id)).toBe(true);
    // Clinic channels can't be archived; position channels can
    const hull = (await channel(nadia, ids.hull))!;
    expect(await db.rpc(nadia, "archive_channel", [hull.id])).toMatchObject({ ok: false, reason: "clinic_channel" });
    expect(await db.rpc(nadia, "archive_channel", [c.id])).toMatchObject({ ok: true });
    expect((await convs(kim)).some((x) => x.id === c.id)).toBe(false);
  });

  it("announcements: audience limited to people the manager reaches; delivered, read and acknowledged recorded separately", async () => {
    expect(await db.rpc(sam, "send_announcement", ["Test", "x", null, null, null, null, false])).toMatchObject({ ok: false, reason: "forbidden" });
    await db.rpc(kim, "register_push_token", ["ExponentPushToken[kimkimkimkimkim]", "ios"]);
    const sent = await db.rpc<{ ok: boolean; id: string; recipients: number }>(
      nadia, "send_announcement", ["Nouvelle procédure de stérilisation", "À lire avant lundi.", null, [ids.hull], null, null, true]);
    expect(sent.ok).toBe(true);
    const rec = await db.admin<{ person_id: string; push_sent_at: string | null }>("select person_id, push_sent_at from public.announcement_recipients where announcement_id = $1", [sent.id]);
    const who = new Set(rec.map((r) => r.person_id));
    expect(who.has(p.kim) && who.has(p.hana) && who.has(p.sam)).toBe(true);
    expect(who.has(p.max)).toBe(false); // Gatineau only
    expect(who.has(p.nadia)).toBe(false);
    expect(rec.find((r) => r.person_id === p.kim)!.push_sent_at).not.toBeNull(); // has a phone registered
    expect(rec.find((r) => r.person_id === p.sam)!.push_sent_at).toBeNull();
    // Nadia can't reach Max (another clinic) even by name
    expect(await db.rpc(nadia, "send_announcement", ["Hors clinique", "x", null, null, null, [p.max], false])).toMatchObject({ ok: false, reason: "no_recipients" });

    const status = async () => (await db.rpc<{ people: { name: string; delivered_at: string | null; read_at: string | null; acknowledged_at: string | null }[] }>(nadia, "announcement_report", [sent.id])).people.find((x) => x.name === "Kim Roy")!;
    expect(await status()).toMatchObject({ delivered_at: null, read_at: null, acknowledged_at: null });
    expect(await db.rpc(kim, "chat_badge")).toMatchObject({ announcements: 1 });
    let s = await status();
    expect(s.delivered_at).not.toBeNull();
    expect(s.read_at).toBeNull();
    const mine = await db.rpc<{ id: string; require_ack: boolean; author: string }[]>(kim, "my_announcements");
    expect(mine[0]).toMatchObject({ id: sent.id, require_ack: true, author: "Nadia Roy" });
    await db.rpc(kim, "read_announcement", [sent.id]);
    s = await status();
    expect(s.read_at).not.toBeNull();
    expect(s.acknowledged_at).toBeNull();
    expect(await db.rpc(kim, "acknowledge_announcement", [sent.id])).toEqual({ ok: true });
    expect((await status()).acknowledged_at).not.toBeNull();
    expect(await db.rpc(kim, "chat_badge")).toMatchObject({ announcements: 0 });

    const list = await db.rpc<{ id: string; recipients: number; delivered: number; read: number; acknowledged: number }[]>(nadia, "sent_announcements");
    expect(list.find((a) => a.id === sent.id)).toMatchObject({ delivered: 1, read: 1, acknowledged: 1 });
    expect(await db.rpc(kim, "announcement_report", [sent.id])).toMatchObject({ ok: false, reason: "forbidden" });
    expect(await db.as(max, "select id from public.announcements")).toHaveLength(0);
    expect(await pushes(p.kim, "announcement")).toEqual([{ title: "Annonce : Nouvelle procédure de stérilisation", body: "À lire avant lundi." }]);
  });
});

describe("Phase 4: employee file, evaluations, quizzes, badges", () => {
  let tina: TestUser; // team lead at Gatineau with the HR permission
  let paul: TestUser; // scheduler at Gatineau, no HR permission
  let olga: TestUser; // Gatineau, hired 400 days ago
  let acct = "";
  const p: Record<string, string> = {};
  const emp: Record<string, string> = {};
  const SHA = "a".repeat(64);
  const SIG = "M10 10 L40 40 L80 20";
  const pushes = (person: string, type: string) =>
    db.admin<{ title: string; body: string }>("select title, body from app.notifications where person_id = $1 and data->>'type' = $2 order by created_at", [person, type]);
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
  const mondayOf = (ymd: string) => {
    const d = new Date(`${ymd}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    return d.toISOString().slice(0, 10);
  };

  beforeAll(async () => {
    acct = (await db.admin<{ account_id: string }>("select account_id from public.locations where id = $1", [ids.gat]))[0].account_id;
    const people = await db.as<{ id: string; email: string }>(
      tony,
      `insert into public.persons (first_name, last_name, email) values
         ('Tina', 'Lead', 'tina.hr@example.com'), ('Paul', 'Sched', 'paul.hr@example.com'), ('Olga', 'Badge', 'olga.hr@example.com')
       returning id, email`,
    );
    for (const x of people) p[x.email.split(".")[0]] = x.id;
    for (const who of ["tina", "paul", "olga"]) {
      const [e] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id) values ($1, $2) returning id", [p[who], ids.coQc]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [e.id, ids.gat]);
      emp[who] = e.id;
    }
    await db.admin("update public.employments set start_date = $1 where id = $2", [daysAgo(400), emp.olga]);
    const [hrRole] = await db.as<{ id: string }>(tony, "insert into public.custom_roles (company_id, name, permissions) values ($1, 'Chef d''équipe', '{hr}') returning id", [ids.coQc]);
    const [schedRole] = await db.as<{ id: string }>(tony, "insert into public.custom_roles (company_id, name, permissions) values ($1, 'Horaires', '{schedule}') returning id", [ids.coQc]);
    await db.as(tony, "insert into public.custom_role_assignments (person_id, custom_role_id, location_id) values ($1, $2, $3)", [p.tina, hrRole.id, ids.gat]);
    await db.as(tony, "insert into public.custom_role_assignments (person_id, custom_role_id, location_id) values ($1, $2, $3)", [p.paul, schedRole.id, ids.gat]);
    tina = await db.createUser("tina.hr@example.com");
    paul = await db.createUser("paul.hr@example.com");
    olga = await db.createUser("olga.hr@example.com");
  });

  it("HR file: owner, clinic manager and HR role only; schedulers, coworkers and your own file are out", async () => {
    const contract = await db.rpc<{ ok: boolean; id: string }>(julie, "add_person_record", [
      p.olga, "contract", "Contrat 2026", null, `${acct}/people/${p.olga}/contrat.pdf`, "contrat.pdf", "application/pdf", 1000, SHA, true, true, null, null,
    ]);
    expect(contract.ok).toBe(true);
    expect(await pushes(p.olga, "hr_record")).toHaveLength(1);
    expect(await db.rpc(tina, "add_person_record", [p.olga, "note", "Retard non justifié", "Parlé le 3 déc."])).toMatchObject({ ok: true });
    expect(await db.rpc(tony, "add_person_record", [p.olga, "other", "Attestation", "Texte"])).toMatchObject({ ok: true });
    expect(await db.rpc(paul, "add_person_record", [p.olga, "note", "x", "y"])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(luc, "add_person_record", [p.olga, "note", "x", "y"])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(tina, "add_person_record", [p.tina, "note", "x", "y"])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.as(julie, "select id from public.person_records where person_id = $1", [p.olga])).toHaveLength(3);
    expect(await db.as(paul, "select id from public.person_records where person_id = $1", [p.olga])).toHaveLength(0);
    expect(await db.as(marie, "select id from public.person_records where person_id = $1", [p.olga])).toHaveLength(0);
    // The employee sees what is shared with them, never the private note
    const mine = await db.rpc<{ title: string }[]>(olga, "my_records");
    expect(mine.map((r) => r.title).sort()).toEqual(["Attestation", "Contrat 2026"]);
    await expect(db.as(tony, "insert into public.custom_roles (company_id, name, permissions) values ($1, 'Bad', '{hr,everything}')", [ids.coQc])).rejects.toThrow(/check/);
  });

  it("signing: only the employee, once, with name and drawing; then locked; discipline is never deleted", async () => {
    const [rec] = await db.admin<{ id: string }>("select id from public.person_records where person_id = $1 and category = 'contract'", [p.olga]);
    expect(await db.rpc(marie, "sign_person_record", [rec.id, "Marie", SIG])).toMatchObject({ ok: false, reason: "not_found" });
    expect(await db.rpc(olga, "sign_person_record", [rec.id, "Olga Badge", "<script>"])).toMatchObject({ ok: false, reason: "signature" });
    expect(await db.rpc(olga, "sign_person_record", [rec.id, "Olga Badge", SIG, "iPhone · ios"])).toMatchObject({ ok: true });
    expect(await db.rpc(olga, "sign_person_record", [rec.id, "Olga Badge", SIG])).toMatchObject({ ok: false, reason: "already_signed" });
    expect(await db.as(julie, "select signed_name, signed_sha256 from public.person_records where id = $1", [rec.id])).toEqual([{ signed_name: "Olga Badge", signed_sha256: SHA }]);
    expect((await pushes(ids.julie, "hr_signed")).length).toBeGreaterThan(0);
    expect(await db.rpc(julie, "update_person_record", [rec.id, "Autre", null, true, true, null])).toMatchObject({ ok: false, reason: "record_locked" });
    expect(await db.rpc(julie, "delete_person_record", [rec.id])).toMatchObject({ ok: false, reason: "record_locked" });
    await expect(db.admin("update public.person_records set title = 'X' where id = $1", [rec.id])).rejects.toThrow(/record_locked/);
    expect(await db.rpc(julie, "archive_person_record", [rec.id, true])).toMatchObject({ ok: true });
    expect((await db.rpc<{ id: string }[]>(olga, "my_records")).some((r) => r.id === rec.id)).toBe(true);
    const warn = await db.rpc<{ ok: boolean; id: string }>(julie, "add_person_record", [p.olga, "discipline", "Avertissement écrit", "Retards répétés", null, null, null, null, null, true, true, null, "written"]);
    expect(warn.ok).toBe(true);
    expect(await db.rpc(julie, "delete_person_record", [warn.id])).toMatchObject({ ok: false, reason: "record_locked" });
    expect(await db.rpc(olga, "sign_person_record", [warn.id, "Olga Badge", SIG, null, "Je conteste la date du 2 déc."])).toMatchObject({ ok: true });
    expect(await db.as(tina, "select employee_comment from public.person_records where id = $1", [warn.id])).toEqual([{ employee_comment: "Je conteste la date du 2 déc." }]);
  });

  it("an employee adds a renewed licence; approving it updates the credential that blocks scheduling", async () => {
    const path = `${acct}/people/${p.olga}/permis-2027.jpg`;
    await expect(db.as(marie, "insert into storage.objects (bucket_id, name) values ('workforce', $1)", [path])).rejects.toThrow(/row-level security/);
    await db.as(olga, "insert into storage.objects (bucket_id, name) values ('workforce', $1)", [path]);
    const [cred] = await db.as<{ id: string }>(julie, "insert into public.credentials (account_id, person_id, name, expires_on) values ($1, $2, 'Permis OPPQ', $3) returning id", [acct, p.olga, daysAgo(-10)]);
    expect(await db.rpc(olga, "submit_my_record", ["licence", "Permis OPPQ 2027", `${acct}/people/${p.marie}/x.jpg`, "x.jpg"])).toMatchObject({ ok: false, reason: "bad_file" });
    const sub = await db.rpc<{ ok: boolean; id: string }>(olga, "submit_my_record", ["licence", "Permis OPPQ 2027", path, "permis-2027.jpg", "image/jpeg", 2000, "2027-12-31"]);
    expect(sub.ok).toBe(true);
    expect((await pushes(ids.julie, "hr_review")).length).toBeGreaterThan(0);
    expect(await db.as(olga, "select name from storage.objects where name = $1", [path])).toHaveLength(1);
    expect(await db.as(marie, "select name from storage.objects where name = $1", [path])).toHaveLength(0);
    expect(await db.rpc(paul, "review_person_record", [sub.id, true])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "review_person_record", [sub.id, true, null, cred.id])).toMatchObject({ ok: true, credential_id: cred.id });
    expect(await db.as(julie, "select expires_on::text as d from public.credentials where id = $1", [cred.id])).toEqual([{ d: "2027-12-31" }]);
    expect(await db.rpc(julie, "review_person_record", [sub.id, true])).toMatchObject({ ok: false, reason: "not_pending" });
    // Files of the employee file can't be deleted from storage, even by HR
    await db.as(julie, "delete from storage.objects where name = $1", [path]);
    expect(await db.admin("select name from storage.objects where name = $1", [path])).toHaveLength(1);
  });

  it("new-hire checklist (from the file or by hand) and the expiry list", async () => {
    const [signed] = await db.as<{ id: string }>(tony, "insert into public.onboarding_items (title, category, needs_signature, sort) values ('Contrat signé', 'contract', true, 1) returning id");
    const [deposit] = await db.as<{ id: string }>(tony, "insert into public.onboarding_items (title, sort) values ('Dépôt direct', 2) returning id");
    await expect(db.as(olga, "insert into public.onboarding_items (title) values ('x')")).rejects.toThrow(/row-level security/);
    type Item = { id: string; done: boolean };
    let list = await db.rpc<{ ok: boolean; items: Item[] }>(julie, "person_checklist", [p.olga]);
    expect(list.items.find((i) => i.id === signed.id)?.done).toBe(true);
    expect(list.items.find((i) => i.id === deposit.id)?.done).toBe(false);
    expect(await db.rpc(julie, "check_onboarding_item", [p.olga, deposit.id, true])).toMatchObject({ ok: true });
    list = await db.rpc(olga, "person_checklist", [p.olga]);
    expect(list.items.every((i) => i.done)).toBe(true);
    expect(await db.rpc(marie, "person_checklist", [p.olga])).toMatchObject({ ok: false });
    await db.as(julie, "insert into public.credentials (account_id, person_id, name, expires_on) values ($1, $2, 'RCR', $3)", [acct, p.olga, daysAgo(-20)]);
    await db.as(tony, "insert into public.credentials (account_id, person_id, name, expires_on) values ($1, $2, 'RCR', $3)", [acct, ids.luc, daysAgo(-20)]);
    const soon = await db.rpc<{ name: string; title: string }[]>(julie, "hr_expiring", [60]);
    expect(soon.some((x) => x.title === "RCR" && x.name === "Olga Badge")).toBe(true);
    expect(soon.some((x) => x.name === "Luc Martin")).toBe(false);
    const people = await db.rpc<{ id: string; checklist_done: number; checklist_total: number }[]>(julie, "hr_people");
    expect(people.find((x) => x.id === p.olga)).toMatchObject({ checklist_done: 2, checklist_total: 2 });
    expect(people.some((x) => x.id === ids.luc)).toBe(false);
    const first = await db.admin<{ n: number }>("select app.remind_expiring() as n");
    expect(first[0].n).toBeGreaterThan(0);
    expect(await db.admin("select app.remind_expiring() as n")).toEqual([{ n: 0 }]);
  });

  it("evaluations: draft, private self-review, share locks it, acknowledge with comment, addendum, goals carried over", async () => {
    const criteria = [{ id: "punct", label: "Ponctualité" }, { id: "care", label: "Qualité des soins" }];
    const [tpl] = await db.as<{ id: string }>(tony, "insert into public.evaluation_templates (title, kind, criteria, allow_self) values ('Fin de probation', 'probation', $1, true) returning id", [JSON.stringify(criteria)]);
    expect(await db.as(olga, "select id from public.evaluation_templates")).toHaveLength(0);
    expect(await db.as(paul, "select id from public.evaluation_templates")).toHaveLength(0);
    const scores = { punct: { rating: 4, comment: "Toujours là" }, care: { rating: 5 } };
    const goals = [{ text: "Moins d'un trou par semaine" }];
    expect(await db.rpc(julie, "save_evaluation", [null, p.olga, tpl.id, ids.gat, null, null, JSON.stringify({ punct: { rating: 6 } }), null, null, "[]"])).toMatchObject({ ok: false, reason: "rating" });
    expect(await db.rpc(paul, "save_evaluation", [null, p.olga, tpl.id, ids.gat, null, null, "{}", null, null, "[]"])).toMatchObject({ ok: false, reason: "not_allowed" });
    const ev = await db.rpc<{ ok: boolean; id: string }>(julie, "save_evaluation", [null, p.olga, tpl.id, ids.gat, null, null, JSON.stringify(scores), "Très bon début", "Écoute", JSON.stringify(goals)]);
    expect(ev.ok).toBe(true);
    expect(await db.as(julie, "select average::float as a from public.evaluations where id = $1", [ev.id])).toEqual([{ a: 4.5 }]);
    expect(await db.as(olga, "select id from public.evaluations")).toHaveLength(0);
    expect(await db.rpc(olga, "my_evaluations")).toEqual([]);
    expect(await db.rpc(julie, "request_self_evaluation", [ev.id])).toMatchObject({ ok: true });
    const self = await db.rpc<{ status: string; scores: unknown; criteria: unknown[] }[]>(olga, "my_evaluations");
    expect(self[0]).toMatchObject({ status: "self_review", scores: null });
    expect(self[0].criteria).toHaveLength(2);
    expect(await db.rpc(olga, "submit_self_evaluation", [ev.id, JSON.stringify({ punct: { rating: 5 }, care: { rating: null } }), "Je suis ponctuelle"])).toMatchObject({ ok: true });
    expect(await db.as(julie, "select self_scores->'punct'->>'rating' as r from public.evaluations where id = $1", [ev.id])).toEqual([{ r: "5" }]);
    expect(await db.rpc(julie, "share_evaluation", [ev.id])).toMatchObject({ ok: true });
    expect(await pushes(p.olga, "evaluation")).toHaveLength(2);
    expect(await db.as(olga, "select id from public.evaluations")).toHaveLength(1);
    expect(await db.rpc(julie, "save_evaluation", [ev.id, null, null, null, null, null, JSON.stringify(scores), null, null, "[]"])).toMatchObject({ ok: false, reason: "evaluation_locked" });
    await expect(db.admin("update public.evaluations set average = 1 where id = $1", [ev.id])).rejects.toThrow(/evaluation_locked/);
    expect(await db.rpc(julie, "delete_evaluation", [ev.id])).toMatchObject({ ok: false, reason: "evaluation_locked" });
    expect(await db.rpc(marie, "acknowledge_evaluation", [ev.id])).toMatchObject({ ok: false, reason: "not_found" });
    expect(await db.rpc(olga, "acknowledge_evaluation", [ev.id, "D'accord, sauf le 2 déc."])).toMatchObject({ ok: true });
    expect(await db.rpc(olga, "acknowledge_evaluation", [ev.id])).toMatchObject({ ok: false, reason: "not_shared" });
    expect(await db.rpc(julie, "add_evaluation_addendum", [ev.id, "Correction : la date était le 3 déc."])).toMatchObject({ ok: true });
    const read = await db.rpc<{ addenda: unknown[]; employee_comment: string; average: number }[]>(olga, "my_evaluations");
    expect(read[0]).toMatchObject({ employee_comment: "D'accord, sauf le 2 déc.", average: 4.5 });
    expect(read[0].addenda).toHaveLength(1);
    const next = await db.rpc<{ id: string }>(tina, "save_evaluation", [null, p.olga, tpl.id, ids.gat, null, null, "{}", null, null, "[]"]);
    const [row] = await db.as<{ previous_goals: { text: string; result: string | null }[] }>(tina, "select previous_goals from public.evaluations where id = $1", [next.id]);
    expect(row.previous_goals).toMatchObject([{ text: "Moins d'un trou par semaine", result: null }]);
    const goalId = (row.previous_goals[0] as unknown as { id: string }).id;
    await db.rpc(tina, "save_evaluation", [next.id, null, null, null, null, null, "{}", null, null, "[]", JSON.stringify([{ id: goalId, result: "partly", note: "2 trous en nov." }])]);
    expect(await db.as(tina, "select previous_goals->0->>'result' as r from public.evaluations where id = $1", [next.id])).toEqual([{ r: "partly" }]);
    expect(await db.rpc(tina, "share_evaluation", [next.id])).toMatchObject({ ok: false, reason: "no_ratings" });
    expect(await db.rpc(tina, "delete_evaluation", [next.id])).toMatchObject({ ok: true });
    const report = await db.rpc<{ criterion_id: string; average: number }[]>(julie, "evaluation_report", [tpl.id]);
    expect(report.find((r) => r.criterion_id === "punct")).toMatchObject({ average: 4 });
  });

  it("evaluations coming due: end of probation for people hired about 3 months ago", async () => {
    await db.admin("update public.employments set start_date = $1 where id = $2", [daysAgo(85), emp.paul]);
    const due = await db.rpc<{ person_id: string; kind: string }[]>(julie, "evaluations_due");
    expect(due.some((d) => d.person_id === p.paul && d.kind === "probation")).toBe(true);
    expect((await db.rpc<{ person_id: string }[]>(tony, "evaluations_due")).some((d) => d.person_id === p.paul)).toBe(true);
    expect(await db.rpc(luc, "evaluations_due")).toEqual([]);
    const r1 = await db.admin<{ r: { evaluations_due: number } }>("select app.hr_daily() as r");
    expect(r1[0].r.evaluations_due).toBeGreaterThan(0);
    const r2 = await db.admin<{ r: { evaluations_due: number; expiring: number } }>("select app.hr_daily() as r");
    expect(r2[0].r).toMatchObject({ evaluations_due: 0, expiring: 0 });
  });

  it("quizzes: random pool, one answer at a time with the explanation, limited attempts, wait between tries, recurring", async () => {
    const quiz = [
      { id: "q1", type: "single", question: "Cycle minimum à 134 °C ?", choices: ["1 min", "3 min", "30 min"], answer: 1, explanation: "Protocole P-12" },
      { id: "q2", type: "multi", question: "EPI pour une phénolisation ?", choices: ["Gants", "Lunettes", "Bottes"], answers: [0, 1], explanation: "Gants et lunettes" },
      { id: "q3", type: "truefalse", question: "On réutilise les limes ?", choices: ["Vrai", "Faux"], answer: 1 },
    ];
    const right: Record<string, number[]> = { q1: [1], q2: [1, 0], q3: [1] };
    const wrong: Record<string, number[]> = { q1: [0], q2: [0], q3: [0] };
    const [qz] = await db.as<{ id: string }>(julie,
      "insert into public.courses (kind, title, quiz, pass_percent, draw_count, max_attempts, open_to_audience, location_ids) values ('quiz', 'Stérilisation', $1, 100, 2, 2, true, $2) returning id",
      [JSON.stringify(quiz), [ids.gat]]);
    expect((await db.rpc<{ id: string }[]>(olga, "my_courses")).some((c) => c.id === qz.id)).toBe(true);
    expect((await db.rpc<{ id: string }[]>(luc, "my_courses")).some((c) => c.id === qz.id)).toBe(false);
    expect(await db.rpc(luc, "start_quiz", [qz.id])).toMatchObject({ ok: false, reason: "not_assigned" });
    type Start = { ok: boolean; attempt_id: string; questions: Record<string, unknown>[] };
    const run = async (answers: Record<string, number[]>) => {
      const st = await db.rpc<Start>(olga, "start_quiz", [qz.id]);
      expect(st.questions).toHaveLength(2);
      expect(st.questions.every((q) => !("answer" in q) && !("answers" in q) && !("explanation" in q))).toBe(true);
      expect((await db.rpc<Start>(olga, "start_quiz", [qz.id])).attempt_id).toBe(st.attempt_id); // resumes
      for (const q of st.questions) {
        const res = await db.rpc<{ ok: boolean; correct: boolean; explanation: string | null }>(olga, "answer_quiz", [st.attempt_id, q.id, answers[q.id as string]]);
        expect(res.correct).toBe(answers === right);
        expect(await db.rpc(olga, "answer_quiz", [st.attempt_id, q.id, right[q.id as string]])).toMatchObject({ ok: false, reason: "already_answered" });
      }
      return db.rpc<{ score: number; passed: boolean }>(olga, "finish_quiz", [st.attempt_id]);
    };
    expect(await run(wrong)).toMatchObject({ score: 0, passed: false });
    expect(await run(right)).toMatchObject({ score: 100, passed: true });
    // Passed: practice is allowed; badges for the first pass and the perfect score
    expect((await db.rpc<Start>(olga, "start_quiz", [qz.id])).ok).toBe(true);
    const codes = (await db.admin<{ badge_code: string }>("select badge_code from public.person_badges where person_id = $1", [p.olga])).map((b) => b.badge_code);
    expect(codes).toEqual(expect.arrayContaining(["quiz_first", "quiz_perfect"]));
    // Two failed tries and no more attempts
    const [hard] = await db.as<{ id: string }>(julie, "insert into public.courses (kind, title, quiz, pass_percent, max_attempts) values ('quiz', 'Difficile', $1, 100, 1) returning id", [JSON.stringify(quiz.slice(0, 1))]);
    await db.rpc(julie, "assign_course", [hard.id, [p.olga]]);
    const a = await db.rpc<Start>(olga, "start_quiz", [hard.id]);
    await db.rpc(olga, "answer_quiz", [a.attempt_id, "q1", [0]]);
    await db.rpc(olga, "finish_quiz", [a.attempt_id]);
    expect(await db.rpc(olga, "start_quiz", [hard.id])).toMatchObject({ ok: false, reason: "no_attempts_left" });
    // Wait between tries
    const [slow] = await db.as<{ id: string }>(julie, "insert into public.courses (kind, title, quiz, pass_percent, retry_wait_hours) values ('quiz', 'Attendre', $1, 100, 24) returning id", [JSON.stringify(quiz.slice(0, 1))]);
    await db.rpc(julie, "assign_course", [slow.id, [p.olga]]);
    const b = await db.rpc<Start>(olga, "start_quiz", [slow.id]);
    await db.rpc(olga, "finish_quiz", [b.attempt_id]);
    expect(await db.rpc(olga, "start_quiz", [slow.id])).toMatchObject({ ok: false, reason: "wait" });
    // Recurring: due again 12 months after the last pass
    await db.admin("update public.courses set repeat_months = 12 where id = $1", [qz.id]);
    await db.admin("update public.course_progress set passed_at = now() - interval '13 months' where course_id = $1 and person_id = $2", [qz.id, p.olga]);
    const again = (await db.rpc<{ id: string; due_again: boolean; passed_at: string | null }[]>(olga, "my_courses")).find((c) => c.id === qz.id);
    expect(again).toMatchObject({ due_again: true, passed_at: null });
    // Results for managers: who, best score, and the questions people get wrong
    const results = await db.rpc<{ ok: boolean; people: { person_id: string; best_score: number }[]; questions: { id: string; wrong: number }[] }>(julie, "quiz_results", [qz.id]);
    expect(results.people.find((x) => x.person_id === p.olga)?.best_score).toBe(100);
    expect(results.questions.reduce((n, q) => n + q.wrong, 0)).toBe(2);
    expect(await db.rpc(olga, "quiz_results", [qz.id])).toMatchObject({ ok: false });
  });

  it("quizzes written by employees: approved by a manager before others see them", async () => {
    const qs = [{ type: "single", question: "Angle de coupe ?", choices: ["Droit", "Arrondi"], answer: 0, explanation: "Évite l'incarnation" }];
    expect(await db.rpc(olga, "save_my_quiz", [null, "Coupe d'ongle", null, JSON.stringify([{ question: "x", choices: ["a", "b"], answer: 5 }])])).toMatchObject({ ok: false, reason: "answer" });
    const mine = await db.rpc<{ ok: boolean; id: string }>(olga, "save_my_quiz", [null, "Coupe d'ongle", "Pour les nouvelles", JSON.stringify(qs)]);
    expect(mine.ok).toBe(true);
    expect((await db.rpc<{ id: string }[]>(marie, "my_courses")).some((c) => c.id === mine.id)).toBe(false);
    expect((await db.rpc<{ review_status: string }[]>(olga, "my_authored_quizzes"))[0]).toMatchObject({ review_status: "pending" });
    expect((await db.rpc<{ id: string }[]>(julie, "quizzes_to_review")).some((q) => q.id === mine.id)).toBe(true);
    expect(await db.rpc(luc, "quizzes_to_review")).toEqual([]);
    expect(await db.rpc(marie, "review_quiz", [mine.id, true])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "review_quiz", [mine.id, false, "Ajoutez une 2e question"])).toMatchObject({ ok: true });
    expect((await db.rpc<{ review_status: string; review_note: string }[]>(olga, "my_authored_quizzes"))[0]).toMatchObject({ review_status: "rejected", review_note: "Ajoutez une 2e question" });
    expect(await db.rpc(olga, "save_my_quiz", [mine.id, "Coupe d'ongle", null, JSON.stringify([...qs, { type: "truefalse", question: "Coins coupés ?", choices: ["Vrai", "Faux"], answer: 1 }])])).toMatchObject({ ok: true });
    expect(await db.rpc(julie, "review_quiz", [mine.id, true])).toMatchObject({ ok: true });
    expect((await db.rpc<{ id: string }[]>(marie, "my_courses")).some((c) => c.id === mine.id)).toBe(true);
    expect(await db.rpc(olga, "save_my_quiz", [mine.id, "Changé", null, JSON.stringify(qs)])).toMatchObject({ ok: false, reason: "published" });
    expect((await db.admin("select 1 from public.person_badges where person_id = $1 and badge_code = 'quiz_author'", [p.olga])).length).toBe(1);
  });

  it("badges: seniority, on-time streak, recognition; shared in the clinic channel unless turned off; milestones to the owner", async () => {
    // Three past shifts punched in on time, then a late one (most recent): the streak restarts
    const [loc] = await db.admin<{ late_alert_minutes: number | null }>("select late_alert_minutes from public.locations where id = $1", [ids.gat]);
    expect(loc).toBeTruthy();
    const days = [40, 39, 38, 37];
    for (const d of days) {
      const day = daysAgo(d);
      const week = mondayOf(day);
      await db.admin("insert into public.schedule_weeks (location_id, week_start, status) values ($1, $2, 'published') on conflict (location_id, week_start) do update set status = 'published'", [ids.gat, week]);
      await db.admin("insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5)", [ids.gat, week, emp.olga, `${day}T14:00:00Z`, `${day}T22:00:00Z`]);
      const at = d === 37 ? `${day}T14:40:00Z` : `${day}T13:55:00Z`;
      await db.admin("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at) values ($1, $2, $3, $4, 'in', 'manual', $5)", [acct, p.olga, emp.olga, ids.gat, at]);
    }
    expect(await db.admin("select app.on_time_streak($1) as n", [p.olga])).toEqual([{ n: 0 }]);
    await db.admin("update public.punches set occurred_at = occurred_at - interval '50 minutes' where person_id = $1 and occurred_at::date = $2::date", [p.olga, daysAgo(37)]);
    expect(await db.admin("select app.on_time_streak($1) as n", [p.olga])).toEqual([{ n: 4 }]);

    const [owner] = await db.admin<{ id: string }>("select person_id as id from public.role_assignments where role = 'owner' and account_id = $1", [acct]);
    await db.admin("select app.award_badges($1)", [p.olga]);
    const codes = (await db.admin<{ badge_code: string }>("select badge_code from public.person_badges where person_id = $1", [p.olga])).map((b) => b.badge_code);
    expect(codes).toEqual(expect.arrayContaining(["tenure_3m", "tenure_6m", "tenure_1y", "file_complete"]));
    expect(codes).not.toContain("tenure_2y");
    // Given when she finished her first quiz (badges are checked then too); the owner hears about the 1-year milestone once
    expect((await pushes(owner.id, "milestone")).filter((x) => x.body.includes("Olga Badge"))).toHaveLength(1);
    const [chan] = await db.admin<{ id: string }>("select id from public.chat_conversations where kind = 'channel' and location_id = $1 and job_role_id is null", [ids.gat]);
    expect((await db.admin("select 1 from public.chat_messages where conversation_id = $1 and body like '%Olga Badge%1 an%'", [chan.id])).length).toBe(1);
    // Running again gives nothing new
    expect(await db.admin("select app.award_badges($1) as n", [p.olga])).toEqual([{ n: 0 }]);

    // Recognition: coworkers at the same clinic, 3 a week; managers without limit
    expect(await db.rpc(luc, "give_kudos", [p.olga, "great_help"])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(marie, "give_kudos", [p.olga, "bribe"])).toMatchObject({ ok: false, reason: "kind" });
    for (const k of ["great_help", "team_spirit", "patient_compliment"]) expect(await db.rpc(marie, "give_kudos", [p.olga, k, "Merci !"])).toMatchObject({ ok: true });
    expect(await db.rpc(marie, "give_kudos", [p.olga, "above_and_beyond"])).toMatchObject({ ok: false, reason: "weekly_limit" });
    expect(await db.rpc(julie, "give_kudos", [p.olga, "above_and_beyond", "Bravo"])).toMatchObject({ ok: true });
    expect(await pushes(p.olga, "kudos")).toHaveLength(4);
    const mine = await db.rpc<{ ok: boolean; badges: { code: string; earned_at: string | null; progress: { value: number; target: number } | null }[]; kudos: unknown[] }>(olga, "my_badges");
    expect(mine.kudos).toHaveLength(4);
    expect(mine.badges.find((b) => b.code === "kudos_help")?.earned_at).toBeTruthy();
    expect(mine.badges.find((b) => b.code === "on_time_20")?.progress).toEqual({ value: 4, target: 20 });
    expect(await db.as(luc, "select 1 from public.person_badges where person_id = $1", [p.olga])).toHaveLength(0);
    expect(await db.as(marie, "select 1 from public.kudos where to_person_id = $1", [p.olga])).toHaveLength(3); // her own
    expect(await db.as(julie, "select 1 from public.kudos where to_person_id = $1", [p.olga])).toHaveLength(4);

    // Sharing turned off: no post in the channel
    await db.rpc(olga, "set_notification_settings", [null, false]);
    expect(await db.rpc(olga, "my_notification_settings")).toEqual({ chat_push: true, share_badges: false });
    const posts = (await db.admin("select 1 from public.chat_messages where conversation_id = $1 and body like '%Olga Badge%'", [chan.id])).length;
    await db.rpc(tina, "give_kudos", [p.olga, "great_help"]);
    expect((await db.admin("select 1 from public.chat_messages where conversation_id = $1 and body like '%Olga Badge%'", [chan.id])).length).toBe(posts);
  });

  it("clinic badge: every open shift filled last month, given once", async () => {
    const [aylmer] = await db.as<{ id: string }>(tony, "insert into public.locations (company_id, name, province) values ($1, 'Aylmer', 'QC') returning id", [ids.coQc]);
    const d = new Date();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - 1);
    const day = new Date(d.getTime() + 9 * 86_400_000).toISOString().slice(0, 10);
    const week = mondayOf(day);
    await db.admin("insert into public.schedule_weeks (location_id, week_start, status) values ($1, $2, 'published')", [aylmer.id, week]);
    await db.admin("insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5)", [aylmer.id, week, emp.olga, `${day}T14:00:00Z`, `${day}T22:00:00Z`]);
    expect((await db.admin<{ n: number }>("select app.award_clinic_badges() as n"))[0].n).toBeGreaterThanOrEqual(1);
    expect(await db.admin("select 1 from public.location_badges where location_id = $1", [aylmer.id])).toHaveLength(1);
    expect(await db.admin("select 1 from public.location_badges where location_id = $1 and false", [aylmer.id])).toHaveLength(0);
    await db.admin("select app.award_clinic_badges()");
    expect(await db.admin("select 1 from public.location_badges where location_id = $1", [aylmer.id])).toHaveLength(1);
  });
});

describe("Phase 4: employee information, departures, birthdays", () => {
  let nora: TestUser; // Gatineau employee who leaves
  let bea: TestUser; // Gatineau employee with a birthday
  const p: Record<string, string> = {};
  const emp: Record<string, string> = {};
  const pushes = (person: string, type: string) =>
    db.admin<{ title: string; body: string }>("select title, body from app.notifications where person_id = $1 and data->>'type' = $2 order by created_at", [person, type]);

  beforeAll(async () => {
    const people = await db.as<{ id: string; email: string }>(
      tony,
      "insert into public.persons (first_name, last_name, email, preferred_locale) values ('Nora', 'Depart', 'nora.off@example.com', 'fr-CA'), ('Bea', 'Fete', 'bea.bday@example.com', 'en-CA') returning id, email",
    );
    for (const x of people) p[x.email.split(".")[0]] = x.id;
    for (const who of ["nora", "bea"]) {
      const [e] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id) values ($1, $2) returning id", [p[who], ids.coQc]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [e.id, ids.gat]);
      emp[who] = e.id;
    }
    nora = await db.createUser("nora.off@example.com");
    bea = await db.createUser("bea.bday@example.com");
  });

  it("employee information: the employee and their managers only; managers told when it changes", async () => {
    const info = { phone: "819-555-0101", address_line: "12 rue Laval", city: "Gatineau", province: "QC", postal_code: "j8x 1a1", emergency_name: "Paul Fete", emergency_relation: "Conjoint", emergency_phone: "819-555-0199", birthday_month: 12, birthday_day: 25, share_birthday: true };
    const res = await db.rpc<{ ok: boolean; profile: Record<string, unknown> }>(bea, "update_my_profile", [JSON.stringify(info)]);
    expect(res.ok).toBe(true);
    expect(res.profile).toMatchObject({ postal_code: "J8X 1A1", emergency_phone: "819-555-0199", birthday_month: 12 });
    expect((await pushes(ids.julie, "profile")).at(-1)?.body).toContain("Bea Fete");
    expect(await db.rpc(bea, "update_my_profile", [JSON.stringify({ birthday_month: 2, birthday_day: 30 })])).toMatchObject({ ok: false, reason: "birthday" });
    expect(await db.rpc(bea, "update_my_profile", [JSON.stringify({ ...info, birthday_month: 2, birthday_day: 29 })])).toMatchObject({ ok: true });
    expect(await db.as(julie, "select emergency_name from public.person_profiles where person_id = $1", [p.bea])).toEqual([{ emergency_name: "Paul Fete" }]);
    expect(await db.as(marie, "select 1 from public.person_profiles where person_id = $1", [p.bea])).toHaveLength(0);
    expect(await db.as(luc, "select 1 from public.person_profiles where person_id = $1", [p.bea])).toHaveLength(0);
    expect(await db.rpc(marie, "person_profile", [p.bea])).toMatchObject({ ok: false });
    expect(await db.rpc(julie, "update_person_profile", [p.bea, JSON.stringify({ ...info, emergency_phone: "819-555-0000" })])).toMatchObject({ ok: true });
    expect(await db.rpc(marie, "update_person_profile", [p.bea, JSON.stringify(info)])).toMatchObject({ ok: false, reason: "not_allowed" });
  });

  it("departure: ends the employment, frees later shifts, turns the app off on the day after; the file stays for HR", async () => {
    const [item] = await db.as<{ id: string }>(tony, "insert into public.onboarding_items (title, stage, auto_check, sort) values ('Accès désactivé', 'offboarding', 'access_revoked', 1) returning id");
    const [keys] = await db.as<{ id: string }>(tony, "insert into public.onboarding_items (title, stage, sort) values ('Clés récupérées', 'offboarding', 2) returning id");
    // The new-hire checklist doesn't show departure items
    expect((await db.rpc<{ items: { id: string }[] }>(julie, "person_checklist", [p.nora])).items.some((i) => i.id === item.id)).toBe(false);
    const week = "2027-03-01";
    await db.admin("insert into public.schedule_weeks (location_id, week_start, status) values ($1, $2, 'published') on conflict do nothing", [ids.gat, week]);
    const [later] = await db.admin<{ id: string }>("insert into public.shifts (location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, '2027-03-02T14:00:00Z', '2027-03-02T22:00:00Z') returning id", [ids.gat, week, emp.nora]);
    expect(await db.rpc(marie, "start_offboarding", [p.nora, "2027-02-26", "resignation"])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "start_offboarding", [ids.tony, "2027-02-26", "other"])).toMatchObject({ ok: false });
    expect(await db.rpc(julie, "start_offboarding", [p.nora, "2027-02-26", "resignation", "Départ pour l'Ontario"])).toMatchObject({ ok: true, employments_ended: 1 });
    expect(await db.admin("select end_date::text d from public.employments where id = $1", [emp.nora])).toEqual([{ d: "2027-02-26" }]);
    expect(await db.admin("select employment_id from public.shifts where id = $1", [later.id])).toEqual([{ employment_id: null }]);
    const off = await db.rpc<{ ok: boolean; offboarding: { revoke_access_on: string }; items: { id: string; done: boolean }[] }>(julie, "person_offboarding", [p.nora]);
    expect(off.offboarding.revoke_access_on).toBe("2027-02-27");
    expect(off.items.find((i) => i.id === item.id)?.done).toBe(false);
    expect(await db.as(marie, "select 1 from public.offboardings where person_id = $1", [p.nora])).toHaveLength(0);
    // Still has access until the day comes
    await db.admin("insert into app.push_tokens (token, person_id, user_id, platform) values ('ExponentPushToken[nora]', $1, $2, 'ios')", [p.nora, nora.id]);
    expect(await db.rpc(nora, "my_access")).toEqual({ revoked: false });
    expect(await db.as(nora, "select id from public.persons where id = $1", [p.nora])).toHaveLength(1);
    await db.admin("update public.offboardings set revoke_access_on = current_date where person_id = $1", [p.nora]);
    expect(await db.admin("select app.offboarding_daily() as n")).toEqual([{ n: 1 }]);
    // Access off: no data, no notifications, no push tokens
    expect(await db.rpc(nora, "my_access")).toEqual({ revoked: true });
    expect(await db.as(nora, "select id from public.persons")).toHaveLength(0);
    expect(await db.rpc(nora, "my_records")).toEqual([]);
    expect(await db.rpc(nora, "my_profile")).toBeNull();
    expect(await db.admin("select 1 from app.push_tokens where person_id = $1", [p.nora])).toHaveLength(0);
    const before = (await db.admin("select 1 from app.notifications where person_id = $1", [p.nora])).length;
    await db.admin("select app.notify(array[$1::uuid], 'a', 'b', 'c', 'd')", [p.nora]);
    expect((await db.admin("select 1 from app.notifications where person_id = $1", [p.nora])).length).toBe(before);
    // HR still has the file; the departure list ticks itself
    expect((await db.rpc<{ items: { id: string; done: boolean }[] }>(julie, "person_offboarding", [p.nora])).items.find((i) => i.id === item.id)?.done).toBe(true);
    expect(await db.rpc(julie, "add_person_record", [p.nora, "note", "Entrevue de départ", "Bonne expérience."])).toMatchObject({ ok: true });
    expect(await db.rpc(julie, "check_onboarding_item", [p.nora, keys.id, true])).toMatchObject({ ok: true });
    expect((await db.rpc<{ id: string; access_revoked: boolean; last_day: string }[]>(julie, "hr_people")).find((x) => x.id === p.nora)).toMatchObject({ access_revoked: true, last_day: "2027-02-26" });
    // Turned back on by hand (a mistake), then off again right away
    expect(await db.rpc(julie, "set_access", [p.nora, true])).toMatchObject({ ok: true });
    expect(await db.as(nora, "select id from public.persons where id = $1", [p.nora])).toHaveLength(1);
    expect(await db.rpc(julie, "set_access", [p.nora, false])).toMatchObject({ ok: true });
    expect(await db.rpc(nora, "my_access")).toEqual({ revoked: true });
    expect(await db.rpc(julie, "set_access", [ids.tony, false])).toMatchObject({ ok: false });
  });

  it("birthdays: reminders before, automatic messages from the owner and managers in the person's language, channel post", async () => {
    const today = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Toronto" }));
    const inDays = (n: number) => {
      const d = new Date(today);
      d.setDate(d.getDate() + n);
      return { m: d.getMonth() + 1, d: d.getDate() };
    };
    // Reminder 3 days before
    const soon = inDays(3);
    await db.admin("update public.person_profiles set birthday_month = $1, birthday_day = $2 where person_id = $3", [soon.m, soon.d, p.bea]);
    await db.as(tony, "insert into public.birthday_settings (auto_message) values (true)");
    expect(await db.as(marie, "select 1 from public.birthday_settings")).toHaveLength(0);
    await expect(db.as(julie, "update public.birthday_settings set auto_message = false returning 1")).resolves.toHaveLength(0);
    let r = (await db.admin<{ r: { reminders: number; messages: number } }>("select app.birthdays_daily() as r"))[0].r;
    expect(r.reminders).toBeGreaterThanOrEqual(1);
    expect((await pushes(ids.julie, "birthday")).at(-1)?.title).toBe("Anniversaire à venir");
    expect((await db.rpc<{ person_id: string }[]>(julie, "upcoming_birthdays", [30])).some((x) => x.person_id === p.bea)).toBe(true);
    expect(await db.rpc(luc, "upcoming_birthdays", [30])).toEqual([]);
    // On the day
    const now = inDays(0);
    await db.admin("update public.person_profiles set birthday_month = $1, birthday_day = $2 where person_id = $3", [now.m, now.d, p.bea]);
    expect(await db.rpc(julie, "set_my_birthday_message", [true, null, "Happy birthday {name}, from Julie!"])).toMatchObject({ ok: true });
    r = (await db.admin<{ r: { reminders: number; messages: number; posts: number } }>("select app.birthdays_daily() as r"))[0].r;
    expect(r.messages).toBeGreaterThanOrEqual(2); // owner and Julie (the Gatineau manager)
    const msgs = await db.admin<{ body: string; sender: string }>(
      `select m.body, app.person_name(m.sender_id) as sender from public.chat_messages m join public.chat_conversations c on c.id = m.conversation_id
       where c.kind = 'direct' and c.direct_key like '%' || $1 || '%' order by m.created_at`, [p.bea]);
    expect(msgs.find((m) => m.sender === "Julie Gagnon")?.body).toBe("Happy birthday Bea, from Julie!");
    expect(msgs.find((m) => m.sender === "Antoun Hajj")?.body).toBe("Happy birthday Bea! The whole team wishes you a wonderful day. 🎂");
    expect((await pushes(p.bea, "chat")).length).toBeGreaterThanOrEqual(2);
    const [chan] = await db.admin<{ id: string }>("select id from public.chat_conversations where kind = 'channel' and location_id = $1 and job_role_id is null", [ids.gat]);
    expect(await db.admin("select 1 from public.chat_messages where conversation_id = $1 and body like '🎂 Bea Fete%'", [chan.id])).toHaveLength(1);
    // Bea can read the messages in her chat
    expect((await db.rpc<{ id: string }[]>(bea, "my_conversations")).length).toBeGreaterThanOrEqual(2);
    // Once only
    r = (await db.admin<{ r: { reminders: number; messages: number; posts: number } }>("select app.birthdays_daily() as r"))[0].r;
    expect(r).toMatchObject({ messages: 0, posts: 0 });
    // A manager who opts out sends nothing; someone who doesn't share gets no channel post
    await db.rpc(julie, "set_my_birthday_message", [false, null, null]);
    await db.admin("delete from app.hr_reminders where key like 'bday-%'");
    await db.admin("update public.person_profiles set share_birthday = false where person_id = $1", [p.bea]);
    r = (await db.admin<{ r: { reminders: number; messages: number; posts: number } }>("select app.birthdays_daily() as r"))[0].r;
    expect(r).toMatchObject({ messages: 1, posts: 0 });
    // Feb 29 is celebrated on Feb 28 in other years
    expect(await db.admin("select app.birthday_on(2::smallint, 29::smallint, 2027)::text d")).toEqual([{ d: "2027-02-28" }]);
    expect(await db.admin("select app.birthday_on(2::smallint, 29::smallint, 2028)::text d")).toEqual([{ d: "2028-02-29" }]);
    const missing = await db.rpc<{ name: string }[]>(julie, "missing_birthdays");
    expect(missing.some((x) => x.name === "Marie Tremblay")).toBe(true);
    expect(missing.some((x) => x.name === "Bea Fete")).toBe(false);
  });
});

describe("Dec 8: automatic punch-out at the end of the shift, forgotten lunch", () => {
  const p: Record<string, string> = {};
  const emp: Record<string, string> = {};
  const u: Record<string, TestUser> = {};
  const punchesOf = (who: string) =>
    db.admin<{ kind: string; method: string; flags: string[]; occurred_at: string }>(
      "select kind, method::text, flags, occurred_at::text from public.punches where person_id = $1 order by occurred_at, recorded_at", [p[who]]);
  const addPunch = async (who: string, kind: string, minutes: number) =>
    db.admin("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at) select account_id, $1, $2, $3, $4, 'phone_geofence', now() + make_interval(mins => $5) from public.persons where id = $1",
      [p[who], emp[who], ids.gat, kind, minutes]);
  const addShift = async (who: string, startMin: number, endMin: number, breakMin = 30) => {
    const [w] = await db.admin<{ w: string }>("select (date_trunc('week', (now() + make_interval(mins => $1)) at time zone 'America/Toronto'))::date::text as w", [startMin]);
    await db.admin("insert into public.schedule_weeks (account_id, location_id, week_start, status, published_at) select account_id, id, $2, 'published', now() from public.locations where id = $1 on conflict (location_id, week_start) do update set status = 'published'", [ids.gat, w.w]);
    await db.admin("insert into public.shifts (account_id, location_id, week_start, employment_id, starts_at, ends_at, unpaid_break_minutes) select account_id, id, $2, $3, now() + make_interval(mins => $4), now() + make_interval(mins => $5), $6 from public.locations where id = $1",
      [ids.gat, w.w, emp[who], startMin, endMin, breakMin]);
  };

  beforeAll(async () => {
    const people = await db.as<{ id: string; email: string }>(
      tony,
      "insert into public.persons (first_name, last_name, email) values ('Amy', 'Auto', 'amy.auto@example.com'), ('Ben', 'Lunch', 'ben.auto@example.com'), ('Cal', 'Soon', 'cal.auto@example.com'), ('Dan', 'Break', 'dan.auto@example.com'), ('Eve', 'Off', 'eve.auto@example.com'), ('Fay', 'Far', 'fay.auto@example.com'), ('Gus', 'Offline', 'gus.auto@example.com') returning id, email",
    );
    for (const x of people) p[x.email.split(".")[0]] = x.id;
    for (const who of ["amy", "ben", "cal", "dan", "eve", "fay", "gus"]) {
      const [e] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id, start_date) values ($1, $2, current_date - 5) returning id", [p[who], ids.coQc]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [e.id, ids.gat]);
      emp[who] = e.id;
      u[who] = await db.createUser(`${who}.auto@example.com`);
    }
  });

  it("2 hours after the shift ended: punched out at the end of the shift, once; a forgotten lunch ends at its planned length", async () => {
    await addShift("amy", -400, -130);
    await addPunch("amy", "in", -405);
    await addShift("ben", -400, -150, 30);
    await addPunch("ben", "in", -400);
    await addPunch("ben", "break_start", -300); // never came back from lunch
    await addShift("cal", -300, -60); // ended only an hour ago
    await addPunch("cal", "in", -300);

    await db.admin("select app.check_attendance()");
    const amy = await punchesOf("amy");
    expect(amy.map((x) => [x.kind, x.method])).toEqual([["in", "phone_geofence"], ["out", "auto"]]);
    expect(amy[1].flags).toEqual(["auto_out"]);
    const [{ shift_end }] = await db.admin<{ shift_end: string }>("select ends_at::text as shift_end from public.shifts where employment_id = $1", [emp.amy]);
    expect(Date.parse(amy[1].occurred_at)).toBe(Date.parse(shift_end));
    expect((await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Départ pointé automatiquement'", [p.amy])).length).toBe(1);

    const ben = await punchesOf("ben");
    expect(ben.map((x) => x.kind)).toEqual(["in", "break_start", "break_end", "out"]);
    expect(ben[2]).toMatchObject({ method: "auto", flags: ["auto_lunch_end"] });
    expect(Date.parse(ben[2].occurred_at) - Date.parse(ben[1].occurred_at)).toBe(30 * 60_000);
    expect(ben[3].flags).toEqual(["auto_out"]);
    expect(await db.admin("select app.punch_state($1) s", [p.ben])).toEqual([{ s: "off" }]);

    expect((await punchesOf("cal")).map((x) => x.kind)).toEqual(["in"]);

    await db.admin("select app.check_attendance()");
    expect(await punchesOf("amy")).toHaveLength(2);
    expect((await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Départ pointé automatiquement'", [p.amy])).length).toBe(1);
  });

  it("a real punch-out after the automatic one replaces it, flagged; the automatic one stays in the history", async () => {
    expect(await db.rpc(u.amy, "my_punch_state")).toMatchObject({ state: "off" });
    expect((await db.rpc<{ auto_out_at: string | null }>(u.amy, "my_punch_state")).auto_out_at).not.toBeNull();
    const r = await db.rpc<{ accepted: boolean; kind: string }>(u.amy, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10, null, false, false, null, "out"]);
    expect(r).toMatchObject({ accepted: true, kind: "out" });
    const amy = await punchesOf("amy");
    expect(amy.map((x) => x.kind)).toEqual(["in", "out"]);
    expect(amy[1].flags).toContain("after_auto_out");
    expect(amy[1].method).toBe("phone_geofence");
    expect(await db.admin("select action from public.punch_history where person_id = $1", [p.amy])).toEqual([{ action: "delete" }]);
    expect((await db.rpc<{ auto_out_at: string | null }>(u.amy, "my_punch_state")).auto_out_at).toBeNull();
    // Off without an automatic punch-out: punching out is still refused
    expect(await db.rpc(u.cal, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10, null, false, false, null, "break_end"])).toMatchObject({ accepted: false, reason: "not_on_break" });
  });

  it("a refused punch-out (too far, wrong QR code) leaves the automatic punch-out in place", async () => {
    await addShift("fay", -400, -130);
    await addPunch("fay", "in", -400);
    await db.admin("select app.check_attendance()");
    expect((await punchesOf("fay")).map((x) => x.kind)).toEqual(["in", "out"]);
    expect(await db.rpc(u.fay, "punch_with_location", [ids.gat, FAR.lat, FAR.lon, 10, null, false, false, null, "out"])).toMatchObject({ accepted: false, reason: "outside_geofence" });
    expect(await db.rpc(u.fay, "punch_with_qr", [ids.gat, "AAAAAA", false, null, "out"])).toMatchObject({ accepted: false, reason: "invalid_qr" });
    const fay = await punchesOf("fay");
    expect(fay.map((x) => [x.kind, x.method])).toEqual([["in", "phone_geofence"], ["out", "auto"]]);
    expect(await db.admin("select 1 from public.punch_history where person_id = $1", [p.fay])).toEqual([]);
    expect(await db.admin("select app.punch_state($1) s", [p.fay])).toEqual([{ s: "off" }]);
  });

  it("a punch-out made offline before the automatic one, sent later, replaces it", async () => {
    await addShift("gus", -400, -130);
    await addPunch("gus", "in", -400);
    await db.admin("select app.check_attendance()");
    expect((await punchesOf("gus")).map((x) => x.kind)).toEqual(["in", "out"]);
    const [{ at }] = await db.admin<{ at: string }>("select (now() - interval '200 minutes')::text as at");
    const r = await db.rpc<{ accepted: boolean; kind: string }>(u.gus, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10, null, false, true, at, "out"]);
    expect(r).toMatchObject({ accepted: true, kind: "out" });
    const gus = await punchesOf("gus");
    expect(gus.map((x) => [x.kind, x.method])).toEqual([["in", "phone_geofence"], ["out", "phone_geofence"]]);
    expect(gus[1].flags).toEqual(expect.arrayContaining(["offline", "after_auto_out"]));
    expect(Date.parse(gus[1].occurred_at)).toBe(Date.parse(at));
    expect(await db.admin("select action from public.punch_history where person_id = $1", [p.gus])).toEqual([{ action: "delete" }]);
  });

  it("punching out during a lunch that ran long ends the lunch at its planned length; the setting can be turned off", async () => {
    await addPunch("dan", "in", -180);
    await addPunch("dan", "break_start", -120);
    const r = await db.rpc<{ accepted: boolean }>(u.dan, "punch_with_location", [ids.gat, NEAR.lat, NEAR.lon, 10, null, false, false, null, "out"]);
    expect(r.accepted).toBe(true);
    const dan = await punchesOf("dan");
    expect(dan.map((x) => x.kind)).toEqual(["in", "break_start", "break_end", "out"]);
    expect(dan[2].flags).toEqual(["auto_lunch_end"]);
    expect(Date.parse(dan[2].occurred_at) - Date.parse(dan[1].occurred_at)).toBe(30 * 60_000);
    expect(await db.admin("select app.punch_state($1) s", [p.dan])).toEqual([{ s: "off" }]);

    // Off at this clinic: nothing automatic; back on, done at the next check
    await db.as(tony, "update public.locations set auto_out_after_minutes = null where id = $1", [ids.gat]);
    await addShift("eve", -400, -130);
    await addPunch("eve", "in", -400);
    await db.admin("select app.check_attendance()");
    expect((await punchesOf("eve")).map((x) => x.kind)).toEqual(["in"]);
    await db.as(tony, "update public.locations set auto_out_after_minutes = 120 where id = $1", [ids.gat]);
    await db.admin("select app.check_attendance()");
    expect((await punchesOf("eve")).map((x) => x.kind)).toEqual(["in", "out"]);
    expect(await db.as(julie, "update public.locations set auto_out_after_minutes = 10 where id = $1 returning 1", [ids.gat]).catch((e) => String(e))).toContain("check");
  });
});

describe("Dec 8: payroll — holidays, balances, locked periods", () => {
  const lastPeriod = async () =>
    (await db.admin<{ s: string }>("select (date '2026-01-04' + 14 * floor(((now() at time zone 'America/Toronto')::date - date '2026-01-04') / 14.0)::int - 14)::text as s"))[0].s;

  it("statutory holidays are added for Quebec and Ontario every year; everyone reads them, admins edit them", async () => {
    const qc = await db.as<{ date: string }>(marie, "select date::text from public.holidays where province = 'QC' and extract(year from date) = 2027 order by date");
    expect(qc.map((x) => x.date)).toEqual(["2027-01-01", "2027-03-26", "2027-05-24", "2027-06-24", "2027-07-01", "2027-09-06", "2027-10-11", "2027-12-25"]);
    const on = await db.as<{ date: string }>(luc, "select date::text from public.holidays where province = 'ON' and extract(year from date) = 2027 order by date");
    expect(on.map((x) => x.date)).toEqual(["2027-01-01", "2027-02-15", "2027-03-26", "2027-05-24", "2027-07-01", "2027-09-06", "2027-10-11", "2027-12-25", "2027-12-26"]);
    // Canada Day on a Sunday is on Monday July 2 in Quebec (2028 is not; 2029 is)
    expect(await db.admin("select date::text d from app.default_holidays('QC', 2029) where name_en = 'Canada Day'")).toEqual([{ d: "2029-07-02" }]);
    await expect(db.as(marie, "insert into public.holidays (province, date, name_fr, name_en) values ('QC', '2027-04-02', 'x', 'x')")).rejects.toThrow();
    await db.as(tony, "update public.holidays set date = '2027-03-29', name_fr = 'Lundi de Pâques', name_en = 'Easter Monday' where province = 'QC' and date = '2027-03-26'");
    expect(await db.rpc(tony, "add_default_holidays", [2027])).toMatchObject({ ok: true, added: 1 }); // Good Friday back, Easter Monday kept
    await db.as(tony, "delete from public.holidays where province = 'QC' and date = '2027-03-29'");
    expect(await db.rpc(marie, "add_default_holidays", [2027])).toMatchObject({ ok: false });
  });

  it("balances: approved paid leave comes off, cancelled goes back; opening balances by HR only; sick days every year", async () => {
    const [req] = await db.admin<{ id: string }>(
      "insert into public.time_off_requests (account_id, person_id, type, start_date, end_date, status, paid_hours) select account_id, $1, 'vacation', '2027-02-01', '2027-02-02', 'approved', 16 from public.persons where id = $1 returning id",
      [ids.marie]);
    let b = await db.rpc<{ kind: string; hours: number }[]>(marie, "my_balances");
    expect(b.find((x) => x.kind === "vacation")?.hours).toBe(-16);
    await db.admin("update public.time_off_requests set status = 'cancelled' where id = $1", [req.id]);
    b = await db.rpc(marie, "my_balances");
    expect(b.find((x) => x.kind === "vacation")?.hours).toBe(0);

    expect(await db.rpc(julie, "adjust_balance", [ids.marie, ids.coQc, "vacation", 40, "opening", "From the old system"])).toMatchObject({ ok: true });
    expect(await db.rpc(luc, "adjust_balance", [ids.marie, ids.coQc, "vacation", 400, "opening", null])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "adjust_balance", [ids.marie, ids.coOn, "vacation", 4, "opening", null])).toMatchObject({ ok: false });
    expect((await db.rpc<{ kind: string; hours: number }[]>(marie, "my_balances")).find((x) => x.kind === "vacation")?.hours).toBe(40);
    expect(await db.rpc(luc, "person_balances", [ids.marie])).toMatchObject({ ok: false });
    expect(await db.as(luc, "select 1 from public.leave_ledger where person_id = $1", [ids.marie])).toHaveLength(0);

    // Sick days: none for 2026 (entered by hand); Quebec gives 2 days once 3 months of service; Ontario none by default
    expect(await db.admin("select app.payroll_daily('2026-12-20') r")).toEqual([{ r: { sick_grants: 0 } }]);
    await db.admin("select app.payroll_daily('2027-04-01')");
    await db.admin("select app.payroll_daily('2027-04-02')");
    const sick = await db.admin<{ hours: string; source: string }>("select hours::text, source from public.leave_ledger where person_id = $1 and kind = 'sick'", [ids.marie]);
    expect(sick).toEqual([{ hours: "16.00", source: "grant" }]);
    expect(await db.admin("select 1 from public.leave_ledger where person_id = $1 and kind = 'sick'", [ids.luc])).toHaveLength(0);
  });

  it("locking a pay period: everyone approved, totals checked, vacation accrued, punches and approvals frozen; unlocking needs a reason", async () => {
    const start = await lastPeriod();
    const rows = JSON.stringify([{ person_id: ids.marie, regular_minutes: 4800, overtime_minutes: 0, accrual_base_minutes: 4800 }]);
    expect(await db.rpc(julie, "lock_pay_period", [ids.coQc, start, rows])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(tony, "lock_pay_period", [ids.coQc, start, rows])).toMatchObject({ ok: false, reason: "not_approved" });
    const end = (await db.admin<{ e: string }>("select ($1::date + 14)::text as e", [start]))[0].e;
    await db.as(tony, "insert into public.timesheet_approvals (company_id, person_id, period_start, period_end, regular_minutes, overtime_minutes) values ($1, $2, $3, $4, 4800, 0) on conflict do nothing", [ids.coQc, ids.marie, start, end]);
    const current = (await db.admin<{ s: string }>("select ($1::date + 14)::text as s", [start]))[0].s;
    expect(await db.rpc(tony, "lock_pay_period", [ids.coQc, current, "[]"])).toMatchObject({ ok: false, reason: "not_over" });
    const [approved] = JSON.parse(rows);
    for (const bad of [[approved, approved], [{...approved, regular_minutes: 4900}], [{...approved, accrual_base_minutes: 50000}]]) {
      expect(await db.rpc(tony, "lock_pay_period", [ids.coQc, start, JSON.stringify(bad)])).toMatchObject({ok:false,reason:"invalid"});
    }
    // an approved person left out of the rows blocks the lock
    await db.admin("insert into public.timesheet_approvals (account_id, company_id, person_id, period_start, period_end, regular_minutes, overtime_minutes) select account_id, $1, $2, $3, $4, 60, 0 from public.persons where id = $2", [ids.coQc, ids.julie, start, end]);
    expect(await db.rpc(tony, "lock_pay_period", [ids.coQc, start, rows])).toMatchObject({ ok: false, reason: "invalid" });
    await db.admin("delete from public.timesheet_approvals where person_id = $1 and period_start = $2", [ids.julie, start]);
    const lock = await db.rpc<{ ok: boolean; lock_id: string }>(tony, "lock_pay_period", [ids.coQc, start, rows]);
    expect(lock.ok).toBe(true);
    expect(await db.rpc(tony, "lock_pay_period", [ids.coQc, start, rows])).toMatchObject({ ok: false, reason: "already_locked" });
    const accrual = await db.admin<{ hours: string }>("select hours::text from public.leave_ledger where lock_id = $1", [lock.lock_id]);
    expect(accrual).toEqual([{ hours: "3.20" }]); // 80 h × 4 %

    const inPeriod = `${start} 10:00:00-05`;
    await expect(db.admin("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at) select account_id, $1, $2, $3, 'in', 'manual', $4 from public.persons where id = $1", [ids.marie, ids.empMarie, ids.gat, inPeriod])).rejects.toThrow(/period_locked/);
    await expect(db.as(tony, "delete from public.timesheet_approvals where person_id = $1 and period_start = $2", [ids.marie, start])).rejects.toThrow(/period_locked/);
    expect(await db.as(marie, "select 1 from public.pay_period_locks")).toHaveLength(0);

    expect(await db.rpc(tony, "unlock_pay_period", [lock.lock_id, ""])).toMatchObject({ ok: false, reason: "reason_required" });
    expect(await db.rpc(tony, "unlock_pay_period", [lock.lock_id, "Correction de Marie"])).toMatchObject({ ok: true });
    expect(await db.admin("select 1 from public.leave_ledger where lock_id = $1", [lock.lock_id])).toHaveLength(0);
    await db.admin("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at) select account_id, $1, $2, $3, 'in', 'manual', $4 from public.persons where id = $1", [ids.marie, ids.empMarie, ids.gat, inPeriod]);
    await db.admin("delete from public.punches where person_id = $1 and occurred_at = $2", [ids.marie, inPeriod]);
  });
});

describe("Dec 8: clinic performance from the patient schedule", () => {
  it("imports appointments per day and practitioner; labour cost, fill rate and no-shows per clinic; reports permission only", async () => {
    const day = "2026-11-02";
    await db.admin("update public.employments set hourly_rate_cents = 2500 where id = $1", [ids.empMarie]);
    await db.admin("insert into public.schedule_weeks (account_id, location_id, week_start, status, published_at) select account_id, id, $2, 'published', now() from public.locations where id = $1 on conflict (location_id, week_start) do update set status = 'published'", [ids.gat, day]);
    await db.admin("insert into public.shifts (account_id, location_id, week_start, employment_id, starts_at, ends_at, unpaid_break_minutes) select account_id, id, $2, $3, $4, $5, 30 from public.locations where id = $1",
      [ids.gat, day, ids.empMarie, `${day} 08:00-05`, `${day} 16:30-05`]);
    for (const [kind, time] of [["in", "08:00"], ["break_start", "12:00"], ["break_end", "12:30"], ["out", "16:30"]]) {
      await db.admin("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at) select account_id, $1, $2, $3, $4, 'manual', $5 from public.persons where id = $1",
        [ids.marie, ids.empMarie, ids.gat, kind, `${day} ${time}-05`]);
    }
    const rows = [
      { date: day, provider: "Marie Tremblay", person_id: ids.marie, appointments: 10, booked_minutes: 300, no_shows: 1, cancellations: 0, revenue_cents: 85000 },
      { date: day, provider: "Dr Visiteur", appointments: 4, booked_minutes: 120, no_shows: 0, cancellations: 1, revenue_cents: 30000 },
    ];
    expect(await db.rpc(marie, "import_clinic_activity", [ids.gat, JSON.stringify(rows)])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await db.rpc(julie, "import_clinic_activity", [ids.gat, JSON.stringify(rows)])).toMatchObject({ ok: true, rows: 2, days: 1 });
    // Importing the same days again replaces them; the name is remembered
    rows[0] = { ...rows[0], person_id: undefined as unknown as string, booked_minutes: 360 };
    expect(await db.rpc(julie, "import_clinic_activity", [ids.gat, JSON.stringify(rows)])).toMatchObject({ ok: true });
    expect(await db.admin("select person_id, booked_minutes from public.clinic_activity where provider_name = 'Marie Tremblay'")).toEqual([{ person_id: ids.marie, booked_minutes: 360 }]);

    const perf = await db.rpc<{ ok: boolean; days: Record<string, number | string>[]; providers: Record<string, unknown>[] }>(julie, "clinic_performance", [[ids.gat, ids.ott], day, day]);
    expect(perf.ok).toBe(true);
    const d = perf.days.find((x) => x.date === day && x.location_id === ids.gat)!;
    // 8 h worked × 25 $ = 200 $; Marie scheduled 8 h; 360 min of her own appointments + 120 for the visitor
    expect(d).toMatchObject({ revenue_cents: 115000, appointments: 14, booked_minutes: 480, no_shows: 1, cancellations: 1, provider_scheduled_minutes: 480, worked_minutes: 480, labour_cost_cents: 20000 });
    expect(perf.providers.find((p) => p.person_id === ids.marie)).toMatchObject({ name: "Marie Tremblay", booked_minutes: 360, scheduled_minutes: 480, revenue_cents: 85000 });
    expect(perf.providers.find((p) => p.name === "Dr Visiteur")).toMatchObject({ person_id: null });
    // Julie doesn't manage Ottawa: nothing from there; staff see nothing
    expect(perf.days.every((x) => x.location_id === ids.gat)).toBe(true);
    expect(await db.rpc(marie, "clinic_performance", [[ids.gat], day, day])).toMatchObject({ ok: true, days: [], providers: [] });
    expect(await db.as(marie, "select 1 from public.clinic_activity")).toHaveLength(0);
    // A custom role with "reports" sees it
    const [role] = await db.as<{ id: string }>(tony, "insert into public.custom_roles (company_id, name, permissions) values ($1, 'Rendement', '{reports}') returning id", [ids.coQc]);
    await db.as(tony, "insert into public.custom_role_assignments (custom_role_id, person_id, location_id) values ($1, $2, $3)", [role.id, ids.marie, ids.gat]);
    expect((await db.rpc<{ days: unknown[] }>(marie, "clinic_performance", [[ids.gat], day, day])).days).toHaveLength(1);
    await db.as(tony, "delete from public.custom_roles where id = $1", [role.id]);

    // Monday: last week's summary to the owner and the clinic's managers; 90 % booked earns a badge
    expect(await db.admin("select app.weekly_performance('2026-11-10') n")).toEqual([{ n: 0 }]); // not a Monday
    expect(await db.admin("select app.weekly_performance('2026-11-09') n")).toEqual([{ n: 1 }]);
    const summary = await db.admin<{ body: string }>("select body from app.notifications where person_id = $1 and title = 'Semaine du 02/11 : Gatineau'", [ids.julie]);
    expect(summary).toHaveLength(1);
    expect(summary[0].body).toContain("horaires remplis 100 %");
    expect(summary[0].body).toContain("main-d'œuvre 17 %");
    expect(await db.admin("select 1 from public.person_badges where person_id = $1 and badge_code = 'book_full_week'", [ids.marie])).toHaveLength(0); // 75 %
    await db.admin("update public.clinic_activity set booked_minutes = 450 where person_id = $1", [ids.marie]);
    await db.admin("select app.weekly_performance('2026-11-09')");
    expect(await db.admin("select 1 from public.person_badges where person_id = $1 and badge_code = 'book_full_week'", [ids.marie])).toHaveLength(1);
    expect(await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Semaine du 02/11 : Gatineau'", [ids.julie])).toHaveLength(1); // once
  });
});

describe("Dec 8: shift checklists and the managers' log book", () => {
  it("checklists: staff of the clinic fill them, each answer signed; a log takes several entries; out of range alerts managers", async () => {
    const items = [
      { id: "lights", label: "Lumières et ordinateurs ouverts", type: "check", required: true },
      { id: "temp", label: "Température du frigo", type: "number", unit: "°C", min: 2, max: 8, required: true },
      { id: "note", label: "Note", type: "text", required: false },
    ];
    await expect(db.as(marie, "insert into public.task_lists (location_id, name, kind, items) values ($1, 'X', 'opening', $2)", [ids.gat, JSON.stringify(items)])).rejects.toThrow();
    await expect(db.as(julie, "insert into public.task_lists (location_id, name, kind, items) values ($1, 'Bad', 'opening', $2)", [ids.gat, JSON.stringify([{ id: "a", label: "x", type: "photo" }])])).rejects.toThrow();
    const [open] = await db.as<{ id: string }>(julie, "insert into public.task_lists (location_id, name, kind, due_time, items) values ($1, 'Ouverture', 'opening', '08:30', $2) returning id", [ids.gat, JSON.stringify(items)]);
    const [auto] = await db.as<{ id: string }>(julie, "insert into public.task_lists (location_id, name, kind, repeatable, items) values ($1, 'Registre autoclave', 'sterilization', true, $2) returning id",
      [ids.gat, JSON.stringify([{ id: "cycle", label: "Cycle n°", type: "number", required: true }, { id: "t", label: "Température", type: "number", min: 121, required: true }, { id: "bi", label: "Indicateur conforme", type: "yesno", required: true }])]);

    const mine = await db.rpc<{ id: string }[]>(marie, "my_task_lists", [ids.gat]);
    expect(mine.map((x) => x.id)).toEqual(expect.arrayContaining([open.id, auto.id]));
    expect(await db.rpc(luc, "my_task_lists", [ids.gat])).toEqual([]); // works in Ottawa
    expect(await db.rpc(luc, "save_task_run", [open.id, null, JSON.stringify({ lights: "true" }), false])).toMatchObject({ ok: false, reason: "not_allowed" });

    let r = await db.rpc<{ ok: boolean; run: { id: string; answers: Record<string, { v: string; by: string }> } }>(marie, "save_task_run", [open.id, null, JSON.stringify({ lights: "true" }), false]);
    expect(r.ok).toBe(true);
    expect(r.run.answers.lights).toMatchObject({ v: "true", by: ids.marie });
    expect(await db.rpc(marie, "save_task_run", [open.id, null, JSON.stringify({}), true])).toMatchObject({ ok: false, reason: "missing", items: ["Température du frigo"] });
    expect(await db.rpc(marie, "save_task_run", [open.id, null, JSON.stringify({ temp: "abc" }), true])).toMatchObject({ ok: false, reason: "invalid" });
    r = await db.rpc(marie, "save_task_run", [open.id, null, JSON.stringify({ temp: "4,5" }), true]);
    expect(r).toMatchObject({ ok: true, run: { flagged: false } });
    expect(r.run.answers.temp.v).toBe("4.5");
    // One entry a day for a normal checklist
    expect(await db.admin("select count(*)::int n from public.task_runs where list_id = $1", [open.id])).toEqual([{ n: 1 }]);
    expect(await db.rpc(marie, "save_task_run", [open.id, r.run.id, JSON.stringify({ temp: "5" }), false])).toMatchObject({ ok: false, reason: "completed" });

    // Sterilization log: one entry per cycle; a failed cycle alerts the managers
    expect(await db.rpc(marie, "save_task_run", [auto.id, null, JSON.stringify({ cycle: "1", t: "134", bi: "yes" }), true])).toMatchObject({ ok: true, problems: [] });
    const bad = await db.rpc<{ ok: boolean; problems: string[] }>(marie, "save_task_run", [auto.id, null, JSON.stringify({ cycle: "2", t: "118", bi: "no" }), true]);
    expect(bad.problems).toEqual(["Température : 118", "Indicateur conforme : no"]);
    expect(await db.admin("select count(*)::int n from public.task_runs where list_id = $1", [auto.id])).toEqual([{ n: 2 }]);
    expect((await db.admin<{ body: string }>("select body from app.notifications where person_id = $1 and title = 'Alerte : Registre autoclave'", [ids.julie]))[0].body).toContain("Marie Tremblay");

    const overview = await db.rpc<{ id: string; runs: unknown[] }[]>(julie, "task_overview", [(await db.admin<{ d: string }>("select (now() at time zone 'America/Toronto')::date::text d"))[0].d]);
    expect(overview.find((x) => x.id === auto.id)?.runs).toHaveLength(2);
    expect(await db.rpc(luc, "task_overview", [null])).toEqual([]);
    expect(await db.as(luc, "select 1 from public.task_runs where list_id = $1", [auto.id])).toHaveLength(0);
    await expect(db.as(marie, "update public.task_runs set flagged = false where list_id = $1 returning 1", [auto.id])).resolves.toHaveLength(0);
  });

  it("not done 30 minutes after its time at an open clinic: managers told once", async () => {
    const [list] = await db.as<{ id: string }>(julie, "insert into public.task_lists (location_id, name, kind, due_time, items) values ($1, 'Fermeture', 'closing', '00:00', $2) returning id",
      [ids.gat, JSON.stringify([{ id: "door", label: "Porte verrouillée", type: "check", required: true }])]);
    const week = (await db.admin<{ w: string }>("select (date_trunc('week', now() at time zone 'America/Toronto'))::date::text as w"))[0].w;
    await db.admin("insert into public.schedule_weeks (account_id, location_id, week_start, status, published_at) select account_id, id, $2, 'published', now() from public.locations where id = $1 on conflict (location_id, week_start) do update set status = 'published'", [ids.gat, week]);
    await db.admin("insert into public.shifts (account_id, location_id, week_start, employment_id, starts_at, ends_at) select account_id, id, $2, $3, date_trunc('day', now() at time zone 'America/Toronto') at time zone 'America/Toronto' + interval '1 minute', date_trunc('day', now() at time zone 'America/Toronto') at time zone 'America/Toronto' + interval '2 minutes' from public.locations where id = $1",
      [ids.gat, week, ids.empMarie]);
    const due = (await db.admin<{ late: boolean }>("select (now() at time zone 'America/Toronto')::time >= '00:30' as late"))[0].late;
    await db.admin("select app.check_tasks()");
    await db.admin("select app.check_tasks()");
    const n = await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Liste non faite : Fermeture'", [ids.julie]);
    expect(n).toHaveLength(due ? 1 : 0);
    await db.as(julie, "delete from public.task_lists where id = $1", [list.id]);
  });

  it("log book: the clinic's managers write and resolve; the entry itself can't be rewritten; staff see nothing", async () => {
    const [e] = await db.as<{ id: string; author_id: string }>(julie, "insert into public.log_entries (location_id, date, category, body) values ($1, current_date, 'equipment', 'Autoclave 2 : joint de porte usé') returning id, author_id", [ids.gat]);
    expect(e.author_id).toBe(ids.julie);
    await expect(db.as(marie, "insert into public.log_entries (location_id, date, body) values ($1, current_date, 'x')", [ids.gat])).rejects.toThrow();
    expect(await db.as(marie, "select 1 from public.log_entries")).toHaveLength(0);
    expect(await db.as(luc, "select 1 from public.log_entries")).toHaveLength(0);
    await expect(db.as(julie, "update public.log_entries set body = 'autre' where id = $1", [e.id])).rejects.toThrow(/log_locked/);
    const [res] = await db.as<{ resolved_by: string }>(tony, "update public.log_entries set resolved_at = now(), follow_up = 'Joint commandé' where id = $1 returning resolved_by", [e.id]);
    expect(res.resolved_by).toBe((await db.admin<{ id: string }>("select id from public.persons where user_id = $1", [tony.id]))[0].id);
  });
});

describe("Dec 8: shift feedback, office requests, events", () => {
  const outPunch = async (who: string, emp: string, minutesAgo: number) =>
    (await db.admin<{ id: string }>("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at) select account_id, $1, $2, $3, 'out', 'manual', now() - make_interval(mins => $4) from public.persons where id = $1 returning id",
      [who, emp, ids.gat, minutesAgo]))[0].id;

  it("after punching out: one tap; a 1 alerts managers; anonymous hides the name; 3 low in a row alert HR", async () => {
    await db.admin("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at) select account_id, $1, $2, $3, 'in', 'manual', now() - interval '9 hours' from public.persons where id = $1", [ids.marie, ids.empMarie, ids.gat]);
    const p1 = await outPunch(ids.marie, ids.empMarie, 0);
    expect(await db.rpc(marie, "my_pending_feedback")).toMatchObject({ punch_id: p1 });
    expect(await db.rpc(luc, "submit_shift_feedback", [p1, 4, [], null, false])).toMatchObject({ ok: false });
    expect(await db.rpc(marie, "submit_shift_feedback", [p1, 6, [], null, false])).toMatchObject({ ok: false, reason: "invalid" });
    expect(await db.rpc(marie, "submit_shift_feedback", [p1, 1, ["understaffed"], "Seule à la réception", true])).toMatchObject({ ok: true });
    expect(await db.rpc(marie, "submit_shift_feedback", [p1, 3, [], null, false])).toMatchObject({ ok: false, reason: "already" });
    expect(await db.rpc(marie, "my_pending_feedback")).toBeNull();
    const alert = await db.admin<{ body: string }>("select body from app.notifications where person_id = $1 and title = 'Quart difficile' order by created_at desc limit 1", [ids.julie]);
    expect(alert[0].body).toBe("Quelqu'un a trouvé son quart difficile (Gatineau) : « Seule à la réception »");
    const report = await db.rpc<{ name: string | null; mood: number }[]>(julie, "feedback_report", ["2020-01-01", "2100-01-01"]);
    expect(report[0]).toMatchObject({ mood: 1, name: null });
    expect(await db.rpc(luc, "feedback_report", ["2020-01-01", "2100-01-01"])).toEqual([]);
    expect(await db.as(julie, "select 1 from public.shift_feedback")).toHaveLength(0); // only through the report
    for (const ago of [3, 2]) {
      const p = await outPunch(ids.marie, ids.empMarie, ago * 60);
      await db.admin("insert into public.shift_feedback (account_id, person_id, location_id, punch_id, date, mood) select account_id, $1, $2, $3, current_date, 2 from public.persons where id = $1", [ids.marie, ids.gat, p]);
    }
    await db.admin("delete from public.shift_feedback where punch_id = $1", [p1]);
    expect(await db.rpc(marie, "submit_shift_feedback", [p1, 2, [], null, false])).toMatchObject({ ok: true });
    expect(await db.admin("select 1 from app.notifications where person_id = $1 and title = 'À surveiller'", [ids.julie])).toHaveLength(1);
  });

  it("office requests: routed per category, status and comments tell the other side; HR requests stay with HR", async () => {
    const r = await db.rpc<{ ok: boolean; id: string }>(marie, "create_help_request", [ids.gat, "equipment", "Fauteuil 2 ne monte plus", "Bruit au moteur", "high"]);
    expect(r.ok).toBe(true);
    expect(await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Demande urgente : Fauteuil 2 ne monte plus'", [ids.julie])).toHaveLength(1);
    expect(await db.rpc(luc, "create_help_request", [ids.gat, "equipment", "x", null, "normal"])).toMatchObject({ ok: false });
    expect(await db.as(luc, "select 1 from public.help_requests where id = $1", [r.id])).toHaveLength(0);
    expect(await db.as(julie, "select 1 from public.help_requests where id = $1", [r.id])).toHaveLength(1);
    expect(await db.rpc(luc, "update_help_request", [r.id, "done", false])).toMatchObject({ ok: false });
    expect(await db.rpc(julie, "update_help_request", [r.id, "in_progress", true])).toMatchObject({ ok: true });
    expect(await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Votre demande : en cours'", [ids.marie])).toHaveLength(1);
    expect(await db.rpc(marie, "comment_help_request", [r.id, "Merci!"])).toMatchObject({ ok: true });
    expect(await db.admin("select body from app.notifications where person_id = $1 and title = 'Demande : Fauteuil 2 ne monte plus'", [ids.julie])).toEqual([{ body: "Marie Tremblay : Merci!" }]);
    expect(await db.as(marie, "select body from public.help_comments where request_id = $1", [r.id])).toEqual([{ body: "Merci!" }]);
    // A route: orthotic material goes to Luc (e.g. the lab contact), even for Gatineau
    await db.as(tony, "insert into public.help_routes (category, person_id) values ('orthotics', $1)", [ids.luc]);
    const o = await db.rpc<{ id: string }>(marie, "create_help_request", [ids.gat, "orthotics", "Plus de mousse EVA 3 mm", null, "normal"]);
    expect(await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Nouvelle demande : Plus de mousse EVA 3 mm'", [ids.luc])).toHaveLength(1);
    expect(await db.as(luc, "select 1 from public.help_requests where id = $1", [o.id])).toHaveLength(1);
    // HR: the person's HR contacts only (the clinic manager here), not every scheduler
    const h = await db.rpc<{ id: string }>(marie, "create_help_request", [ids.gat, "hr", "Question sur ma paie", null, "low"]);
    expect(await db.as(julie, "select 1 from public.help_requests where id = $1", [h.id])).toHaveLength(1);
    expect(await db.rpc(marie, "update_help_request", [h.id, "cancelled", false])).toMatchObject({ ok: true });
  });

  it("events: invitations by clinic and position, RSVP, reminders the day before, attendance", async () => {
    const r = await db.rpc<{ ok: boolean; id: string }>(julie, "save_event",
      [null, "Réunion d'équipe", "Bilan de l'année", "Salle 2", (await db.admin<{ t: string }>("select (now() + interval '24 hours')::text t"))[0].t,
       (await db.admin<{ t: string }>("select (now() + interval '25 hours')::text t"))[0].t, [ids.gat], [], true]);
    expect(r.ok).toBe(true);
    expect(await db.rpc(julie, "save_event", [null, "Party", null, null, "2027-01-01 18:00-05", "2027-01-01 23:00-05", [ids.gat, ids.ott], [], true])).toMatchObject({ ok: false, reason: "not_allowed" });
    expect((await db.admin<{ title: string }>("select title from app.notifications where person_id = $1 and data->>'event_id' = $2", [ids.marie, r.id]))[0].title).toBe("Invitation : Réunion d'équipe");
    expect(await db.rpc(luc, "my_events")).toEqual([]);
    expect(await db.rpc(luc, "respond_event", [r.id, "yes"])).toMatchObject({ ok: false });
    expect(await db.rpc(marie, "respond_event", [r.id, "yes"])).toMatchObject({ ok: true });
    expect((await db.rpc<{ response: string; going: number }[]>(marie, "my_events")).find((x) => x.response === "yes")).toMatchObject({ going: 1 });
    expect(await db.as(marie, "select 1 from public.events where id = $1", [r.id])).toHaveLength(1);
    expect(await db.as(luc, "select 1 from public.events where id = $1", [r.id])).toHaveLength(0);
    expect(await db.admin("select app.event_reminders() n")).toEqual([{ n: 1 }]);
    expect(await db.admin("select app.event_reminders() n")).toEqual([{ n: 0 }]);
    expect(await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Demain : Réunion d''équipe'", [ids.marie])).toHaveLength(1);
    const ov = await db.rpc<{ id: string; people: { person_id: string; response: string | null }[] }[]>(julie, "events_overview", ["2020-01-01"]);
    expect(ov.find((x) => x.id === r.id)?.people.find((p) => p.person_id === ids.marie)?.response).toBe("yes");
    expect(await db.rpc(julie, "mark_attendance", [r.id, ids.marie, true])).toMatchObject({ ok: true });
    expect(await db.rpc(marie, "mark_attendance", [r.id, ids.marie, true])).toMatchObject({ ok: false });
    expect(await db.rpc(julie, "cancel_event", [r.id])).toMatchObject({ ok: true });
    expect((await db.admin<{ title: string }>("select title from app.notifications where person_id = $1 and data->>'event_id' = $2 order by created_at desc limit 1", [ids.marie, r.id]))[0].title).toBe("Annulé : Réunion d'équipe");
  });
});

describe("Dec 8: chat attachments, push receipts, multi-day partial leave, Ontario monitoring policy", () => {
  it("a file in a chat: only members can attach or open it; the message may have no text", async () => {
    const conv = await db.rpc<{ ok: boolean; id: string }>(marie, "start_direct_chat", [ids.julie]);
    expect(conv.ok).toBe(true);
    const account = (await db.admin<{ a: string }>("select account_id::text a from public.persons where id = $1", [ids.marie]))[0].a;
    const path = `${account}/chat/${conv.id}/abc-photo.jpg`;
    expect(await db.as(marie, "select app.can_write_file($1) ok", [path])).toEqual([{ ok: true }]);
    expect(await db.as(luc, "select app.can_write_file($1) ok", [path])).toEqual([{ ok: false }]);
    expect(await db.as(julie, "select app.can_read_file($1) ok", [path])).toEqual([{ ok: true }]);
    expect(await db.as(luc, "select app.can_read_file($1) ok", [path])).toEqual([{ ok: false }]);
    const att = JSON.stringify({ path, name: "photo.jpg", mime: "image/jpeg", size: 12345 });
    expect(await db.rpc(marie, "send_chat_message", [conv.id, "", att])).toMatchObject({ ok: true });
    expect(await db.rpc(marie, "send_chat_message", [conv.id, "", null])).toMatchObject({ ok: false, reason: "empty" });
    expect(await db.rpc(marie, "send_chat_message", [conv.id, "x", JSON.stringify({ path: `${account}/chat/00000000-0000-0000-0000-000000000000/x.jpg`, name: "x" })])).toMatchObject({ ok: false, reason: "bad_attachment" });
    const page = await db.rpc<{ messages: { attachment: Record<string, unknown> | null }[] }>(julie, "chat_messages_page", [conv.id, null, 10]);
    expect(page.messages[0].attachment).toMatchObject({ name: "photo.jpg", mime: "image/jpeg", size: 12345 });
    expect((await db.admin<{ body: string }>("select body from app.notifications where person_id = $1 and data->>'conversation_id' = $2 order by created_at desc limit 1", [ids.julie, conv.id]))[0].body).toBe("📎 photo.jpg");
  });

  it("push: a phone Expo says is gone is removed; receipts are counted", async () => {
    await db.admin("insert into app.push_tokens (token, person_id, user_id, platform) values ('ExponentPushToken[gone]', $1, $2, 'ios'), ('ExponentPushToken[fine]', $1, $2, 'ios') on conflict do nothing", [ids.marie, marie.id]);
    await db.admin(`select app.apply_push_tickets(array['ExponentPushToken[fine]', 'ExponentPushToken[gone]'],
      '{"data": [{"status": "ok", "id": "t-1"}, {"status": "error", "message": "x", "details": {"error": "DeviceNotRegistered"}}]}'::jsonb)`);
    expect(await db.admin("select token from app.push_tokens where person_id = $1 order by token", [ids.marie])).toEqual([{ token: "ExponentPushToken[fine]" }]);
    expect(await db.admin("select app.apply_push_receipts('{\"data\": {\"t-1\": {\"status\": \"ok\"}}}'::jsonb) n")).toEqual([{ n: 1 }]);
    expect(await db.admin("select receipt_status from app.push_tickets where ticket_id = 't-1'")).toEqual([{ receipt_status: "ok" }]);
    expect(await db.admin("select delivered, tokens_removed from app.push_stats where day = current_date")).toEqual([{ delivered: 1, tokens_removed: 1 }]);
    expect(await db.admin("select app.check_push_receipts() n")).toEqual([{ n: 0 }]); // no pg_net here: nothing to read
  });

  it("time off over several days can start and end at given times; overlaps are checked on the real hours", async () => {
    const [lt] = await db.admin<{ id: string }>("select id from public.leave_types where account_id = (select account_id from public.persons where id = $1) and category = 'personal'", [ids.luc]);
    const r = await db.rpc<{ ok: boolean; id: string }>(luc, "request_leave", [lt.id, "2027-05-03", "2027-05-05", "13:00", "12:00", null]);
    expect(r.ok).toBe(true);
    // Wednesday afternoon is free; Wednesday morning overlaps
    expect(await db.rpc(luc, "request_leave", [lt.id, "2027-05-05", "2027-05-05", "12:00", "17:00", null])).toMatchObject({ ok: true });
    expect(await db.rpc(luc, "request_leave", [lt.id, "2027-05-05", "2027-05-05", "09:00", "11:00", null])).toMatchObject({ ok: false, reason: "overlaps" });
    expect(await db.rpc(luc, "request_leave", [lt.id, "2027-05-07", "2027-05-07", "13:00", "12:00", null])).toMatchObject({ ok: false, reason: "invalid_times" });
    const range = await db.admin<{ a: string; b: string }>("select to_char(lower(app.leave_range(t, 'America/Toronto')) at time zone 'UTC', 'YYYY-MM-DD HH24:MI') a, to_char(upper(app.leave_range(t, 'America/Toronto')) at time zone 'UTC', 'YYYY-MM-DD HH24:MI') b from public.time_off_requests t where id = $1", [r.id]);
    expect(range[0]).toEqual({ a: "2027-05-03 17:00", b: "2027-05-05 16:00" });
  });

  it("Ontario: 25 or more employees there on January 1 and no monitoring policy: owners told once, until March 1", async () => {
    const people = Array.from({ length: 25 }, (_, i) => `('Emp${i}', 'Ontario', 'emp${i}.on@example.com')`).join(", ");
    const rows = await db.as<{ id: string }>(tony, `insert into public.persons (first_name, last_name, email) values ${people} returning id`);
    for (const x of rows) {
      const [e] = await db.as<{ id: string }>(tony, "insert into public.employments (person_id, company_id, start_date) values ($1, $2, '2026-06-01') returning id", [x.id, ids.coOn]);
      await db.as(tony, "insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [e.id, ids.ott]);
    }
    expect(await db.admin("select app.monitoring_policy_check('2027-03-05') n")).toEqual([{ n: 0 }]);
    expect(await db.admin("select app.monitoring_policy_check('2027-01-02') n")).toEqual([{ n: 1 }]);
    expect(await db.admin("select app.monitoring_policy_check('2027-01-03') n")).toEqual([{ n: 0 }]);
    const owner = (await db.admin<{ id: string }>("select id from public.persons where user_id = $1", [tony.id]))[0].id;
    expect(await db.admin("select 1 from app.notifications where person_id = $1 and title = 'Politique de surveillance électronique requise'", [owner])).toHaveLength(1);
    await db.admin("delete from public.persons where email like 'emp%.on@example.com'");
  });
});

describe("Employer boundaries and payroll integrity", () => {
  it("limits a dual employee's balances to the manager's own employer", async () => {
    const [p] = await db.as<{id:string}>(tony, "insert into public.persons(first_name,last_name,email) values ('Dual','Employee','dual@example.com') returning id");
    for (const [company, clinic] of [[ids.coQc,ids.gat],[ids.coOn,ids.ott]]) {
      const [e] = await db.as<{id:string}>(tony,"insert into public.employments(person_id,company_id) values ($1,$2) returning id",[p.id,company]);
      await db.as(tony,"insert into public.employment_locations(employment_id,location_id) values ($1,$2)",[e.id,clinic]);
    }
    const adjust = (u:TestUser, company:string) => db.rpc<{ok:boolean;balances?:{company_id:string}[]}>(u,"adjust_balance",[p.id,company,"vacation",8,"opening",null]);
    expect((await adjust(tony,ids.coOn)).ok).toBe(true);
    expect.soft((await adjust(julie,ids.coOn)).ok).toBe(false);
    const local = await adjust(julie,ids.coQc);
    expect(local.ok).toBe(true);
    expect.soft(local.balances?.map(b=>b.company_id)).toEqual([ids.coQc]);
    expect.soft(await db.as(julie,"select * from public.leave_ledger where person_id=$1 and company_id=$2",[p.id,ids.coOn])).toHaveLength(0);
    const detail = await db.rpc<{balances:{company_id:string}[]}>(julie,"person_balances",[p.id]);
    expect(detail.balances.map(b=>b.company_id)).toEqual([ids.coQc]);
  });
  const lastPeriod = async () =>
    (await db.admin<{ s: string }>("select (date '2026-01-04' + 14 * floor(((now() at time zone 'America/Toronto')::date - date '2026-01-04') / 14.0)::int - 14)::text as s"))[0].s;

  it("rejects empty payroll locks", async () => {
    expect(await db.rpc(tony,"lock_pay_period",[ids.coQc,await lastPeriod(),"[]"])).toMatchObject({ok:false,reason:"invalid"});
  });
});

describe("Clinic privacy and draft assignment", () => {
  it("keeps contact details out of colleague queries and other clinics", async () => {
    expect(await db.as(marie,"select email,phone,user_id from public.persons where id=$1",[ids.luc])).toEqual([]);
    expect(await db.as(julie,"select email,phone from public.persons where id=$1",[ids.luc])).toEqual([]);
    expect(await db.as(marie,"select email from public.persons where id=$1",[ids.marie])).toHaveLength(1);
    expect(await db.as(julie,"select email from public.persons where id=$1",[ids.marie])).toHaveLength(1);
    expect(await db.rpc(stranger,"staff_directory")).toEqual([]);
    expect(await db.rpc(marie,"person_profile",[ids.luc])).toMatchObject({ok:false});
  });
  it("checks permissions, rolls back stale batches and only fills a draft once", async () => {
    const [role] = await db.admin<{id:string}>("select job_role_id id from public.employments where id=$1",[ids.empMarie]);
    const [jr] = await db.admin<{id:string}>("insert into public.job_roles(account_id,name_fr,name_en) select account_id,'Draft test','Draft test' from public.persons where id=$1 returning id",[ids.marie]);
    await db.admin("update public.employments set job_role_id=$1 where id=$2",[jr.id,ids.empMarie]);
    const monday="2034-01-02";
    await db.as(tony,"insert into public.schedule_weeks(location_id,week_start) values($1,$2)",[ids.gat,monday]);
    const [s]=await db.as<{id:string;version:string}>(tony,"insert into public.shifts(location_id,week_start,job_role_id,starts_at,ends_at) values($1,$2,$3,'2034-01-02 13:00Z','2034-01-02 17:00Z') returning id,updated_at::text version",[ids.gat,monday,jr.id]);
    const item={...s,employment:ids.empMarie};
    const apply=(user:TestUser,items:unknown[])=>db.rpc(user,"assign_draft",[ids.gat,monday,JSON.stringify(items)]);
    expect(await apply(marie,[item])).toMatchObject({ok:false,reason:"not_allowed"});
    await db.admin("update public.credentials set blocks_scheduling=false where person_id=$1",[ids.marie]);
    await db.admin("insert into public.availability_exceptions(account_id,person_id,date,status,kind) select account_id,id,$2,'approved','unavailable' from public.persons where id=$1",[ids.marie,monday]);
    expect(await apply(julie,[item])).toMatchObject({ok:false});
    await db.admin("delete from public.availability_exceptions where person_id=$1 and date=$2",[ids.marie,monday]);
    await db.admin("insert into public.availability_exceptions(account_id,person_id,date,status,kind) select account_id,id,$2,'approved','available' from public.persons where id=$1",[ids.marie,monday]);
    expect(await apply(julie,[item,item])).toMatchObject({ok:false});
    expect(await db.admin("select employment_id from public.shifts where id=$1",[s.id])).toEqual([{employment_id:null}]);
    expect(await apply(julie,[item])).toMatchObject({ok:true,count:1});
    expect(await apply(julie,[item])).toMatchObject({ok:false});
    await db.admin("update public.employments set job_role_id=$1 where id=$2",[role.id,ids.empMarie]);
  });
});

it("limits raw punch data, rates and employer identifiers",async()=>{
  await expect(db.as(julie,"select latitude,longitude,wifi_bssid from public.punches")).rejects.toThrow(/permission denied/);
  await expect(db.as(marie,"select payroll_number,hourly_rate_cents from public.employments")).rejects.toThrow(/permission denied/);
  expect(await db.rpc(marie,"staff_identifiers")).toEqual({});
  expect(await db.admin("select id from public.punches where latitude is not null or longitude is not null or wifi_bssid is not null")).toHaveLength(0);
});

it("restricts unpartitioned HR, profile and notification access across current and past employers", async()=>{
  const [p]=await db.as<{id:string}>(tony,"insert into public.persons(first_name,last_name,email) values ('Test','Privacy','privacy3@example.com') returning id");
  for(const [company,site] of [[ids.coQc,ids.gat],[ids.coOn,ids.ott]]){
    const [e]=await db.as<{id:string}>(tony,"insert into public.employments(person_id,company_id,start_date) values ($1,$2,current_date-10) returning id",[p.id,company]);
    await db.as(tony,"insert into public.employment_locations(employment_id,location_id) values ($1,$2)",[e.id,site]);
    if(company===ids.coQc){
      expect(await db.rpc(julie,"person_profile",[p.id])).toMatchObject({ok:true});
      await db.admin("insert into public.person_profiles(person_id,account_id,city) select id,account_id,'Test' from public.persons where id=$1",[p.id]);
    }
  }
  expect(await db.rpc(julie,"person_profile",[p.id])).toMatchObject({ok:false});
  expect(await db.as(julie,"select city from public.person_profiles where person_id=$1",[p.id])).toEqual([]);
  expect(await db.rpc(tony,"person_profile",[p.id])).toMatchObject({ok:true});
  expect(await db.rpc(tony,"add_person_record",[p.id,"note","Restricted","Private"])).toMatchObject({ok:true});
  expect(await db.rpc(julie,"add_person_record",[p.id,"note","Blocked","Private"])).toMatchObject({ok:false});
  expect(await db.as(julie,"select title from public.person_records where person_id=$1",[p.id])).toEqual([]);
  expect(await db.as(julie,"select app.can_read_file(app.my_account_id()::text||'/people/'||$1::text||'/test.pdf') ok",[p.id])).toEqual([{ok:false}]);
  expect(await db.admin("select user_id from public.persons where id=any(app.hr_contacts($1))",[p.id])).toEqual([{user_id:tony.id}]);
  await db.admin("update public.employments set end_date=current_date-1 where person_id=$1 and company_id=$2",[p.id,ids.coOn]);
  expect(await db.rpc(julie,"person_profile",[p.id])).toMatchObject({ok:false});
  expect(await db.admin("select operation from app.hr_change_log where subject_id=$1 and source_table='person_profiles'",[p.id])).toEqual([{operation:"INSERT"}]);
  await expect(db.as(julie,"select * from app.hr_change_log")).rejects.toThrow(/permission denied/);
});
