import { useState } from "react";
import { useSession } from "../session";
import { useEscape } from "../useEscape";

/**
 * Ontario ESA Part XI.1: employers with 25 or more employees in Ontario on January 1 need a written
 * electronic monitoring policy before March 1 (whether they monitor, how and when, for what purposes,
 * the date prepared and the dates of changes), given to employees within 30 days.
 * This builds one from what the app actually records, to be reviewed and published as a policy (PDF).
 */

const text = {
  fr: {
    button: "Modèle : politique de surveillance électronique (Ontario)",
    title: "Politique de surveillance électronique",
    intro:
      "Obligatoire pour un employeur qui compte 25 employés ou plus en Ontario au 1er janvier : en place avant le 1er mars, et remise à chaque employé dans les 30 jours (aux nouveaux employés dans les 30 jours de l'embauche). Complétez les parties entre crochets et faites-la vérifier par votre avocat. Elle est publiée comme politique : l'app garde qui l'a ouverte.",
    company: "Entreprise",
    contact: "Personne-ressource pour les questions",
    body: "Texte (modifiable)",
    create: "Publier la politique",
    cancel: "Annuler",
    doc: (company: string, contact: string, date: string) => `POLITIQUE DE SURVEILLANCE ÉLECTRONIQUE
${company}

Date de préparation : ${date}
Modifications : aucune

1. Portée
Cette politique s'applique à tous les employés de ${company} en Ontario, conformément à la partie XI.1 de la Loi de 2000 sur les normes d'emploi.

2. Surveillance électronique
${company} surveille électroniquement ses employés, de la façon décrite ci-dessous.

3. Comment et dans quelles circonstances
- Application de pointage (Clinic Workforce) : quand vous pointez votre arrivée, votre départ ou une pause avec votre téléphone, l'application enregistre l'heure et vérifie votre position (GPS et réseau Wi-Fi de la clinique) à ce moment seulement, pour confirmer que vous êtes à la clinique. Seuls le résultat et la distance calculée sont conservés, pas les coordonnées GPS. Votre position n'est pas suivie entre les pointages. Vous pouvez aussi pointer avec le code QR de la clinique.
- iPad de la clinique : un pointage avec votre NIP personnel enregistre l'heure et l'iPad utilisé.
- Pointages automatiques : si vous oubliez de pointer votre départ ou votre retour de pause, l'application les enregistre à la fin de votre quart ou de votre pause prévue.
- Application : l'application enregistre quand vous ouvrez ou signez un document (avec l'appareil utilisé), lisez une annonce, répondez à un formulaire, un sondage ou un quiz, et vos réponses aux listes de vérification (avec l'heure).
- Logiciels de la clinique (dossiers patients, courriel, ordinateurs) : l'accès se fait avec un compte personnel; les connexions et les modifications aux dossiers patients sont journalisées, comme l'exigent les règles sur les dossiers de santé.
- [Caméras de sécurité : décrire les endroits filmés, si l'enregistrement est continu et si les images sont regardées en direct — ou retirer cette ligne.]
- [Système téléphonique : préciser si les appels sont enregistrés — ou retirer cette ligne.]

4. Fins auxquelles l'information peut être utilisée
Payer les heures travaillées avec exactitude (pauses, temps supplémentaire, jours fériés), préparer les horaires et les remplacements, confirmer la présence, protéger les dossiers patients et respecter nos obligations professionnelles et légales, enquêter sur un incident ou une plainte et, au besoin, gérer le rendement et la discipline.

5. Qui y a accès
Le gestionnaire de votre clinique, le propriétaire et les personnes qui préparent la paie. L'information est conservée le temps nécessaire à la paie et à nos obligations légales.

6. Questions
${contact}

7. Copie
Chaque employé reçoit cette politique dans l'application dans les 30 jours; les nouveaux employés, dans les 30 jours de leur embauche. Toute modification est datée et remise dans les 30 jours.`,
  },
  en: {
    button: "Template: electronic monitoring policy (Ontario)",
    title: "Electronic Monitoring Policy",
    intro:
      "Required for an employer with 25 or more employees in Ontario on January 1: in place before March 1, and given to every employee within 30 days (new employees within 30 days of hire). Fill in the bracketed parts and have it checked by your lawyer. It's published as a policy: the app keeps who opened it.",
    company: "Company",
    contact: "Contact for questions",
    body: "Text (editable)",
    create: "Publish the policy",
    cancel: "Cancel",
    doc: (company: string, contact: string, date: string) => `ELECTRONIC MONITORING POLICY
${company}

Date prepared: ${date}
Changes: none

1. Scope
This policy applies to all employees of ${company} in Ontario, as required by Part XI.1 of the Employment Standards Act, 2000.

2. Electronic monitoring
${company} electronically monitors its employees, as described below.

3. How and in what circumstances
- Time clock app (Clinic Workforce): when you punch in, out or for a break with your phone, the app records the time and checks your location (GPS and the clinic's Wi-Fi network) at that moment only, to confirm you are at the clinic. Only the result and the calculated distance are kept, not the GPS coordinates. Your location is not tracked between punches. You can also punch with the clinic's QR code.
- Clinic iPad: a punch with your personal PIN records the time and the iPad used.
- Automatic punches: if you forget to punch out or back from a break, the app records them at the end of your shift or of your planned break.
- App: the app records when you open or sign a document (with the device used), read an announcement, answer a form, survey or quiz, and your checklist answers (with the time).
- Clinic software (patient records, e-mail, computers): access is through a personal account; sign-ins and changes to patient records are logged, as required for health records.
- [Security cameras: describe the areas filmed, whether recording is continuous and whether footage is watched live — or remove this line.]
- [Phone system: say whether calls are recorded — or remove this line.]

4. Purposes for which information may be used
To pay hours worked accurately (breaks, overtime, statutory holidays), plan schedules and replacements, confirm attendance, protect patient records and meet our professional and legal obligations, investigate an incident or complaint and, when needed, manage performance and discipline.

5. Who has access
Your clinic's manager, the owner and the people who prepare payroll. Information is kept as long as needed for payroll and our legal obligations.

6. Questions
${contact}

7. Copy
Every employee receives this policy in the app within 30 days; new employees within 30 days of hire. Any change is dated and given within 30 days.`,
  },
};

