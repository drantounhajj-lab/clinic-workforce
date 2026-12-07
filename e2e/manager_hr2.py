"""Phase 4 (part 3) on the manager page: employee information, departures (app access off), birthdays with
automatic messages from the owner and managers. Run after manager_hr.py."""
import datetime
import zoneinfo
from playwright.sync_api import sync_playwright
from helpers import APP, OUT, Watch, login, rpc, session, sql

person = {r["first_name"]: r["id"] for r in sql("select id, first_name from public.persons")}
tok = {n: session(f"{n.lower()}@example.com")["access_token"] for n in ["Coco", "Omar"]}
for n in tok:
    rpc(tok[n], "my_offers", {})
checks = []

# Rerunnable
sql("update public.persons set access_revoked_at = null, access_revoked_by = null")
sql("delete from public.offboardings")
sql("update public.employments set end_date = null where person_id = $1", [person["Omar"]])
sql("delete from public.person_profiles")
sql("delete from public.birthday_settings")
sql("delete from public.birthday_sender_settings")
sql("delete from public.onboarding_items where stage = 'offboarding'")
sql("delete from app.hr_reminders where key like 'bday-%' or key like 'offboard:%'")
sql("delete from public.chat_messages where body like '%{name}%' or body like 'Bonne fête Coco%' or body like '🎂 %'")

today = datetime.datetime.now(zoneinfo.ZoneInfo("America/Toronto")).date()


def ok(label, cond, detail=""):
    checks.append((label, bool(cond)))
    print(f"  {'✓' if cond else '✗'} {label}{f': {detail}' if detail else ''}")


def pushes(name, typ):
    return sql("select title, body from app.notifications where person_id = $1 and data->>'type' = $2 order by created_at", [person[name], typ])


# Coco fills in her information on her phone; her birthday is today
info = {"phone": "819-555-0142", "address_line": "45 rue Montcalm", "city": "Gatineau", "province": "QC", "postal_code": "j8y 3b2",
        "emergency_name": "Luc Bélanger", "emergency_relation": "Frère", "emergency_phone": "819-555-0177",
        "birthday_month": today.month, "birthday_day": today.day, "share_birthday": True}
