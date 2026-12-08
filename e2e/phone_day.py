"""Fresh local stack only. A working day through the real phone and iPad screens, then the manager page.

Phone (web build of the phone app on :8081, see README): sign in, punch by location (arrival, break, back,
departure), refused when too far, punches kept offline and sent when the connection returns, a missed punch
request. iPad: pairing, PIN punches. Manager page: punches, missed punch approved, timesheet hours,
approval, payroll file (CSV) and Excel.
"""
import datetime as dt
import os
import re
import zoneinfo

import openpyxl
from playwright.sync_api import sync_playwright

from helpers import APP, OUT, login, rpc, session, sql

PHONE = os.environ.get("PHONE", "http://localhost:8081")
TZ = zoneinfo.ZoneInfo("America/Toronto")
NEAR = {"latitude": 45.4765, "longitude": -75.7013}
FAR = {"latitude": 45.43, "longitude": -75.69}
results = []


def check(label, ok, detail=""):
    results.append((label, bool(ok)))
    print(f"  {'✓' if ok else '✗'} {label}" + (f": {str(detail)[:200]}" if detail != "" else ""))


# ---------------------------------------------------------------- data: one clinic, three employees
owner = session("owner@example.com")["access_token"]
account = rpc(owner, "create_account", {"p_account_name": "Journée test", "p_first_name": "Tony", "p_last_name": "Owner"})[1]["account_id"]


def insert(table, fields, values):
    marks = ",".join(f"${i + 2}" for i in range(len(values)))
    return sql(f"insert into public.{table} (account_id,{fields}) values ($1,{marks}) returning id", [account, *values])[0]["id"]


company = insert("companies", "legal_name", ["Clinique Test inc."])
clinic = insert("locations", "company_id,name,province,latitude,longitude", [company, "Gatineau", "QC", NEAR["latitude"], NEAR["longitude"]])
role = insert("job_roles", "name_fr,name_en", ["Accueil", "Reception"])
today = dt.datetime.now(TZ).date()
people = {}
for first, email in [("Alex", "alex@example.com"), ("Bea", "bea@example.com"), ("Cam", "cam@example.com")]:
    pid = insert("persons", "first_name,last_name,email", [first, "Test", email])
    emp = insert("employments", "company_id,person_id,job_role_id,start_date", [company, pid, role, (today - dt.timedelta(days=30)).isoformat()])
    sql("insert into public.employment_locations (employment_id, location_id) values ($1, $2)", [emp, clinic])
    people[first] = {"id": pid, "emp": emp, "email": email}
bea = session("bea@example.com")["access_token"]
assert rpc(bea, "set_my_pin", {"p_pin": "4827"})[1]["ok"]

# Alex's shift today, published, so the phone shows it
now = dt.datetime.now(TZ)
monday = (today - dt.timedelta(days=today.weekday())).isoformat()
sql("insert into public.schedule_weeks (account_id, location_id, week_start, status, published_at) values ($1, $2, $3, 'published', now())", [account, clinic, monday])
sql("insert into public.shifts (account_id, location_id, week_start, employment_id, job_role_id, starts_at, ends_at) values ($1, $2, $3, $4, $5, now() - interval '1 hour', now() + interval '6 hours')",
    [account, clinic, monday, people["Alex"]["emp"], role])


def punches(first):
    return sql("select kind::text, method::text, flags, occurred_at, distance_m, latitude from public.punches where person_id = $1 order by occurred_at, recorded_at", [people[first]["id"]])


def phone_login(page, email):
    page.goto(PHONE)
    page.get_by_label("Courriel").first.fill(email)
    page.get_by_text("M'envoyer un code", exact=True).click()
    page.get_by_label("Code").fill("123456")
    page.get_by_text("Se connecter", exact=True).click()


errors = []


