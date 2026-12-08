"""Nov 28 batch: company policies (upload, who opened, Excel log, zip), schedule import, today's attendance
and late alerts, break punches and the kiosk choice, forms with photos, surveys, training with a quiz.
Run after the other scripts (uses Tony, Marie, Luc, Coco and the Gatineau clinic)."""
import datetime as dt
import io
import json
import urllib.request
import zipfile
import openpyxl
from playwright.sync_api import sync_playwright
from helpers import API, APP, OUT, Watch, login, rpc, session, sql, wk

acct = sql("select id from public.accounts limit 1")[0]["id"]
gat = sql("select id from public.locations where name = 'Gatineau'")[0]["id"]
person = {r["first_name"]: r["id"] for r in sql("select id, first_name from public.persons")}
tok = {n: session(f"{n.lower()}@example.com")["access_token"] for n in ["Marie", "Luc", "Coco"]}
for n in tok:
    rpc(tok[n], "my_offers", {})  # links each login to its person
checks = []

# Rerunnable: remove what an earlier run of this script created
sql("delete from public.documents where title = 'Politique de vacances'")
sql("delete from public.form_templates where title = 'Stérilisation quotidienne'")
sql("delete from public.surveys where title = 'Climat de travail'")
sql("delete from public.courses where title = 'Prévention des infections'")
sql("delete from storage.objects where name like '%/forms/%/rapport.jpg'")


def saved(dl, name):
    path = f"{OUT}/{name}"
    dl.value.save_as(path)
    return path


def ok(label, cond, detail=""):
    checks.append((label, bool(cond)))
    print(f"  {'✓' if cond else '✗'} {label}{f': {detail}' if detail else ''}")


def storage(token, method, path, body=None, ctype="application/octet-stream"):
    headers = {"apikey": "local-anon", "authorization": f"Bearer {token}"}
    if body is not None:
        headers["content-type"] = ctype
    req = urllib.request.Request(f"{API}/storage/v1{path}", data=body, headers=headers, method=method)
    try:
        r = urllib.request.urlopen(req)
        return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def signed(token, path):
    st, raw = storage(token, "POST", f"/object/sign/workforce/{path}", json.dumps({"expiresIn": 60}).encode(), "application/json")
    if st != 200:
        return None
    st, data = storage(token, "GET", json.loads(raw)["signedURL"])
    return data if st == 200 else None


PDF = b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n"
open(f"{OUT}/politique-vacances.pdf", "wb").write(PDF)
open(f"{OUT}/politique-vacances-v2.pdf", "wb").write(PDF + b"% v2\n")
open(f"{OUT}/rapport.jpg", "wb").write(b"\xff\xd8\xff\xe0 fake jpeg")

# ---------------------------------------------------------------- phone side, before the browser
print("Breaks and kiosk (API)")
sql("delete from public.punches where person_id = $1", [person["Luc"]])
# A shift for Luc that is on now, so punching in works at any time of day
emp_luc = sql("select e.id from public.employments e join public.employment_locations el on el.employment_id = e.id where e.person_id = $1 and el.location_id = $2", [person["Luc"], gat])[0]["id"]
now_week = sql("select (date_trunc('week', (now() at time zone 'America/Toronto')::date))::date as w")[0]["w"]
sql("insert into public.schedule_weeks (account_id, location_id, week_start, status, published_at) values ($1, $2, $3, 'published', now()) on conflict (location_id, week_start) do update set status = 'published'", [acct, gat, now_week])
luc_now = dt.datetime.now(dt.timezone.utc)
luc_shift = sql("insert into public.shifts (account_id, location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5, $6) returning id",
                [acct, gat, now_week, emp_luc, (luc_now - dt.timedelta(hours=3)).isoformat(), (luc_now + dt.timedelta(hours=3)).isoformat()])[0]["id"]
