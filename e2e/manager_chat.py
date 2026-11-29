"""Phase 3: team chat (clinic channels, direct, group, position channels, mute) and announcements
(delivered / read / acknowledged). Run after the other manager scripts (uses Tony, Marie, Luc, Omar)."""
import openpyxl
from playwright.sync_api import sync_playwright
from helpers import APP, OUT, Watch, login, rpc, session, sql

person = {r["first_name"]: r["id"] for r in sql("select id, first_name from public.persons")}
tok = {n: session(f"{n.lower()}@example.com")["access_token"] for n in ["Marie", "Luc", "Omar"]}
for n in tok:
    rpc(tok[n], "my_offers", {})  # links each login to its person
checks = []

# Rerunnable
sql("delete from public.chat_messages")
sql("delete from public.chat_reads")
sql("delete from public.chat_conversations where kind <> 'channel' or job_role_id is not null")
sql("delete from public.announcements")
sql("delete from public.notification_settings")
sql("delete from app.notifications where data->>'type' in ('chat', 'announcement')")


def ok(label, cond, detail=""):
    checks.append((label, bool(cond)))
    print(f"  {'✓' if cond else '✗'} {label}{f': {detail}' if detail else ''}")


def convs(name):
    return rpc(tok[name], "my_conversations", {})[1]


def pushes(name, typ):
    return sql("select title, body from app.notifications where person_id = $1 and data->>'type' = $2 order by created_at", [person[name], typ])


gat_channel = sql("select id from public.chat_conversations where kind = 'channel' and job_role_id is null and location_id = (select id from public.locations where name = 'Gatineau')")[0]["id"]