/** The policy as a PDF (opens on any phone or computer; storage serves HTML as plain text). */
export async function policyPdf(title: string, body: string): Promise<Blob> {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "letter" });
  const margin = 56;
  const width = doc.internal.pageSize.getWidth() - margin * 2;
  const bottom = doc.internal.pageSize.getHeight() - margin;
  let y = margin;
  doc.setProperties({ title });
  // The built-in PDF font covers Latin-1 (French accents included); typographic dashes and quotes are simplified
  const plain = (s: string) => s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/\u2022/g, "-").replace(/\u0153/g, "oe");
  const write = (raw: string, size: number, bold: boolean, indent = 0, gap = 4) => {
    const line = plain(raw);
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.setFontSize(size);
    for (const part of doc.splitTextToSize(line, width - indent) as string[]) {
      if (y + size > bottom) {
        doc.addPage();
        y = margin;
      }
      doc.text(part, margin + indent, y + size);
      y += size * 1.35;
    }
    y += gap;
  };
  body.split("\n").forEach((raw, i) => {
    const line = raw.trimEnd();
    if (!line) return void (y += 6);
    if (i === 0) write(line, 16, true, 0, 2);
    else if (/^\d+\.\s/.test(line)) write(line, 12.5, true, 0, 2);
    else if (line.startsWith("- ")) write(`-  ${line.slice(2)}`, 10.5, false, 12, 3);
    else write(line, 10.5, false);
  });
  return doc.output("blob");
}

export function MonitoringPolicyButton({
  onCreate,
}: {
  onCreate: (file: File, fields: { title: string; category: string; description: string; audience: { company_ids: string[]; location_ids: string[]; job_role_ids: string[] } }) => Promise<void>;
}) {
  const { lang, data, managesCompany } = useSession();
  const t = text[lang];
  const companies = (data?.companies ?? []).filter((c) => managesCompany(c.id));
  const ontario = companies.filter((c) => data?.locations.some((l) => l.company_id === c.id && l.province === "ON"));
  const [open, setOpen] = useState(false);
  const [companyId, setCompanyId] = useState("");
  const [contact, setContact] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [edited, setEdited] = useState(false);
  useEscape(open ? () => setOpen(false) : null);
  if (!data || companies.length === 0) return null;

  const today = new Date().toLocaleDateString(lang === "fr" ? "fr-CA" : "en-CA", { day: "numeric", month: "long", year: "numeric" });
  const fill = (id: string, who: string, force = false) => {
    if (edited && !force) return;
    const c = data.companies.find((x) => x.id === id);
    setBody(t.doc(c?.legal_name ?? "", who || "[nom, courriel]", today));
  };
  const start = () => {
    const id = (ontario[0] ?? companies[0]).id;
    const me = `${data.me.first_name} ${data.me.last_name}${data.me.email ? `, ${data.me.email}` : ""}`;
    setCompanyId(id);
    setContact(me);
    setEdited(false);
    fill(id, me, true);
    setOpen(true);
  };

  return (
    <>
      <button type="button" onClick={start}>
        {t.button}
      </button>
      {open && (
        <div className="overlay" onClick={() => setOpen(false)}>
          <form
            className="dialog wide-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t.title}
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              const c = data.companies.find((x) => x.id === companyId);
              const title = `${t.title} — ${c?.legal_name ?? ""}`;
              const file = new File([await policyPdf(title, body)], lang === "fr" ? "politique-surveillance-electronique.pdf" : "electronic-monitoring-policy.pdf", { type: "application/pdf" });
              setBusy(true);
              await onCreate(file, { title, category: "policy", description: t.intro.split(":")[0], audience: { company_ids: [companyId], location_ids: [], job_role_ids: [] } });
              setBusy(false);
              setOpen(false);
            }}
          >
            <h2>{t.title}</h2>
            <p className="muted small">{t.intro}</p>
            <div className="grid2">
              <label className="field" htmlFor="mp-company">
                <span>{t.company}</span>
                <select
                  id="mp-company"
                  value={companyId}
                  onChange={(e) => {
                    setCompanyId(e.target.value);
                    fill(e.target.value, contact);
                  }}
                >
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.legal_name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="mp-contact">
                <span>{t.contact}</span>
                <input id="mp-contact" value={contact} onChange={(e) => setContact(e.target.value)} onBlur={() => fill(companyId, contact)} />
              </label>
            </div>
            <label className="field" htmlFor="mp-body">
              <span>{t.body}</span>
              <textarea
                id="mp-body"
                rows={18}
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  setEdited(true);
                }}
              />
            </label>
            <div className="row">
              <span className="spacer" />
              <button type="button" onClick={() => setOpen(false)}>
                {t.cancel}
              </button>
              <button type="submit" className="primary" disabled={busy || !body.trim()}>
                {t.create}
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}