res = rpc(tok["Coco"], "update_my_profile", {"p": info})[1]
ok("Coco saves her information", res.get("ok") is True and res["profile"]["postal_code"] == "J8Y 3B2", res)
ok("her manager is told", any("Coco" in x["body"] for x in pushes("Julie", "profile")), pushes("Julie", "profile")[-1:])
ok("a coworker can't read it", rpc(session("marie@example.com")["access_token"], "person_profile", {"p_person_id": person["Coco"]})[1]["ok"] is False)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome")
    ctx = b.new_context(locale="fr-CA", viewport={"width": 1440, "height": 950})
    ctx.route("https://fonts.googleapis.com/**", lambda r: r.abort())
    page = ctx.new_page()
    page.on("dialog", lambda d: d.accept())
    w = Watch(page, "hr2")
    login(page, "tony@example.com")
    page.wait_for_selector("nav a")
    page.goto(f"{APP}/#hr")
    page.wait_for_timeout(1200)

    # ---- Information tab
    page.locator("tr", has_text="Coco").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(800)
    page.get_by_role("tab", name="Informations").click()
    page.wait_for_timeout(800)
    txt = page.locator("main").inner_text()
    ok("information shown: emergency contact and birthday", "Luc Bélanger · Frère · 819-555-0177" in txt and "45 rue Montcalm, Gatineau, QC, J8Y 3B2" in txt, txt[:400])
    page.get_by_role("button", name="Modifier").click()
    page.get_by_label("Contact d'urgence · Téléphone").fill("819-555-0100")
    page.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(800)
    ok("HR edits the emergency phone", sql("select emergency_phone from public.person_profiles where person_id = $1", [person["Coco"]]) == [{"emergency_phone": "819-555-0100"}])
    page.screenshot(path=f"{OUT}/75-hr-info.png", full_page=True)

    # ---- Birthdays: list, settings, my message
    page.get_by_role("button", name="← Toutes les personnes").click()
    page.get_by_role("tab", name="Anniversaires").click()
    page.wait_for_timeout(1000)
    ok("Coco's birthday listed today", page.locator(".row", has_text="Coco").filter(has_text="Aujourd'hui").count() == 1)
    ok("people without a birthday listed", "Marie Tremblay" in page.locator(".card", has_text="Anniversaire non inscrit").inner_text())
    page.get_by_label("Envoyer un message automatique le matin de l'anniversaire").check()
    page.locator(".card", has_text="Messages d'anniversaire").get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(800)
    ok("automatic message turned on", sql("select auto_message from public.birthday_settings") == [{"auto_message": True}])
    page.locator(".card", has_text="Mon message").get_by_label("Message en français").fill("Bonne fête {name}! Merci pour ton travail cette année. — Tony")
    page.locator(".card", has_text="Mon message").get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(800)
    page.screenshot(path=f"{OUT}/76-hr-birthdays.png", full_page=True)
    r = sql("select app.birthdays_daily() as r")[0]["r"]
    ok("morning job sends the messages", r["messages"] >= 2, r)
    msgs = sql("""select app.person_name(m.sender_id) s, m.body from public.chat_messages m join public.chat_conversations c on c.id = m.conversation_id
                  where c.kind = 'direct' and c.direct_key like '%' || $1 || '%' and m.body like 'Bonne fête%' order by m.created_at""", [person["Coco"]])
    ok("from Tony, with his own words", any(m["s"] == "Tony Hajj" and m["body"] == "Bonne fête Coco! Merci pour ton travail cette année. — Tony" for m in msgs), msgs)
    ok("from Julie (Gatineau manager), team message", any(m["s"] == "Julie Roy" and m["body"].startswith("Bonne fête Coco! Toute l'équipe") for m in msgs), msgs)
    ok("Coco notified", len(pushes("Coco", "chat")) >= 2)
    ok("posted in the Gatineau channel", len(sql("select 1 from public.chat_messages m join public.chat_conversations c on c.id = m.conversation_id where c.kind = 'channel' and c.location_id = (select id from public.locations where name = 'Gatineau') and m.body like '🎂 Coco%'")) == 1)
    ok("sent once", sql("select app.birthdays_daily() as r")[0]["r"]["messages"] == 0)

    # ---- Departure list template
    page.get_by_role("tab", name="Modèles").click()
    page.wait_for_timeout(800)
    page.get_by_role("button", name="Ajouter les éléments de départ suggérés").click()
    page.wait_for_timeout(800)
    ok("7 suggested departure items", sql("select count(*)::int n from public.onboarding_items where stage = 'offboarding'")[0]["n"] == 7)

    # ---- Omar leaves today; access off now
    page.get_by_role("tab", name="Personnes").click()
    page.wait_for_timeout(800)
    page.locator("tr", has_text="Omar").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(800)
    page.get_by_role("tab", name="Départ").click()
    page.wait_for_timeout(800)
    ok("access on before", page.locator(".pill", has_text="Accès à l'application ouvert").count() == 1)
    page.get_by_label("Dernière journée de travail").fill(today.isoformat())
    page.get_by_label("Raison").select_option("resignation")
    page.get_by_label("Notes privées").fill("Retour aux études.")
    page.get_by_label("Fermer maintenant").check()
    page.locator(".card", has_text="Commencer le départ").get_by_role("button", name="Commencer le départ").click()
    page.wait_for_timeout(1200)
    ok("employment ended", "1 emploi terminé." in page.locator("main").inner_text())
    ok("access off", page.locator(".pill", has_text="Accès à l'application fermé").count() == 1)
    ok("access item checked by itself", page.locator("label.check", has_text="Accès à l'application fermé").locator("input").is_checked())
    page.locator("label.check", has_text="Clés et carte").locator("input").check()
    page.wait_for_timeout(600)
    page.screenshot(path=f"{OUT}/77-hr-departure.png", full_page=True)
    ok("Omar's app: access off, no data", rpc(tok["Omar"], "my_access", {})[1] == {"revoked": True} and rpc(tok["Omar"], "my_profile", {})[1] is None)
    page.get_by_role("button", name="← Toutes les personnes").click()
    page.wait_for_timeout(800)
    ok("people list shows it", page.locator("tr", has_text="Omar").locator(".pill", has_text="accès fermé").count() == 1)
    # Turn back on (a mistake), cancel the departure, restore the employment for the other scripts
    page.locator("tr", has_text="Omar").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(600)
    page.get_by_role("tab", name="Départ").click()
    page.wait_for_timeout(600)
    page.get_by_role("button", name="Rouvrir l'accès").click()
    page.wait_for_timeout(800)
    ok("access back on", rpc(tok["Omar"], "my_access", {})[1] == {"revoked": False})
    page.get_by_role("button", name="Annuler le départ").click()
    page.wait_for_timeout(800)
    ok("departure cancelled", sql("select count(*)::int n from public.offboardings")[0]["n"] == 0)
    sql("update public.employments set end_date = null where person_id = $1", [person["Omar"]])

    # ---- English
    page.locator("button", has_text="EN").first.click()
    page.wait_for_timeout(600)
    ok("English tabs", page.get_by_role("tab", name="Departure").count() == 1 and page.get_by_role("tab", name="Information").count() == 1)
    w.report()
    b.close()

failed = [c for c in checks if not c[1]]
print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
for c in failed:
    print("  FAILED:", c[0])