def watch(page, name):
    page.on("pageerror", lambda e: errors.append(f"[{name}] {e}"))


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("CHROME", "/usr/bin/google-chrome"),
                                 args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
    try:
        # ------------------------------------------------------------ Alex's phone
        print("Phone: Alex")
        alex_ctx = browser.new_context(locale="fr-CA", geolocation=NEAR, permissions=["geolocation"], viewport={"width": 390, "height": 844})
        page = alex_ctx.new_page()
        page.set_default_timeout(15000)
        watch(page, "alex")
        phone_login(page, "alex@example.com")
        page.get_by_text("Utiliser ma position", exact=True).wait_for()
        page.get_by_text("quart en cours", exact=False).first.wait_for()
        check("signed in, clock screen shows the current shift", True)

        # Yesterday without a connection: four punches kept on the phone with their times
        yesterday = today - dt.timedelta(days=1)
        at = lambda h, m: dt.datetime.combine(yesterday, dt.time(h, m), TZ)  # noqa: E731
        page.clock.install(time=at(8, 0))
        alex_ctx.set_offline(True)
        page.wait_for_timeout(500)
        for label, (h, m), segment in [("arrival", (8, 0), None), ("break", (12, 0), "Pause"), ("back", (12, 30), None), ("departure", (16, 30), None)]:
            page.clock.set_system_time(at(h, m))
            if segment:
                page.get_by_role("tab", name=segment, exact=True).click()
            page.get_by_text("Utiliser ma position", exact=True).click()
            page.get_by_text("Pas de connexion : pointage gardé", exact=False).last.wait_for()
            page.wait_for_timeout(300)
        waiting = page.get_by_text("en attente d'envoi", exact=False).count()
        check("offline: 4 punches kept on the phone", waiting == 4, waiting)
        check("offline: nothing reached the server yet", punches("Alex") == [])

        page.clock.set_system_time(dt.datetime.now(TZ))
        alex_ctx.set_offline(False)
        page.get_by_text("4 pointages gardés envoyés.", exact=False).wait_for()
        got = punches("Alex")
        check("back online: the 4 punches sent, with yesterday's times", [p["kind"] for p in got] == ["in", "break_start", "break_end", "out"]
              and all("offline" in p["flags"] for p in got), [(p["kind"], p["occurred_at"][11:16]) for p in got])
        check("GPS coordinates not stored, distance kept", all(p["latitude"] is None and p["distance_m"] is not None for p in got))
        check("phone list shows them sent", page.get_by_text("en attente d'envoi", exact=False).count() == 0)

        # Today, live: too far is refused (own browser: the web location module keeps its first position)
        far_ctx = browser.new_context(locale="fr-CA", geolocation=FAR, permissions=["geolocation"], viewport={"width": 390, "height": 844})
        far = far_ctx.new_page()
        far.set_default_timeout(15000)
        watch(far, "alex-far")
        phone_login(far, "alex@example.com")
        far.get_by_text("Utiliser ma position", exact=True).click()
        far.get_by_text("de la clinique. Pointez sur place", exact=False).wait_for()
        check("too far from the clinic: refused with the distance", len(punches("Alex")) == 4, far.get_by_text("Vous êtes à", exact=False).first.inner_text())
        far_ctx.close()
        # then arrival, break, back, departure at the clinic
        # each step waits until the screen offers the next action (it reloads after a punch)
        for ready, segment, message in [("Pointer l'arrivée", None, "Arrivée pointée à"), ("Pointer le départ", "Pause", "Pause commencée à"),
                                        ("Finir la pause", None, "Retour de pause à"), ("Pointer le départ", None, "Départ pointé à")]:
            page.get_by_text(ready, exact=False).first.wait_for()
            if segment:
                page.get_by_role("tab", name=segment, exact=True).click()
            page.get_by_text("Utiliser ma position", exact=True).click()
            page.get_by_text(message, exact=False).wait_for()
        live = punches("Alex")[4:]
        check("live punches: arrival, break, back, departure by location", [p["kind"] for p in live] == ["in", "break_start", "break_end", "out"]
              and all(p["method"] == "phone_geofence" and "offline" not in p["flags"] for p in live), [(p["kind"], p["method"]) for p in live])
        alex_ctx.close()

        # Clinic QR code: the camera is Chrome's test camera; the code reader returns the clinic's current code
        # (decoding the picture itself is the phone's camera module, not this app)
        qr_ctx = browser.new_context(locale="fr-CA", permissions=["camera"], viewport={"width": 390, "height": 844})
        qr_ctx.add_init_script("""
          window.__qr = null;
          globalThis.BarcodeDetector = class {
            static async getSupportedFormats() { return ["qr_code"]; }
            async detect() { return window.__qr ? [{ rawValue: window.__qr, format: "qr_code", boundingBox: { x: 0, y: 0, width: 10, height: 10 }, cornerPoints: [] }] : []; }
          };""")
        page = qr_ctx.new_page()
        page.set_default_timeout(15000)
        watch(page, "alex-qr")
        phone_login(page, "alex@example.com")
        for ready, message in [("Pointer l'arrivée", "Arrivée pointée à"), ("Pointer le départ", "Départ pointé à")]:
            page.get_by_text(ready, exact=False).first.wait_for()
            page.evaluate("p => { window.__qr = p; }", rpc(owner, "kiosk_current_code", {"p_location_id": clinic})[1]["payload"])
            page.get_by_text("Scanner le code de la clinique", exact=True).click()
            page.get_by_text(message, exact=False).wait_for()
            page.evaluate("() => { window.__qr = null; }")
        qr = punches("Alex")[8:]
        check("clinic QR code: arrival and departure", [(p["kind"], p["method"]) for p in qr] == [("in", "rotating_qr"), ("out", "rotating_qr")], qr)
        page.evaluate("() => { window.__qr = 'cw1:00000000-0000-0000-0000-000000000000:ABCDEF'; }")
        page.get_by_text("Scanner le code de la clinique", exact=True).click()
        page.get_by_text("Vous ne travaillez pas à cette clinique.", exact=True).wait_for()
        check("another clinic's code: refused on the phone", len(punches("Alex")) == 10)
        qr_ctx.close()

        # ------------------------------------------------------------ Cam forgot to punch in
        print("Phone: Cam (missed punch)")
        cam_ctx = browser.new_context(locale="fr-CA", viewport={"width": 390, "height": 844})
        page = cam_ctx.new_page()
        page.set_default_timeout(15000)
        watch(page, "cam")
        phone_login(page, "cam@example.com")
        page.get_by_text("Utiliser ma position", exact=True).wait_for()
        page.get_by_text("Demandes", exact=True).last.click()
        page.get_by_text("Pointage oublié", exact=True).click()
        page.get_by_label("Que s'est-il passé? (obligatoire)").fill("Téléphone oublié à la maison")
        page.get_by_text("Envoyer la demande", exact=True).click()
        page.wait_for_timeout(1500)
        cor = sql("select kind::text, status::text from public.punch_corrections where person_id = $1", [people["Cam"]["id"]])
        check("missed punch request sent from the phone", cor == [{"kind": "in", "status": "pending"}], cor)
        cam_ctx.close()

        # ------------------------------------------------------------ clinic iPad
        print("iPad: pairing and PIN punches")
        ipad_ctx = browser.new_context(locale="fr-CA", viewport={"width": 1024, "height": 768})
        page = ipad_ctx.new_page()
        page.set_default_timeout(15000)
        watch(page, "ipad")
        phone_login(page, "owner@example.com")
        page.get_by_text("Réglages", exact=True).last.click()
        page.get_by_text("Configurer cet appareil comme iPad de clinique", exact=True).click()
        page.get_by_text("Jumeler cet iPad", exact=True).wait_for()
        page.wait_for_timeout(1000)
        code = sql("select code from app.kiosk_pairings order by expires_at desc limit 1")[0]["code"]
        paired = rpc(owner, "kiosk_approve_pairing", {"p_code": code, "p_location_id": clinic, "p_name": "iPad accueil"})[1]
        check("iPad paired by the manager", paired.get("ok"), paired)
        page.get_by_text("Ou entrez votre NIP", exact=True).wait_for(timeout=20000)

        def pin(digits):
            for d in digits:
                page.get_by_role("button", name=d, exact=True).click()
            page.get_by_role("button", name="OK", exact=True).click()

        pin("4827")
        page.get_by_text("Bonjour Bea. Arrivée pointée à", exact=False).wait_for()
        pin("4827")
        page.get_by_text("Bea, que voulez-vous faire?", exact=True).wait_for()
        page.get_by_text("Pointer le départ", exact=True).click()
        page.get_by_text("Au revoir Bea. Départ pointé à", exact=False).wait_for()
        pin("9999")
        page.wait_for_timeout(800)
        got = punches("Bea")
        check("iPad: Bea in and out with her PIN; wrong PIN refused", [(p["kind"], p["method"]) for p in got] == [("in", "kiosk_pin"), ("out", "kiosk_pin")], got)
        ipad_ctx.close()

        # ------------------------------------------------------------ manager page
        print("Manager page")
        page = browser.new_page(locale="fr-CA")
        page.set_default_timeout(15000)
        page.route("https://fonts.googleapis.com/**", lambda r: r.fulfill(status=200, body="", content_type="text/css"))
        watch(page, "manager")
        page.on("dialog", lambda d: d.accept())
        login(page, "owner@example.com")
        page.wait_for_selector("nav a")

        page.goto(APP + "/#punches")
        page.get_by_text("Bea Test", exact=False).first.wait_for()
        body = page.inner_text("body")
        check("punches page: today's punches from the phone and the iPad", "Alex Test" in body and "Bea Test" in body)

        page.goto(APP + "/#requests")
        page.get_by_text("Cam Test", exact=False).first.wait_for()
        row = page.locator("li, tr, .card, .item").filter(has_text="Cam Test").filter(has=page.get_by_role("button", name="Approuver")).last
        row.get_by_role("button", name="Approuver").click()
        page.wait_for_timeout(1200)
        cam = punches("Cam")
        check("missed punch approved: added to Cam's punches", [p["kind"] for p in cam] == ["in"] and cam[0]["method"] == "manual", cam)

        page.goto(APP + "/#timesheets")
        options = page.eval_on_selector_all("#ts-period option", "els => els.map(e => e.value)")
        period = max(o for o in options if o <= yesterday.isoformat())
        page.select_option("#ts-period", period)
        page.get_by_text("Alex Test", exact=True).first.wait_for()
        page.wait_for_timeout(800)
        alex_row = page.locator("tr").filter(has_text="Alex Test").first
        text = alex_row.inner_text()
        hours = [float(x.replace(",", ".")) for x in re.findall(r"\b\d+[.,]\d{2}\b", text)]
        check("timesheet: Alex 8 h yesterday (8 h 30 minus the 30-minute break) plus today's minutes", hours and 8.0 <= hours[0] < 8.2, text.replace("\t", " | ")[:160])
        alex_row.get_by_role("button", name="Approuver").click()
        page.wait_for_timeout(1200)
        approved = sql("select regular_minutes, overtime_minutes from public.timesheet_approvals where person_id = $1", [people["Alex"]["id"]])
        check("Alex's hours approved", len(approved) == 1 and 480 <= approved[0]["regular_minutes"] < 492, approved)

        with page.expect_download() as dl:
            page.get_by_role("button", name="Fichier de paie (CSV)").click()
        csv = dl.value.path().read_text(encoding="utf-8-sig")
        alex_line = next((line for line in csv.splitlines() if "Alex Test" in line), "")
        check("payroll file (CSV): Alex's hours", re.search(r"\b8[.,]0\d\b", alex_line) is not None, alex_line)
        # Bea's iPad test day lasted seconds and Cam has no departure yet: no paid hours, no line (the export warned first)
        check("payroll file (CSV): only people with paid hours", "Bea Test" not in csv and "Cam Test" not in csv and csv.startswith("employee_number,name,code,hours"), csv.splitlines()[:3])

        with page.expect_download() as dl:
            page.get_by_role("button", name="Exporter vers Excel").click()
        xlsx = os.path.join(OUT, "phone_day.xlsx")
        dl.value.save_as(xlsx)
        wb = openpyxl.load_workbook(xlsx)
        cells = [str(c) for ws in wb.worksheets for row in ws.iter_rows(values_only=True) for c in row if c is not None]
        check("Excel export: a sheet with Alex, Bea and Cam", all(any(n in c for c in cells) for n in ["Alex Test", "Bea Test", "Cam Test"]), wb.sheetnames)
    except Exception:
        try:
            print(page.inner_text("body")[:1500])
        except Exception:
            pass
        raise
    finally:
        browser.close()

check("no page errors in the phone, iPad or manager screens", not errors, errors[:5])
passed = sum(1 for _, ok in results if ok)
print(f"\n{passed}/{len(results)} checks passed")
raise SystemExit(0 if passed == len(results) else 1)
