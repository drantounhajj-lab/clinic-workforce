"""Phase 4 on the manager page: HR page (employee file, signing proof, approvals, evaluations, checklist,
templates, report, badges), quizzes in Training, the HR permission in roles. Run after manager_chat.py."""
import os
from playwright.sync_api import sync_playwright
from helpers import APP, OUT, Watch, login, rpc, session, sql

person = {r["first_name"]: r["id"] for r in sql("select id, first_name from public.persons")}
acct = sql("select account_id from public.persons where first_name = 'Tony'")[0]["account_id"]
gat = sql("select id from public.locations where name = 'Gatineau'")[0]["id"]
tok = {n: session(f"{n.lower()}@example.com")["access_token"] for n in ["Marie", "Luc", "Omar", "Coco"]}
for n in tok:
    rpc(tok[n], "my_offers", {})  # links each login to its person
checks = []

# Rerunnable: signed records and shared evaluations are locked, so the locks are lifted to clean up
sql("alter table public.person_records disable trigger person_records_lock")
sql("delete from public.person_records")
sql("alter table public.person_records enable trigger person_records_lock")
sql("alter table public.evaluations disable trigger evaluations_lock")
sql("delete from public.evaluations")
sql("alter table public.evaluations enable trigger evaluations_lock")
sql("delete from public.evaluation_templates")
sql("delete from public.onboarding_items")
sql("delete from public.kudos")
sql("delete from public.person_badges")
sql("delete from public.courses where kind = 'quiz'")
sql("delete from public.credentials where name like 'Permis%'")
sql("delete from app.hr_reminders")
sql("delete from storage.objects where name like $1", [f"{acct}/people/%"])

SIG = "M20 80 L60 30 L100 90 L140 40 L180 85"
PDF = os.path.join(OUT, "contrat-test.pdf")
with open(PDF, "wb") as f:
    f.write(b"%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n")


def ok(label, cond, detail=""):
    checks.append((label, bool(cond)))
    print(f"  {'✓' if cond else '✗'} {label}{f': {detail}' if detail else ''}")


def pushes(name, typ):
    return sql("select title, body from app.notifications where person_id = $1 and data->>'type' = $2 order by created_at", [person[name], typ])