lat, lng = sql("select latitude, longitude from public.locations where id = $1", [gat])[0].values()
at_clinic = {"p_location_id": gat, "p_latitude": lat, "p_longitude": lng, "p_accuracy_m": 10, "p_wifi_bssid": None, "p_mocked": False}
r = rpc(tok["Luc"], "punch_with_location", {**at_clinic, "p_kind": "break_start"})[1]
ok("break before punching in is refused", not r["accepted"] and r.get("reason") == "not_working", r.get("reason"))
r = rpc(tok["Luc"], "punch_with_location", at_clinic)[1]
ok("punch in", r.get("kind") == "in", r)
ok("my_punch_state working", rpc(tok["Luc"], "my_punch_state", {})[1]["state"] == "working")
ok("break start", rpc(tok["Luc"], "punch_with_location", {**at_clinic, "p_kind": "break_start"})[1]["kind"] == "break_start")
ok("default action on break is break end", rpc(tok["Luc"], "punch_with_location", at_clinic)[1]["kind"] == "break_end")
rpc(tok["Luc"], "punch_with_location", {**at_clinic, "p_kind": "break_start"})
out = rpc(tok["Luc"], "punch_with_location", {**at_clinic, "p_kind": "out"})[1]
ok("punch out while on break closes the break first", out["kind"] == "out" and sql("select count(*)::int n from public.punches where person_id = $1 and 'auto_break_end' = any(flags)", [person["Luc"]])[0]["n"] == 1)
two_h = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=2)).isoformat()
off = rpc(tok["Luc"], "punch_with_location", {**at_clinic, "p_kind": "in", "p_offline": True, "p_occurred_at": two_h})[1]
ok("offline punch keeps the device time", off["accepted"] and "offline" in off["flags"], off["flags"])
sql("delete from public.punches where person_id = $1", [person["Luc"]])
sql("delete from public.shifts where id = $1", [luc_shift])

# ---------------------------------------------------------------- late alert and today's attendance
start = dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=40)
emp_coco = sql("select e.id from public.employments e join public.employment_locations el on el.employment_id = e.id where e.person_id = $1 and el.location_id = $2", [person["Coco"], gat])[0]["id"]
today_week = sql("select (date_trunc('week', (now() at time zone 'America/Toronto')::date))::date as w")[0]["w"]
sql("insert into public.schedule_weeks (account_id, location_id, week_start, status, published_at) values ($1, $2, $3, 'published', now()) on conflict (location_id, week_start) do update set status = 'published'", [acct, gat, today_week])
sql("delete from public.shifts where employment_id = $1 and starts_at::date = now()::date", [emp_coco])
coco_shift = sql("insert into public.shifts (account_id, location_id, week_start, employment_id, starts_at, ends_at) values ($1, $2, $3, $4, $5, $6) returning id", [acct, gat, today_week, emp_coco, start.isoformat(), (start + dt.timedelta(hours=4)).isoformat()])[0]["id"]
since = sql("select now()::text as t")[0]["t"]
sql("select app.check_attendance()")
sql("select app.check_attendance()")
to_managers = sql("select count(*)::int n from app.notifications where data->>'shift_id' = $1", [coco_shift])[0]["n"]
to_coco = sql("select count(*)::int n from app.notifications where person_id = $1 and data->>'type' = 'punch' and created_at >= $2::timestamptz", [person["Coco"], since])[0]["n"]
ok("late alert sent once to the managers and to Coco", to_managers >= 1 and to_coco == 1, f"{to_managers} manager(s), {to_coco} to Coco")

