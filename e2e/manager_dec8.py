"""Dec 8 on the manager page: clinic performance (appointment import, labour cost, fill rate), payroll
(holidays, banks, lock, payroll file), automatic punch-out setting. Run after manager_hr2.py (or after
manager_people.py on its own)."""
import csv
import datetime
import os
import zoneinfo
from playwright.sync_api import sync_playwright
from helpers import APP, OUT, Watch, login, rpc, session, sql

checks = []


def ok(label, cond, detail=""):
    checks.append((label, bool(cond)))
    print(f"  {'✓' if cond else '✗'} {label}{f': {detail}' if detail else ''}")


gat = sql("select id, account_id from public.locations where name = 'Gatineau'")[0]
person = {r["first_name"]: r["id"] for r in sql("select id, first_name from public.persons")}
emp = sql("""select e.id from public.employments e join public.employment_locations el on el.employment_id = e.id
             where e.person_id = $1 and el.location_id = $2""", [person["Marie"], gat["id"]])[0]["id"]
today = datetime.datetime.now(zoneinfo.ZoneInfo("America/Toronto")).date()
last_monday = today - datetime.timedelta(days=today.weekday() + 7)
days = [last_monday + datetime.timedelta(days=i) for i in range(5)]

# Rerunnable
sql("delete from public.clinic_activity")
sql("delete from public.provider_aliases")
sql("delete from public.pay_period_locks")
sql("delete from public.leave_ledger where source in ('opening', 'adjustment', 'payout')")
sql("delete from public.punches where person_id = $1 and flags @> '{e2e_dec8}'", [person["Marie"]])
sql("delete from public.shifts where employment_id = $1 and notes = 'e2e_dec8'", [emp])

# Marie: scheduled and punched 8 h a day last week, 25 $/h
sql("update public.employments set hourly_rate_cents = 2500 where id = $1", [emp])
sql("insert into public.schedule_weeks (account_id, location_id, week_start, status, published_at) values ($1, $2, $3, 'published', now()) on conflict (location_id, week_start) do update set status = 'published'",
    [gat["account_id"], gat["id"], last_monday.isoformat()])
for d in days:
    sql("insert into public.shifts (account_id, location_id, week_start, employment_id, starts_at, ends_at, unpaid_break_minutes, notes) values ($1, $2, $3, $4, $5, $6, 30, 'e2e_dec8') on conflict do nothing",
        [gat["account_id"], gat["id"], last_monday.isoformat(), emp, f"{d} 08:00-05", f"{d} 16:30-05"])
    for kind, t in [("in", "08:00"), ("break_start", "12:00"), ("break_end", "12:30"), ("out", "16:30")]:
        sql("insert into public.punches (account_id, person_id, employment_id, location_id, kind, method, occurred_at, flags) values ($1, $2, $3, $4, $5, 'manual', $6, '{e2e_dec8}')",
            [gat["account_id"], person["Marie"], emp, gat["id"], kind, f"{d} {t}-05"])