with sync_playwright() as p:
    b = p.chromium.launch(executable_path="/usr/bin/google-chrome")
    ctx = b.new_context(locale="fr-CA", viewport={"width": 1440, "height": 950})
    ctx.route("https://fonts.googleapis.com/**", lambda r: r.abort())
    page = ctx.new_page()
    page.on("dialog", lambda d: d.accept())
    w = Watch(page, "hr")
    login(page, "tony@example.com")
    page.wait_for_selector("nav a")
    ok("HR page in the menu", page.locator("nav a", has_text="RH").count() == 1)
    page.goto(f"{APP}/#hr")
    page.wait_for_timeout(1200)

    # ---- Templates and checklist: suggested ones in French
    page.get_by_role("tab", name="Modèles").click()
    page.get_by_role("button", name="Ajouter les modèles suggérés").click()
    page.wait_for_timeout(800)
    page.get_by_role("button", name="Ajouter les éléments suggérés").click()
    page.wait_for_timeout(800)
    ok("2 suggested evaluation templates", sql("select count(*)::int n from public.evaluation_templates")[0]["n"] == 2)
    ok("6 suggested checklist items", sql("select count(*)::int n from public.onboarding_items")[0]["n"] == 6)
    page.screenshot(path=f"{OUT}/70-hr-templates.png", full_page=True)

    # ---- People list, then Marie's file
    page.get_by_role("tab", name="Personnes").click()
    page.wait_for_timeout(800)
    names = page.locator("table tbody tr td:first-child strong").all_inner_texts()
    ok("people in the HR scope", {"Marie Tremblay", "Luc Martin", "Omar Haddad"} <= set(names), names)
    ok("not your own file", "Tony Hajj" not in names)
    page.locator("tr", has_text="Marie Tremblay").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(800)

    # Contract to sign
    page.get_by_role("button", name="Ajouter au dossier").click()
    page.get_by_label("Titre").fill("Contrat de travail 2027")
    page.get_by_label("Fichier").set_input_files(PDF)
    ok("a contract asks for a signature by default", page.get_by_label("L'employé doit signer").is_checked())
    page.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(1200)
    ok("contract waiting for signature", page.locator("article", has_text="Contrat de travail 2027").locator(".pill", has_text="en attente de signature").count() == 1)
    ok("Marie notified: document to sign", pushes("Marie", "hr_record")[-1:] == [{"title": "Document à signer", "body": "Contrat de travail 2027"}], pushes("Marie", "hr_record"))
    # Private note
    page.get_by_role("button", name="Ajouter au dossier").click()
    page.get_by_label("Type").select_option("note")
    page.get_by_label("Titre").fill("Rencontre de suivi")
    page.get_by_label("Détails").fill("Discuté des retards du lundi.")
    page.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(1000)
    ok("private note is managers only", page.locator("article", has_text="Rencontre de suivi").locator(".pill", has_text="gestionnaires seulement").count() == 1)
    mine = rpc(tok["Marie"], "my_records", {})[1]
    ok("Marie sees the contract, never the note", [r["title"] for r in mine] == ["Contrat de travail 2027"], [r["title"] for r in mine])
    ok("a coworker can't open Marie's file", rpc(tok["Coco"], "add_person_record", {"p_person_id": person["Marie"], "p_category": "note", "p_title": "x", "p_body": "y"})[1]["ok"] is False)

    # Marie signs on her phone
    res = rpc(tok["Marie"], "sign_person_record", {"p_id": mine[0]["id"], "p_name": "Marie Tremblay", "p_signature": SIG, "p_device": "ios 18.2"})[1]
    ok("Marie signs", res.get("ok") is True, res)
    page.reload()
    page.wait_for_timeout(1000)
    page.locator("tr", has_text="Marie Tremblay").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(1000)
    card = page.locator("article", has_text="Contrat de travail 2027")
    ok("signed date shown", card.locator(".pill", has_text="signé le").count() == 1)
    card.get_by_role("button", name="Preuve de signature").click()
    page.wait_for_timeout(400)
    ok("signature proof: drawing, name, device", card.locator("svg.signature path").count() == 1 and "Marie Tremblay" in card.inner_text() and "ios 18.2" in card.inner_text())
    ok("fingerprint matches the file sent", "correspond au fichier envoyé" in card.inner_text())
    ok("no Edit or Delete on a signed record", card.get_by_role("button", name="Supprimer").count() == 0 and card.get_by_role("button", name="Modifier").count() == 0)
    page.screenshot(path=f"{OUT}/71-hr-file.png", full_page=True)

    # Marie adds a renewed licence; it goes to approval
    lic = f"{acct}/people/{person['Marie']}/permis-2028.jpg"
    sql("insert into storage.objects (bucket_id, name) values ('workforce', $1)", [lic])
    sub = rpc(tok["Marie"], "submit_my_record", {"p_category": "licence", "p_title": "Permis OPPQ 2028", "p_storage_path": lic, "p_file_name": "permis.jpg", "p_expires_on": "2028-03-31"})[1]
    ok("Marie sends her licence", sub.get("ok") is True, sub)
    page.goto(f"{APP}/#schedule")
    page.goto(f"{APP}/#hr")
    page.wait_for_timeout(1500)
    ok("HR menu shows 1 to review", page.locator("nav a", has_text="RH").locator(".badge").inner_text() == "1")
    page.get_by_role("tab", name="À approuver").click()
    page.wait_for_timeout(800)
    page.locator(".subcard", has_text="Permis OPPQ 2028").get_by_role("button", name="Approuver").click()
    page.wait_for_timeout(1000)
    ok("approved licence becomes a credential", sql("select expires_on::text d from public.credentials where person_id = $1 and name = 'Permis OPPQ 2028'", [person["Marie"]]) == [{"d": "2028-03-31"}])
    ok("Marie notified: approved", pushes("Marie", "hr_record")[-1]["title"] == "Document approuvé")

    # ---- Evaluation: draft, self-evaluation, share, read
    page.get_by_role("tab", name="Personnes").click()
    page.wait_for_timeout(600)
    page.locator("tr", has_text="Marie Tremblay").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(600)
    page.get_by_role("tab", name="Évaluations").click()
    page.wait_for_timeout(600)
    page.get_by_role("button", name="Nouvelle évaluation").click()
    page.get_by_label("Modèle").select_option(label="Fin de probation (3 mois)")
    page.get_by_role("button", name="Commencer").click()
    page.wait_for_timeout(1000)
    crit = page.locator(".criterion")
    ok("6 criteria to rate", crit.count() == 6, crit.count())
    for i, stars in enumerate([4, 5, 4, 5, 3]):
        crit.nth(i).get_by_role("button", name=f"{stars}/5").click()
    crit.nth(5).get_by_role("button", name="S. O.").click()
    crit.nth(4).get_by_placeholder("Commentaire").fill("Aide souvent ses collègues, à encourager.")
    page.get_by_role("button", name="+ Ajouter un objectif").click()
    page.get_by_label("Objectifs pour la prochaine période").fill("Moins d'un trou par semaine dans l'horaire")
    page.get_by_label("Points forts").fill("Écoute des patients")
    page.get_by_role("button", name="Enregistrer le brouillon").click()
    page.wait_for_timeout(800)
    ok("average 4.2 shown", "Moyenne 4.2/5" in page.locator(".evaluation").inner_text())
    ok("Marie doesn't see the draft", rpc(tok["Marie"], "my_evaluations", {})[1] == [])
    page.get_by_role("button", name="Demander une auto-évaluation").click()
    page.wait_for_timeout(800)
    ev = rpc(tok["Marie"], "my_evaluations", {})[1][0]
    ok("self-evaluation: criteria only, no manager ratings", ev["status"] == "self_review" and ev["scores"] is None and len(ev["criteria"]) == 6)
    scores = {c["id"]: {"rating": 5} for c in ev["criteria"]}
    ok("Marie sends her self-evaluation", rpc(tok["Marie"], "submit_self_evaluation", {"p_id": ev["id"], "p_scores": scores, "p_comment": "Je me sens à l'aise."})[1]["ok"] is True)
    page.get_by_role("button", name="← Évaluations").click()
    page.wait_for_timeout(500)
    page.locator("article", has_text="Fin de probation").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(800)
    ok("self ratings shown next to the manager's", page.locator(".criterion", has_text="Employé : 5/5").count() == 6)
    page.screenshot(path=f"{OUT}/72-hr-evaluation.png", full_page=True)
    page.get_by_role("button", name="Partager avec l'employé").click()
    page.wait_for_timeout(1000)
    ok("shared: locked", sql("select status from public.evaluations where id = $1", [ev["id"]]) == [{"status": "shared"}])
    ack = rpc(tok["Marie"], "acknowledge_evaluation", {"p_id": ev["id"], "p_comment": "Merci, d'accord avec l'objectif."})[1]
    ok("Marie confirms she read it", ack.get("ok") is True, ack)
    page.locator("article", has_text="Fin de probation").get_by_role("button", name="Ouvrir").click()
    page.wait_for_timeout(800)
    txt = page.locator(".evaluation").inner_text()
    ok("read, with her comment; no more editing", "Lue par l'employé" in txt and "Merci, d'accord avec l'objectif." in txt and page.get_by_role("button", name="Enregistrer le brouillon").count() == 0)
    page.get_by_label("Ajouter une note").fill("Correction : la période commence le 1er sept.")
    page.get_by_role("button", name="Ajout").click()
    page.wait_for_timeout(800)
    ok("addendum added", page.locator(".evaluation", has_text="Correction : la période").count() == 1)

    # ---- Checklist
    page.get_by_role("button", name="← Évaluations").click()
    page.get_by_role("tab", name="Liste d'embauche").click()
    page.wait_for_timeout(800)
    ok("contract item done from the file", page.locator("label.check", has_text="Contrat de travail signé").locator("input").is_checked())
    ok("licence item done from the file", page.locator("label.check", has_text="Permis professionnel").locator("input").is_checked())
    page.locator("label.check", has_text="dépôt direct").locator("input").check()
    page.wait_for_timeout(800)
    ok("checked by hand", "coché à la main" in page.locator("label.check", has_text="dépôt direct").inner_text())

    # ---- Report and expiring
    page.get_by_role("button", name="← Toutes les personnes").click()
    page.get_by_role("tab", name="Rapport").click()
    page.wait_for_timeout(800)
    ok("report: Gatineau column with averages", page.locator("th", has_text="Gatineau").count() == 1 and page.locator("td.num", has_text="4.0 (1)").count() >= 1)
    sql("insert into public.credentials (account_id, person_id, name, expires_on) values ($1, $2, 'RCR', current_date + 20)", [acct, person["Luc"]])
    page.get_by_role("tab", name="Expirations").click()
    page.wait_for_timeout(800)
    ok("expiring list", page.locator("tr", has_text="Luc Martin").filter(has_text="RCR").count() == 1)
    sql("delete from public.credentials where person_id = $1 and name = 'RCR'", [person["Luc"]])

    # ---- Quizzes in Training: question types, random draw, results
    page.goto(f"{APP}/#team")
    page.wait_for_timeout(800)
    page.get_by_role("tab", name="Formation").click()
    page.get_by_role("button", name="Nouveau quiz").click()
    page.get_by_label("Titre").fill("Stérilisation 2027")
    q = page.locator(".question-row").first
    q.get_by_label("1. Question").fill("Durée minimale à 134 °C ?")
    q.get_by_role("textbox", name="Réponses (une par ligne)").fill("1 min\n3 min\n30 min")
    q.get_by_label("Bonne réponse (numéro)").fill("2")
    q.get_by_label("Pourquoi (montré après la réponse)").fill("Protocole P-12")
    page.get_by_role("button", name="+ Ajouter une question").click()
    q2 = page.locator(".question-row").nth(1)
    q2.get_by_label("2. Question").fill("On réutilise les limes jetables ?")
    q2.get_by_label("Type de question").select_option("truefalse")
    q2.get_by_label("Bonne réponse (numéro)").select_option(label="Faux")
    page.get_by_label("Ouvert à tous dans ce public, sans assignation").check()
    page.locator("fieldset", has_text="Cliniques").get_by_label("Gatineau").check()
    page.get_by_label("À refaire tous les (mois, vide = jamais)").fill("12")
    page.get_by_role("button", name="Enregistrer").click()
    page.wait_for_timeout(1200)
    quiz = sql("select id, quiz from public.courses where title = 'Stérilisation 2027'")
    ok("quiz saved with types and explanations", quiz and quiz[0]["quiz"][1]["type"] == "truefalse" and quiz[0]["quiz"][1]["answer"] == 1 and quiz[0]["quiz"][0]["explanation"] == "Protocole P-12", quiz and quiz[0]["quiz"])
    qid = quiz[0]["id"]
    ok("open to Gatineau: Marie sees it, Omar doesn't", any(c["id"] == qid for c in rpc(tok["Marie"], "my_courses", {})[1]) and not any(c["id"] == qid for c in rpc(tok["Omar"], "my_courses", {})[1]))
    st = rpc(tok["Marie"], "start_quiz", {"p_course_id": qid})[1]
    right = {x["id"]: [x["answer"]] for x in quiz[0]["quiz"]}
    for x in st["questions"]:
        a = rpc(tok["Marie"], "answer_quiz", {"p_attempt_id": st["attempt_id"], "p_question_id": x["id"], "p_answer": right[x["id"]]})[1]
        ok(f"answer marked right away ({x['question'][:20]})", a["correct"] is True)
    fin = rpc(tok["Marie"], "finish_quiz", {"p_attempt_id": st["attempt_id"]})[1]
    ok("Marie passes 100%", fin.get("score") == 100 and fin.get("passed") is True, fin)
    page.reload()
    page.wait_for_timeout(800)
    page.get_by_role("tab", name="Formation").click()
    page.locator("article", has_text="Stérilisation 2027").get_by_role("button", name="Résultats").click()
    page.wait_for_timeout(800)
    ok("results: Marie 100 %", page.locator("article", has_text="Stérilisation 2027").locator("tr", has_text="Marie Tremblay").filter(has_text="100 %").count() == 1)
    page.screenshot(path=f"{OUT}/73-training-quiz.png", full_page=True)

    # ---- An employee's quiz goes to approval
    mq = rpc(tok["Marie"], "save_my_quiz", {"p_id": None, "p_title": "Coupe d'ongle", "p_description": None, "p_questions": [{"type": "single", "question": "Angle de coupe ?", "choices": ["Droit", "Arrondi"], "answer": 0, "explanation": "Évite l'incarnation"}]})[1]
    ok("Marie writes a quiz", mq.get("ok") is True, mq)
    ok("coworkers don't see it yet", not any(c["id"] == mq["id"] for c in rpc(tok["Coco"], "my_courses", {})[1]))
    page.goto(f"{APP}/#hr")
    page.wait_for_timeout(1000)
    page.get_by_role("tab", name="À approuver").click()
    page.wait_for_timeout(800)
    sub = page.locator(".subcard", has_text="Coupe d'ongle")
    ok("quiz to review shows the right answer", sub.locator("li.ok-text", has_text="Droit").count() == 1)
    sub.get_by_role("button", name="Approuver").click()
    page.wait_for_timeout(1000)
    ok("approved: coworkers at her clinic see it", any(c["id"] == mq["id"] for c in rpc(tok["Coco"], "my_courses", {})[1]))
    ok("Marie notified: quiz published", pushes("Marie", "quiz")[-1]["title"] == "Quiz publié")

    # ---- Recognition and badges
    k = rpc(tok["Coco"], "give_kudos", {"p_to": person["Marie"], "p_kind": "great_help", "p_note": "Merci pour samedi"})[1]
    ok("Coco recognizes Marie", k.get("ok") is True, k)
    ok("Omar (other clinic) can't", rpc(tok["Omar"], "give_kudos", {"p_to": person["Marie"], "p_kind": "great_help"})[1]["ok"] is False)
    page.get_by_role("tab", name="Badges").click()
    page.wait_for_timeout(1000)
    badges_txt = page.locator("main").inner_text()
    ok("team badges list Marie's quiz badges", "Marie Tremblay" in badges_txt and "Premier quiz" in badges_txt and "Score parfait" in badges_txt)
    page.screenshot(path=f"{OUT}/74-hr-badges.png", full_page=True)

    # ---- HR permission in custom roles
    page.goto(f"{APP}/#roles")
    page.wait_for_timeout(1000)
    ok("HR permission offered for custom roles", page.get_by_text("Dossiers RH : documents, évaluations, discipline et notes").count() >= 1)

    # ---- English
    page.goto(f"{APP}/#hr")
    page.wait_for_timeout(800)
    page.locator("button", has_text="EN").first.click()
    page.wait_for_timeout(600)
    ok("English HR page", page.get_by_role("tab", name="Evaluations due").count() == 1 and page.locator("nav a", has_text="HR").count() >= 1)
    w.report()
    b.close()

failed = [c for c in checks if not c[1]]
print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed")
for c in failed:
    print("  FAILED:", c[0])
