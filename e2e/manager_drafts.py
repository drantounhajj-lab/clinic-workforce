"""Fresh local stack only. Suggested assignments (preview, cancel, save as draft), contact privacy, payroll file and lock."""
from helpers import session, rpc, rest, sql, login, wk, APP
from playwright.sync_api import sync_playwright
import os

token=session("owner@example.com")["access_token"]
a=rpc(token,"create_account",dict(p_account_name="Pilot",p_first_name="Test",p_last_name="Owner"))[1]["account_id"]
def insert(table,fields,values):
    return sql(f"insert into public.{table}(account_id,{fields}) values($1,"+",".join(f"${i+2}" for i in range(len(values)))+") returning id",[a,*values])[0]["id"]
co=insert("companies","legal_name",["Clinic"])
loc=insert("locations","company_id,name,province",[co,"Gatineau","QC"])
role=insert("job_roles","name_fr,name_en",["Accueil","Reception"])
person=insert("persons","first_name,last_name,email,phone",["Alex","Test","alex@example.com","555-0100"])
emp=insert("employments","company_id,person_id,job_role_id",[co,person,role])
sql("insert into public.employment_locations(employment_id,location_id) values($1,$2)",[emp,loc])
mon=wk("2026-11-30")
insert("availability_rules","person_id,weekday,start_time,end_time,status",[person,0,"08:00","16:00","approved"])
week=insert("schedule_weeks","location_id,week_start",[loc,mon])
sid=insert("shifts","location_id,week_start,job_role_id,starts_at,ends_at",[loc,mon,role,mon+" 09:00 America/Toronto",mon+" 13:00 America/Toronto"])
employee=session("alex@example.com")["access_token"]
assert rest(employee,"GET","/persons?select=email,phone")[1]==[dict(email="alex@example.com",phone="555-0100")]
assert rpc(employee,"staff_directory",{})[1][0]["id"]==person
print("PASS private REST projection")
def owner(): return sql("select employment_id from public.shifts where id=$1",[sid])[0]["employment_id"]
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get("CHROME","/usr/bin/google-chrome"))
    page=browser.new_page(locale="fr-CA")
    page.set_default_timeout(8000)
    page.route("https://fonts.googleapis.com/**",lambda r:r.fulfill(status=200,body="",content_type="text/css"))
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    try:
        login(page,"owner@example.com")
        page.wait_for_selector("nav a")
        page.goto(APP+"/#schedule")
        for _ in range(2):
            page.get_by_role("button",name="Semaine suivante").click()
            page.wait_for_timeout(400)
        suggest=page.get_by_role("button",name="Proposer les affectations")
        suggest.click()
        page.get_by_text("Affectations proposées · 1/1").wait_for()
        assert owner() is None
        page.get_by_role("button",name="Annuler",exact=True).click()
        assert owner() is None
        print("PASS preview and cancel leave database unchanged")
        suggest.click()
        page.get_by_role("button",name="Enregistrer le brouillon").click()
        page.get_by_text("Brouillon enregistré.",exact=False).wait_for()
        assert owner()==emp and sql("select status from public.schedule_weeks where id=$1",[week])[0]["status"]=="draft"
        print("PASS approved assignment remains a draft")
        # A closed period with one eight-hour day.
        period=sql("select (date '2026-01-04'+14*floor((current_date-date '2026-01-04')/14.0)::int-14)::text start")[0]["start"]
        for kind,hour in [("in","08:00"),("out","16:00")]:
            insert("punches","person_id,employment_id,location_id,kind,occurred_at,method",[person,emp,loc,kind,period+" "+hour+" America/Toronto","manual"])
        page.on("dialog",lambda d:d.accept())
        page.goto(APP+"/#timesheets")
        page.select_option("#ts-period",period)
        page.get_by_text("Alex Test",exact=True).first.wait_for()
        page.get_by_role("button",name="Approuver toutes celles sans problème").click()
        page.get_by_text("Approuvé ✓",exact=True).first.wait_for()
        with page.expect_download() as download:
            page.get_by_role("button",name="Fichier de paie (CSV)").click()
        csv=download.value.path().read_text(encoding="utf-8-sig")
        assert "Alex Test" in csv and "8.00" in csv,csv
        page.get_by_role("button",name="Verrouiller la période").click()
        page.get_by_text("Verrouillée par",exact=False).wait_for()
        assert len(sql("select id from public.leave_ledger where source='accrual' and person_id=$1",[person]))==1
        print("PASS payroll file and locked period with vacation accrued")
        assert not errors,errors
    except Exception:
        print(page.inner_text("body")[:1600],errors)
        raise
    finally:
        browser.close()