# Schedule file to import (next week, Gatineau)
csv = "Employé,Date,Début,Fin,Pause,Poste\n" + "\n".join([
    f"Marie Tremblay,{wk('2026-12-01')},08:00,12:00,0,",
    f"luc@example.com,{wk('2026-12-01')},13:00,17:00,15,",
    f",{wk('2026-12-02')},09:00,13:00,0,",
    f"Personne Inconnue,{wk('2026-12-02')},09:00,13:00,0,",
])
open(f"{OUT}/horaire-import.csv", "w", encoding="utf-8").write(csv)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome")
    ctx = b.new_context(locale="fr-CA", viewport={"width": 1440, "height": 950}, accept_downloads=True)
    ctx.route("https://fonts.googleapis.com/**", lambda r: r.abort())
    ctx.route("https://*.tile.openstreetmap.org/**", lambda r: r.abort())
    page = ctx.new_page()
    page.on("dialog", lambda d: d.accept("Ajout du congé de Noël") if d.type == "prompt" else d.accept())
    w = Watch(page, "nov28")
    login(page, "tony@example.com")
    page.wait_for_selector("nav a")

    # ---- Today's attendance on the all-clinics page
    page.goto(f"{APP}/#overview")
    page.wait_for_timeout(1800)
    txt = page.locator("main").inner_text()
    ok("today's attendance shows Coco late", "Coco" in txt and "retard" in txt.lower())
    page.screenshot(path=f"{OUT}/50-attendance.png", full_page=True)

    # ---- Clinic setting for late alerts
    page.goto(f"{APP}/#clinics")
    page.wait_for_timeout(1000)
    ok("late alert setting shown", page.get_by_text("Alerte si pas pointé après (minutes)").count() > 0)

    # ---- Import a schedule
    page.goto(f"{APP}/#schedule")
    page.wait_for_timeout(1000)
    page.select_option("#sched-clinic", label="Gatineau · QC")
    page.get_by_role("button", name="Importer").click()
    page.set_input_files("#imp-file", f"{OUT}/horaire-import.csv")
    page.wait_for_timeout(800)
    dlg = page.locator("dialog[open], .wide-dialog").first.inner_text()
    ok("import preview: 3 ready, 1 problem", "3 lignes prêtes" in dlg and "1 avec un problème" in dlg, dlg.replace("\n", " | ")[:200])
    page.screenshot(path=f"{OUT}/51-import.png", full_page=True)
    page.get_by_role("button", name="Importer 3 quarts").click()
    page.wait_for_timeout(1200)
    n = sql("select count(*)::int n from public.shifts where location_id = $1 and starts_at::date in ($2::date, $3::date)", [gat, wk("2026-12-01"), wk("2026-12-02")])[0]["n"]
    ok("imported shifts are in the schedule", n >= 3, n)
    page.keyboard.press("Escape")
    w.report()

    # ---- Policies
    page.goto(f"{APP}/#team")
    page.wait_for_timeout(1000)
    page.get_by_role("button", name="Nouvelle politique").click()
    page.fill("#doc-title", "Politique de vacances")
    page.fill("#doc-desc", "Demandes 4 semaines à l'avance")
    page.set_input_files("#doc-file", f"{OUT}/politique-vacances.pdf")
    page.get_by_role("button", name="Publier").click()
    page.wait_for_timeout(1500)
    ok("policy published", page.get_by_text("Publié.").count() > 0)
    doc = sql("select d.id, v.storage_path, v.id as vid from public.documents d join public.document_versions v on v.document_id = d.id where d.title = 'Politique de vacances'")[0]
    ok("file stored under the account's documents folder", doc["storage_path"].startswith(f"{acct}/documents/"), doc["storage_path"])
    ok("employees notified", sql("select count(*)::int n from app.notifications where data->>'document_id' = $1", [doc["id"]])[0]["n"] >= 3)

    # Coco can't read the file without opening it in the app (that's what makes the log reliable)
    ok("file unreadable without opening it", signed(tok["Coco"], doc["storage_path"]) is None)
    mine = rpc(tok["Marie"], "my_documents", {})[1]
    ok("Marie sees the policy as new", any(d["title"] == "Politique de vacances" and not d["opened_latest"] for d in mine))
    opened = rpc(tok["Marie"], "open_document", {"p_document_id": doc["id"], "p_platform": "ios"})[1]
    ok("Marie opens it (logged) and gets the file", opened["ok"] and signed(tok["Marie"], opened["path"]) == PDF)
    rpc(tok["Marie"], "open_document", {"p_document_id": doc["id"], "p_platform": "ios"})
    ok("Marie can't upload policies", storage(tok["Marie"], "POST", f"/object/workforce/{acct}/documents/x/y.pdf", PDF, "application/pdf")[0] != 200)

    page.reload()
    page.wait_for_timeout(1200)
    card = page.locator("article", has_text="Politique de vacances")
    card.get_by_role("button", name="Qui l'a ouvert").click()
    page.wait_for_timeout(800)
    rep = card.inner_text()
    ok("report: Marie opened it twice", "Marie Tremblay" in rep and "1 sur" in rep, rep.replace("\n", " | ")[:300])
    ok("report: Coco never", "jamais" in rep)
    page.screenshot(path=f"{OUT}/52-policy-report.png", full_page=True)

    with page.expect_download() as dl:
        page.get_by_role("button", name="Exporter le registre (Excel)").click()
    wb = openpyxl.load_workbook(saved(dl, "registre-politiques.xlsx"))
    rows = [[c.value for c in r] for r in wb.active.iter_rows()]
    marie_row = next((r for r in rows if r[2] == "Marie Tremblay"), None)
    ok("Excel log: Marie, 2 opens, latest version", marie_row and marie_row[3] == 2 and marie_row[6] == "oui", marie_row)
    with page.expect_download() as dl:
        page.get_by_role("button", name="Tout télécharger (.zip)").click()
    z = zipfile.ZipFile(saved(dl, "politiques.zip"))
    ok("zip holds the policy file", any(n.endswith(".pdf") for n in z.namelist()) and z.read(z.namelist()[0]) == PDF, z.namelist())

    # New version: Marie's "opened" status resets
    card.locator("input[type=file]").set_input_files(f"{OUT}/politique-vacances-v2.pdf")
    page.wait_for_timeout(1500)
    ok("version 2 published", page.get_by_text("Version 2 publiée").count() > 0)
    mine = rpc(tok["Marie"], "my_documents", {})[1]
    ok("Marie must reopen version 2", any(d["title"] == "Politique de vacances" and d["version"] == 2 and not d["opened_latest"] for d in mine))
    ok("version note kept", sql("select note from public.document_versions where document_id = $1 and version = 2", [doc["id"]])[0]["note"] == "Ajout du congé de Noël")
    w.report()

    # ---- Forms
    page.get_by_role("tab", name="Formulaires").click()
    page.get_by_role("button", name="Nouveau formulaire").click()
    page.fill("#f-title", "Stérilisation quotidienne")
    rows_ = page.locator(".question-row")
    rows_.nth(0).locator("input").first.fill("Autoclave vérifié")
    page.get_by_role("button", name="+ Ajouter une question").click()
    rows_.nth(1).locator("input").first.fill("Photo du rapport")
    rows_.nth(1).locator("select").select_option("photo")
    page.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(1000)
    tpl = sql("select id, fields from public.form_templates where title = 'Stérilisation quotidienne'")[0]
    f_check, f_photo = tpl["fields"][0]["id"], tpl["fields"][1]["id"]
    ok("form saved with 2 questions", len(tpl["fields"]) == 2 and tpl["fields"][1]["type"] == "photo")

    photo = f"{acct}/forms/{person['Marie']}/rapport.jpg"
    ok("Marie uploads a photo to her folder", storage(tok["Marie"], "POST", f"/object/workforce/{photo}", open(f"{OUT}/rapport.jpg", "rb").read(), "image/jpeg")[0] == 200)
    ok("Marie can't write in Coco's folder", storage(tok["Marie"], "POST", f"/object/workforce/{acct}/forms/{person['Coco']}/x.jpg", b"x", "image/jpeg")[0] != 200)
    miss = rpc(tok["Marie"], "submit_form", {"p_template_id": tpl["id"], "p_location_id": gat, "p_answers": {}})[1]
    ok("required question enforced", miss.get("reason") == "missing" and miss.get("field") == f_check)
    ok("form sent", rpc(tok["Marie"], "submit_form", {"p_template_id": tpl["id"], "p_location_id": gat, "p_answers": {f_check: True, f_photo: photo}})[1]["ok"])
    ok("Coco can't see Marie's photo", signed(tok["Coco"], photo) is None)

    card = page.locator("article", has_text="Stérilisation quotidienne")
    card.get_by_role("button", name="Réponses").click()
    page.wait_for_timeout(800)
    ok("submission listed", "Marie Tremblay" in card.inner_text() and "oui" in card.inner_text())
    with page.expect_popup() as pop:
        card.get_by_role("button", name="photo").click()
    pop.value.wait_for_load_state()
    ok("manager opens the photo", pop.value.url.startswith(f"{API}/storage/v1/object/sign/workforce/"))
    pop.value.close()
    with page.expect_download() as dl:
        card.get_by_role("button", name="Exporter (Excel)").click()
    rows = [[c.value for c in r] for r in openpyxl.load_workbook(saved(dl, "formulaire.xlsx")).active.iter_rows()]
    ok("form export", rows[0][3:] == ["Autoclave vérifié", "Photo du rapport"] and rows[1][1] == "Marie Tremblay", rows[:2])
    page.screenshot(path=f"{OUT}/53-forms.png", full_page=True)
    w.report()

    # ---- Surveys
    page.get_by_role("tab", name="Sondages").click()
    page.get_by_role("button", name="Nouveau sondage").click()
    page.fill("#s-title", "Climat de travail")
    page.locator(".question-row").nth(0).locator("input").first.fill("Satisfaction générale")
    page.get_by_role("button", name="+ Ajouter une question").click()
    page.locator(".question-row").nth(1).locator("input").first.fill("Une suggestion?")
    page.get_by_role("button", name="Publier").click()
    page.wait_for_timeout(1000)
    sv = sql("select id, questions from public.surveys where title = 'Climat de travail'")[0]
    q1, q2 = sv["questions"][0]["id"], sv["questions"][1]["id"]
    for n, score, idea in [("Marie", 4, "plus de pauses"), ("Luc", 5, "un frigo neuf")]:
        rpc(tok[n], "submit_survey", {"p_survey_id": sv["id"], "p_answers": {q1: score, q2: idea}})
    ok("one answer per person", rpc(tok["Marie"], "submit_survey", {"p_survey_id": sv["id"], "p_answers": {q1: 1}})[1].get("reason") == "already_answered")
    card = page.locator("article", has_text="Climat de travail")
    card.get_by_role("button", name="Résultats").click()
    page.wait_for_timeout(700)
    ok("hidden under 3 answers", "à partir de 3" in card.inner_text())
    card.get_by_role("button", name="Résultats").click()
    rpc(tok["Coco"], "submit_survey", {"p_survey_id": sv["id"], "p_answers": {q1: 3}})
    card.get_by_role("button", name="Résultats").click()
    page.wait_for_timeout(700)
    ok("results: average 4.0, comments, no names", "moyenne 4.0" in card.inner_text() and "un frigo neuf" in card.inner_text() and "Tremblay" not in card.inner_text() and "Martin" not in card.inner_text(), card.inner_text().replace("\n", " | ")[:250])
    ok("anonymous answers carry no person", sql("select count(*)::int n from public.survey_responses where survey_id = $1 and person_id is not null", [sv["id"]])[0]["n"] == 0)
    page.screenshot(path=f"{OUT}/54-survey.png", full_page=True)
    w.report()

    # ---- Training
    page.get_by_role("tab", name="Formation").click()
    page.get_by_role("button", name="Nouvelle formation").click()
    page.fill("#c-title", "Prévention des infections")
    page.get_by_role("button", name="+ Ajouter une leçon").click()
    lesson = page.locator(".question-row").nth(0)
    lesson.locator("input").first.fill("Lavage des mains")
    lesson.locator("textarea").fill("Toujours 20 secondes.")
    page.get_by_role("button", name="+ Ajouter une question").click()
    quiz = page.locator(".question-row").nth(1)
    quiz.locator("input").first.fill("Combien de secondes?")
    quiz.locator("textarea").fill("5\n20\n60")
    quiz.locator("input[type=number]").fill("2")
    page.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(1000)
    course = sql("select id, lessons, quiz from public.courses where title = 'Prévention des infections'")[0]
    ok("course saved", len(course["lessons"]) == 1 and course["quiz"][0]["answer"] == 1, course["quiz"])
    card = page.locator("article", has_text="Prévention des infections")
    card.get_by_role("button", name="Assigner").click()
    card.get_by_label("Marie Tremblay").check()
    card.locator("input[type=date]").fill(wk("2026-12-04"))
    card.get_by_role("button", name="Assigner (1)").click()
    page.wait_for_timeout(1000)
    ok("assigned and notified", sql("select count(*)::int n from app.notifications where data->>'course_id' = $1", [course["id"]])[0]["n"] == 1)
    mc = rpc(tok["Marie"], "my_courses", {})[1]
    ok("Marie's quiz has no answers in it", mc and "answer" not in mc[0]["quiz"][0])
    done = rpc(tok["Marie"], "complete_lesson", {"p_course_id": course["id"], "p_lesson_id": course["lessons"][0]["id"]})
    ok("lesson marked done", done == (200, {"ok": True}), done)
    bad = rpc(tok["Marie"], "submit_quiz", {"p_course_id": course["id"], "p_answers": [0]})[1]
    good = rpc(tok["Marie"], "submit_quiz", {"p_course_id": course["id"], "p_answers": [1]})[1]
    ok("quiz graded on the server", not bad["passed"] and good["passed"] and good["score"] == 100)
    ok("Luc (not assigned) can't take it", not rpc(tok["Luc"], "submit_quiz", {"p_course_id": course["id"], "p_answers": [1]})[1]["ok"])
    page.reload()
    page.wait_for_timeout(1000)
    page.get_by_role("tab", name="Formation").click()
    page.wait_for_timeout(500)
    txt = page.locator("article", has_text="Prévention des infections").inner_text()
    ok("progress shown", "1/1 leçons" in txt and "réussie" in txt, txt.replace("\n", " | ")[:200])
    page.screenshot(path=f"{OUT}/55-training.png", full_page=True)
    w.report()

    # ---- English page
    page.evaluate("localStorage.setItem('cw-manager-lang', 'en')")
    page.reload()
    page.wait_for_timeout(1200)
    page.goto(f"{APP}/#team")
    page.wait_for_timeout(800)
    w.report()
    b.close()

failed = [c for c in checks if not c[1]]
print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
for c in failed:
    print("  FAILED:", c[0])