# The appointment list as exported from the patient schedule (French headers, day-first dates)
path = os.path.join(OUT, "rendez-vous.csv")
with open(path, "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f, delimiter=";")
    w.writerow(["Date du rendez-vous", "Heure début", "Heure fin", "Praticien", "Patient", "Statut", "Montant ($)"])
    for d in days:
        ds = d.strftime("%d/%m/%Y")
        for h in range(8, 15):  # 7 appointments of 45 min a day
            w.writerow([ds, f"{h:02d}:00", f"{h:02d}:45", "Marie Tremblay", "X", "Absent" if h == 9 else "Complété", "95,00"])
        w.writerow([ds, "15:00", "15:30", "Dre Visiteuse", "Y", "Annulé", "95,00"])

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome")
    ctx = b.new_context(locale="fr-CA", viewport={"width": 1440, "height": 1000})
    ctx.route("https://fonts.googleapis.com/**", lambda r: r.abort())
    page = ctx.new_page()
    page.on("dialog", lambda d: d.accept("Correction e2e") if d.type == "prompt" else d.accept())
    w = Watch(page, "dec8")
    login(page, "tony@example.com")
    page.wait_for_selector("nav a")

    # ---- Performance: import, then the report
    ok("Rendement is in the menu", page.locator("nav").get_by_text("Rendement").count() == 1)
    page.goto(f"{APP}/#performance")
    page.wait_for_timeout(1000)
    page.get_by_role("button", name="Importer les rendez-vous").click()
    page.select_option("#act-clinic", label="Gatineau")
    page.set_input_files("#act-file", path)
    page.wait_for_timeout(800)
    ok("columns found", page.locator("#act-col-provider").input_value() == "3" and page.locator("#act-col-amount").input_value() == "6")
    ok("Marie linked by name", page.get_by_label("Employé : Marie Tremblay").locator("option:checked").inner_text() == "Marie Tremblay")
    page.screenshot(path=f"{OUT}/dec8-import.png")
    page.get_by_role("button", name="Importer", exact=True).click()
    page.wait_for_timeout(1200)
    ok("imported", "Importé" in page.locator(".notice").inner_text(), page.locator(".notice").inner_text())
    page.select_option("#perf-period", "lastWeek")
    page.wait_for_timeout(1000)
    card = page.locator(".kpi-grid section", has_text="Gatineau")
    kpis = card.inner_text()
    # 5 days × 7 × 95 $ = 3 325 $; labour 40 h × 25 $ = 1 000 $ → 30 %; booked 7 × 45 = 315 min of 480 → 66 %
    ok("revenue", "3325$" in kpis.replace(" ", "").replace("\u202f", "").replace("\xa0", ""), kpis.replace("\n", " | "))
    ok("labour %", "30 %" in kpis)
    ok("schedules filled", "66 %" in kpis)
    ok("no-shows", "5 (14 %)" in kpis)
    rows = page.locator("table").nth(0).locator("tbody tr").all_inner_texts()
    ok("practitioner rows", any("Marie Tremblay" in r for r in rows) and any("Dre Visiteuse" in r and "non lié" in r for r in rows), rows)
    page.screenshot(path=f"{OUT}/dec8-performance.png", full_page=True)
    w.report()

    # ---- Clinics: automatic punch-out setting and payroll settings
    page.goto(f"{APP}/#clinics")
    page.wait_for_timeout(1000)
    ok("automatic punch-out shown", "Départ automatique après le quart" in page.inner_text("body"))
    page.locator("details", has_text="Paie").first.locator("summary").click()
    page.locator("details", has_text="Paie").first.get_by_label("Régulier").fill("100")
    page.locator("details", has_text="Paie").first.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(800)
    ok("pay code saved", sql("select pay_codes->>'regular' c from public.companies where legal_name = 'Clinique Gatineau inc.'")[0]["c"] == "100")
    w.report()

    # ---- Timesheets: holidays, banks
    page.goto(f"{APP}/#timesheets")
    page.wait_for_timeout(1200)
    page.get_by_role("tab", name="Jours fériés").click()
    page.wait_for_timeout(800)
    hol = page.locator("table").inner_text()
    ok("holidays listed", "Noël" in hol and "QC" in hol, hol[:120])
    page.get_by_role("tab", name="Banques").click()
    page.wait_for_timeout(800)
    page.locator("tr", has_text="Marie").get_by_role("button", name="Ajuster").click()
    page.fill("#bal-hours", "40")
    page.fill("#bal-note", "Solde de Nethris")
    page.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(800)
    ok("opening balance in the history", "Solde d'ouverture" in page.locator(".dialog").inner_text())
    page.keyboard.press("Escape")
    page.wait_for_timeout(500)
    ok("bank shows 40 h", "40.00" in page.locator("tr", has_text="Marie").inner_text(), page.locator("tr", has_text="Marie").inner_text())
    marie_tok = session("marie@example.com")["access_token"]
    bal = rpc(marie_tok, "my_balances", {})[1]
    ok("Marie sees her bank", any(x["kind"] == "vacation" and float(x["hours"]) == 40 for x in bal), bal)
    page.screenshot(path=f"{OUT}/dec8-banks.png", full_page=True)

    # ---- Timesheets: last week's period, approve, payroll file, lock
    page.get_by_role("tab", name="Heures").click()
    page.wait_for_timeout(1000)
    page.select_option("#ts-company", label="Clinique Gatineau inc.")
    page.wait_for_timeout(800)
    options = page.locator("#ts-period option").all_inner_texts()
    # the period holding last Monday
    target = None
    for o, v in zip(options, page.locator("#ts-period option").evaluate_all("els => els.map(e => e.value)")):
        if v <= last_monday.isoformat() and (datetime.date.fromisoformat(v) + datetime.timedelta(days=14)) > last_monday:
            target = v
    page.select_option("#ts-period", target)
    page.wait_for_timeout(1200)
    page.get_by_role("button", name="Approuver toutes celles sans problème").click()
    page.wait_for_timeout(1200)
    with page.expect_download() as dl:
        page.get_by_role("button", name="Fichier de paie (CSV)").click()
    text = open(dl.value.path(), encoding="utf-8-sig").read()
    ok("payroll file uses the company's code", "Marie Tremblay" in text and ",100," in text, text[:200])
    lock_btn = page.get_by_role("button", name="Verrouiller la période")
    if lock_btn.count() and lock_btn.is_enabled():
        lock_btn.click()
        page.wait_for_timeout(1200)
        ok("period locked", "Verrouillée par" in page.inner_text("body"))
        ok("vacation accrued", len(sql("select 1 from public.leave_ledger where source = 'accrual' and person_id = $1", [person["Marie"]])) == 1)
        page.get_by_role("button", name="Déverrouiller").click()
        page.wait_for_timeout(1200)
        ok("unlocked with a reason", "Verrouillée par" not in page.inner_text("body") and len(sql("select 1 from public.pay_period_locks where unlock_reason = 'Correction e2e'")) == 1)
    else:
        ok("lock button (period over, all approved)", False, "not available: period still running or someone not approved")
    page.screenshot(path=f"{OUT}/dec8-timesheets.png", full_page=True)
    w.report()
    b.close()

failed = [c for c in checks if not c[1]]
print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
if failed:
    raise SystemExit(1)