with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome")
    ctx = b.new_context(locale="fr-CA", viewport={"width": 1440, "height": 950}, accept_downloads=True)
    ctx.route("https://fonts.googleapis.com/**", lambda r: r.abort())
    page = ctx.new_page()
    page.on("dialog", lambda d: d.accept())
    w = Watch(page, "chat")
    login(page, "tony@example.com")
    page.wait_for_selector("nav a")
    page.goto(f"{APP}/#messages")
    page.wait_for_timeout(1500)
    names = page.locator(".conv strong").all_inner_texts()
    ok("each clinic has its channel", {"Aylmer", "Gatineau", "Ottawa"} <= set(names), names)

    # ---- Clinic channel
    page.locator(".conv", has_text="Gatineau").click()
    page.get_by_label("Écrire un message").fill("Bonjour l'équipe! Réunion mardi 12 h.")
    page.keyboard.press("Enter")
    page.wait_for_timeout(1200)
    ok("message shows in the channel", page.locator(".msg.mine", has_text="Réunion mardi").count() == 1)
    marie_gat = next((c for c in convs("Marie") if c["id"] == gat_channel), None)
    ok("Marie (Gatineau) has 1 unread", marie_gat and marie_gat["unread"] == 1, marie_gat and marie_gat["unread"])
    ok("Marie notified", pushes("Marie", "chat") == [{"title": "Gatineau", "body": "Tony Hajj : Bonjour l'équipe! Réunion mardi 12 h."}], pushes("Marie", "chat"))
    ok("Omar (Ottawa) isn't in the Gatineau channel", all(c["id"] != gat_channel for c in convs("Omar")))
    ok("Omar can't read it", rpc(tok["Omar"], "chat_messages_page", {"p_conversation_id": gat_channel})[1]["ok"] is False)
    ok("Omar can't post in it", rpc(tok["Omar"], "send_chat_message", {"p_conversation_id": gat_channel, "p_body": "x"})[1]["ok"] is False)
    rpc(tok["Marie"], "send_chat_message", {"p_conversation_id": gat_channel, "p_body": "Parfait, je serai là."})
    page.wait_for_timeout(5000)
    ok("reply appears without reloading", page.locator(".msg", has_text="Parfait, je serai là.").count() == 1)
    ok("sender name shown", page.locator(".sender", has_text="Marie Tremblay").count() == 1)
    rpc(tok["Marie"], "mark_chat_read", {"p_conversation_id": gat_channel})
    ok("read clears Marie's unread", next(c for c in convs("Marie") if c["id"] == gat_channel)["unread"] == 0)
    page.screenshot(path=f"{OUT}/60-chat-channel.png", full_page=True)

    # ---- Direct message
    page.get_by_role("button", name="Nouveau message").click()
    page.get_by_label("Chercher un nom ou une clinique").fill("Marie")
    page.get_by_label("Marie Tremblay").check()
    page.get_by_role("button", name="Commencer").click()
    page.wait_for_timeout(900)
    page.get_by_label("Écrire un message").fill("Peux-tu fermer jeudi?")
    page.get_by_role("button", name="Envoyer").click()
    page.wait_for_timeout(1000)
    direct = next((c for c in convs("Marie") if c["kind"] == "direct"), None)
    ok("direct conversation for Marie, titled with Tony's name", direct and direct["title"] == "Tony Hajj" and direct["unread"] == 1, direct)
    ok("Luc can't see it", all(c["kind"] != "direct" for c in convs("Luc")))
    ok("starting it again reuses it", rpc(tok["Marie"], "start_direct_chat", {"p_person_id": person["Tony"]})[1]["id"] == direct["id"])

    # ---- Group
    page.get_by_role("button", name="Nouveau message").click()
    page.get_by_label("Marie Tremblay").check()
    page.get_by_label("Luc Martin").check()
    page.fill("#g-name", "Fermeture des Fêtes")
    page.get_by_role("button", name="Créer le groupe (2)").click()
    page.wait_for_timeout(900)
    page.get_by_label("Écrire un message").fill("Qui travaille le 27?")
    page.keyboard.press("Enter")
    page.wait_for_timeout(1000)
    ok("group visible to Luc", any(c["kind"] == "group" and c["title"] == "Fermeture des Fêtes" for c in convs("Luc")))
    ok("group not visible to Omar", all(c["kind"] != "group" for c in convs("Omar")))

    # ---- Channel by position
    page.get_by_role("button", name="Nouveau canal").click()
    page.fill("#ch-title", "Réceptionnistes")
    page.select_option("#ch-role", label="Réceptionniste")
    page.get_by_role("button", name="Créer", exact=True).click()
    page.wait_for_timeout(1000)
    ok("position channel: Marie (receptionist) in it", any(c["title"] == "Réceptionnistes" for c in convs("Marie")))
    ok("position channel: Luc (podiatrist) not in it", all(c["title"] != "Réceptionnistes" for c in convs("Luc")))

    # ---- Mute and notification setting
    before = len(pushes("Marie", "chat"))
    rpc(tok["Marie"], "set_chat_muted", {"p_conversation_id": gat_channel, "p_muted": True})
    page.locator(".conv", has_text="Gatineau").first.click()
    page.get_by_label("Écrire un message").fill("Rappel : inventaire vendredi")
    page.keyboard.press("Enter")
    page.wait_for_timeout(1000)
    ok("muted: no push to Marie", len(pushes("Marie", "chat")) == before)
    marie_gat = next(c for c in convs("Marie") if c["id"] == gat_channel)
    ok("muted: still counted as unread in the list", marie_gat["muted"] and marie_gat["unread"] == 1)
    expected = sum(c["unread"] for c in convs("Marie") if not c["muted"])
    ok("muted: not in the tab badge", rpc(tok["Marie"], "chat_badge", {})[1]["messages"] == expected == 2, expected)  # direct + group
    page.screenshot(path=f"{OUT}/61-chat-list.png", full_page=True)
    w.report()

    # ---- Announcements
    page.get_by_role("tab", name="Annonces").click()
    page.fill("#an-title", "Nouvelle politique de vacances")
    page.fill("#an-body", "La politique est dans l'onglet Docs. Merci d'en accuser réception d'ici vendredi.")
    page.locator("fieldset", has_text="Cliniques").get_by_label("Gatineau").check()
    page.get_by_role("button", name="Envoyer l'annonce").click()
    page.wait_for_timeout(1200)
    sent_text = page.locator(".notice").first.inner_text()
    ok("announcement sent to the Gatineau staff", "Annonce envoyée à" in sent_text, sent_text)
    ann = sql("select id from public.announcements where title = 'Nouvelle politique de vacances'")[0]["id"]
    rec = {r["first_name"] for r in sql("select p.first_name from public.announcement_recipients r join public.persons p on p.id = r.person_id where r.announcement_id = $1", [ann])}
    ok("recipients: Gatineau people only", "Marie" in rec and "Luc" in rec and "Omar" not in rec, rec)
    ok("Marie pushed", pushes("Marie", "announcement") == [{"title": "Annonce : Nouvelle politique de vacances", "body": "La politique est dans l'onglet Docs. Merci d'en accuser réception d'ici vendredi."}])
    mine = rpc(tok["Marie"], "my_announcements", {})[1]
    ok("Marie's app downloads it (delivered)", mine and mine[0]["require_ack"] and mine[0]["author"] == "Tony Hajj")
    rpc(tok["Marie"], "read_announcement", {"p_announcement_id": ann})
    rpc(tok["Marie"], "acknowledge_announcement", {"p_announcement_id": ann})
    rpc(tok["Luc"], "chat_badge", {})  # Luc's app synced (delivered) but he hasn't opened it
    page.reload()
    page.wait_for_timeout(1200)
    page.get_by_role("tab", name="Annonces").click()
    page.wait_for_timeout(800)
    card = page.locator("article", has_text="Nouvelle politique de vacances")
    counts = card.inner_text()
    ok("counts: delivered 2, read 1, acknowledged 1", "2 reçues · 1 lues · 1 accusés de réception" in counts, counts.replace("\n", " | ")[:200])
    card.get_by_role("button", name="Détails").click()
    page.wait_for_timeout(800)
    rows = {r.locator("td").first.inner_text(): [c.inner_text() for c in r.locator("td").all()] for r in card.locator("tbody tr").all()}
    ok("Marie: delivered, read, acknowledged", all(v != "—" for v in rows["Marie Tremblay"][2:5]), rows["Marie Tremblay"])
    ok("Luc: delivered, not read, not acknowledged", rows["Luc Martin"][2] != "—" and rows["Luc Martin"][3] == "—" and rows["Luc Martin"][4] == "—", rows["Luc Martin"])
    with page.expect_download() as dl:
        card.get_by_role("button", name="Exporter (Excel)").click()
    path = f"{OUT}/annonce.xlsx"
    dl.value.save_as(path)
    header = [c.value for c in next(openpyxl.load_workbook(path).active.iter_rows())]
    ok("Excel export of the statuses", header == ["Employé", "Notification envoyée", "Reçue par l'app", "Lue", "Réception confirmée"], header)
    ok("employees can't send announcements", rpc(tok["Marie"], "send_announcement", {"p_title": "x", "p_body": "x", "p_company_ids": None, "p_location_ids": None, "p_job_role_ids": None, "p_person_ids": None, "p_require_ack": False})[1]["reason"] == "forbidden")
    page.screenshot(path=f"{OUT}/62-announcements.png", full_page=True)

    # ---- English
    page.locator(".lang-toggle button, button", has_text="EN").first.click()
    page.wait_for_timeout(600)
    ok("English page", page.get_by_role("tab", name="Announcements").count() == 1)
    w.report()
    b.close()

failed = [c for c in checks if not c[1]]
print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
for c in failed:
    print("  FAILED:", c[0])
