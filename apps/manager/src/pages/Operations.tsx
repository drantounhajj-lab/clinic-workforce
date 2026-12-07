import { Fragment, useCallback, useEffect, useState } from "react";
import { formatDate, friendly } from "../i18n";
import { personName, useSession } from "../session";
import { must, supabase } from "../supabase";
import { useEscape } from "../useEscape";

const en = {
  tabs: { today: "Today", lists: "Checklists", log: "Log book", requests: "Office requests", events: "Events", feedback: "Shift feedback" },
  date: "Day",
  clinic: "Clinic",
  allClinics: "All my clinics",
  noLists: "No checklists yet. Create one in the Checklists tab.",
  done: (who: string, time: string) => `Done by ${who} at ${time}`,
  notDone: "Not done",
  late: "Late",
  inProgress: "Started",
  entries: (n: number) => `${n} entr${n === 1 ? "y" : "ies"}`,
  flagged: "Problem",
  notToday: "Not scheduled this day",
  dueAt: (t: string) => `due ${t}`,
  anytime: "any time",
  // editor
  newList: "New checklist",
  edit: "Edit",
  name: "Name",
  kind: "Type",
  kinds: { opening: "Opening", closing: "Closing", cleaning: "Cleaning", sterilization: "Sterilization log", other: "Other" } as Record<string, string>,
  weekdays: "Days",
  days: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
  dueTime: "Due by (empty = any time)",
  repeatable: "Log: several entries a day (e.g. one per autoclave cycle)",
  positions: "Positions (none = everyone working there)",
  items: "Items",
  label: "Item",
  type: "Answer",
  types: { check: "Checkbox", yesno: "Yes / No (No = alert)", number: "Number", text: "Text" } as Record<string, string>,
  unit: "Unit",
  min: "Min",
  max: "Max",
  required: "Required",
  addItem: "Add an item",
  remove: "Remove",
  up: "Move up",
  save: "Save",
  cancel: "Cancel",
  active: "Active",
  archive: "Archive",
  templates: "Start from",
  blank: "Blank",
  rangeHint: "A number outside min–max, or a No, alerts the clinic's managers.",
  // log book
  newEntry: "New entry",
  category: "Category",
  categories: { equipment: "Equipment", patient: "Patient", incident: "Incident", staff: "Staff", supplies: "Supplies", other: "Other" } as Record<string, string>,
  text: "What happened",
  add: "Add",
  resolve: "Mark resolved",
  resolved: (who: string, when: string) => `Resolved by ${who} on ${when}`,
  followUp: "Follow-up (optional)",
  open: "Open",
  noEntries: "Nothing in the log for this period.",
  showResolved: "Show resolved",
  // office requests
  reqCategories: { equipment: "Broken equipment", supplies: "Supplies", orthotics: "Orthotic material", it: "Computer / phone", facility: "Building", hr: "HR / pay", other: "Other" } as Record<string, string>,
  statuses: { open: "Open", in_progress: "In progress", done: "Done", cancelled: "Cancelled" } as Record<string, string>,
  urgencies: { low: "Low", normal: "Normal", high: "Urgent" } as Record<string, string>,
  from: "From",
  take: "I'll take it",
  markDone: "Done",
  reopen: "Reopen",
  comment: "Comment",
  send: "Send",
  showClosed: "Show closed",
  noRequests: "No requests.",
  assigned: (n: string) => `Taken by ${n}`,
  routes: "Who receives each kind of request",
  routesHint: "Without a choice, requests go to the clinic's managers (HR requests: the people who handle the employee's file).",
  everyClinic: "Every clinic",
  addRoute: "Add",
  person: "Person",
  // events
  newEvent: "New event",
  title: "Title",
  description: "Description",
  place: "Place",
  starts: "Starts",
  ends: "Ends",
  invite: "Invite",
  rsvp: "Ask for an answer",
  cancelEvent: "Cancel the event",
  responses: { yes: "Going", maybe: "Maybe", no: "Not going", none: "No answer" } as Record<string, string>,
  attended: "Came",
  noEvents: "No upcoming events.",
  invited: (n: number) => `${n} invited`,
  // feedback
  avg: "Average",
  answers: (n: number) => `${n} answer${n === 1 ? "" : "s"}`,
  anonymousName: "Anonymous",
  feedbackTags: { busy: "Very busy", understaffed: "Not enough staff", late_patients: "Patients late", equipment: "Equipment problem", difficult_patient: "Difficult patient", great_team: "Great team", learned: "Learned something", calm: "Calm" } as Record<string, string>,
  last30: "Last 30 days",
  feedbackHint: "Staff rate their shift from 1 to 5 after punching out. A 1 alerts the clinic's managers; three low ratings in a row alert HR.",
  byWeek: "By week",
  topReasons: "Most given reasons",
  feedbackOn: "Ask staff after each shift",
};
const fr: typeof en = {
  tabs: { today: "Aujourd'hui", lists: "Listes", log: "Registre", requests: "Demandes au bureau", events: "Événements", feedback: "Retour sur les quarts" },
  date: "Jour",
  clinic: "Clinique",
  allClinics: "Toutes mes cliniques",
  noLists: "Aucune liste. Créez-en une dans l'onglet Listes.",
  done: (who, time) => `Faite par ${who} à ${time}`,
  notDone: "Pas faite",
  late: "En retard",
  inProgress: "Commencée",
  entries: (n) => `${n} entrée${n > 1 ? "s" : ""}`,
  flagged: "Problème",
  notToday: "Pas prévue ce jour-là",
  dueAt: (t) => `pour ${t}`,
  anytime: "n'importe quand",
  newList: "Nouvelle liste",
  edit: "Modifier",
  name: "Nom",
  kind: "Type",
  kinds: { opening: "Ouverture", closing: "Fermeture", cleaning: "Nettoyage", sterilization: "Registre de stérilisation", other: "Autre" },
  weekdays: "Jours",
  days: ["lun", "mar", "mer", "jeu", "ven", "sam", "dim"],
  dueTime: "À faire avant (vide = n'importe quand)",
  repeatable: "Registre : plusieurs entrées par jour (ex. une par cycle d'autoclave)",
  positions: "Postes (aucun = tous ceux qui travaillent là)",
  items: "Éléments",
  label: "Élément",
  type: "Réponse",
  types: { check: "Case à cocher", yesno: "Oui / Non (Non = alerte)", number: "Nombre", text: "Texte" },
  unit: "Unité",
  min: "Min",
  max: "Max",
  required: "Obligatoire",
  addItem: "Ajouter un élément",
  remove: "Retirer",
  up: "Monter",
  save: "Enregistrer",
  cancel: "Annuler",
  active: "Active",
  archive: "Archiver",
  templates: "Partir de",
  blank: "Vide",
  rangeHint: "Un nombre hors min–max, ou un Non, alerte les gestionnaires de la clinique.",
  newEntry: "Nouvelle entrée",
  category: "Catégorie",
  categories: { equipment: "Équipement", patient: "Patient", incident: "Incident", staff: "Personnel", supplies: "Fournitures", other: "Autre" },
  text: "Ce qui s'est passé",
  add: "Ajouter",
  resolve: "Marquer réglé",
  resolved: (who, when) => `Réglé par ${who} le ${when}`,
  followUp: "Suivi (facultatif)",
  open: "Ouvert",
  noEntries: "Rien au registre pour cette période.",
  showResolved: "Voir les entrées réglées",
  reqCategories: { equipment: "Équipement brisé", supplies: "Fournitures", orthotics: "Matériel d'orthèses", it: "Ordinateur / téléphone", facility: "Bâtiment", hr: "RH / paie", other: "Autre" },
  statuses: { open: "Ouverte", in_progress: "En cours", done: "Réglée", cancelled: "Annulée" },
  urgencies: { low: "Faible", normal: "Normale", high: "Urgente" },
  from: "De",
  take: "Je m'en occupe",
  markDone: "Réglée",
  reopen: "Rouvrir",
  comment: "Commentaire",
  send: "Envoyer",
  showClosed: "Voir les demandes fermées",
  noRequests: "Aucune demande.",
  assigned: (n) => `Prise par ${n}`,
  routes: "Qui reçoit chaque type de demande",
  routesHint: "Sans choix, les demandes vont aux gestionnaires de la clinique (demandes RH : les personnes qui gèrent le dossier de l'employé).",
  everyClinic: "Toutes les cliniques",
  addRoute: "Ajouter",
  person: "Personne",
  newEvent: "Nouvel événement",
  title: "Titre",
  description: "Description",
  place: "Lieu",
  starts: "Début",
  ends: "Fin",
  invite: "Inviter",
  rsvp: "Demander une réponse",
  cancelEvent: "Annuler l'événement",
  responses: { yes: "Présent", maybe: "Peut-être", no: "Absent", none: "Pas de réponse" },
  attended: "Venu",
  noEvents: "Aucun événement à venir.",
  invited: (n) => `${n} invité${n > 1 ? "s" : ""}`,
  avg: "Moyenne",
  answers: (n) => `${n} réponse${n > 1 ? "s" : ""}`,
  anonymousName: "Anonyme",
  feedbackTags: { busy: "Très occupé", understaffed: "Pas assez de personnel", late_patients: "Patients en retard", equipment: "Problème d'équipement", difficult_patient: "Patient difficile", great_team: "Belle équipe", learned: "Appris quelque chose", calm: "Calme" },
  last30: "30 derniers jours",
  feedbackHint: "Le personnel note son quart de 1 à 5 après avoir pointé son départ. Un 1 alerte les gestionnaires de la clinique; trois notes basses de suite alertent les RH.",
  byWeek: "Par semaine",
  topReasons: "Raisons les plus données",
  feedbackOn: "Demander au personnel après chaque quart",
};
type T = typeof en;

interface Item {
  id: string;
  label: string;
  type: "check" | "yesno" | "number" | "text";
  unit?: string;
  min?: number | null;
  max?: number | null;
  required: boolean;
}
interface TaskList {
  id: string;
  location_id: string;
  name: string;
  kind: string;
  weekdays: number[];
  due_time: string | null;
  repeatable: boolean;
  job_role_ids: string[];
  items: Item[];
  active: boolean;
}
interface Run {
  id: string;
  seq: number;
  answers: Record<string, { v: string; by: string; at: string }>;
  flagged: boolean;
  completed_at: string | null;
  completed_by: string | null;
  started_by: string | null;
}
interface OverviewList {
  id: string;
  location_id: string;
  name: string;
  kind: string;
  due_time: string | null;
  repeatable: boolean;
  items: Item[];
  scheduled: boolean;
  runs: Run[];
}
interface LogEntry {
  id: string;
  location_id: string;
  date: string;
  category: string;
  body: string;
  author_id: string | null;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
  follow_up: string | null;
}

const newId = () => Math.random().toString(36).slice(2, 10);

function templates(lang: "fr" | "en"): Record<string, { name: string; kind: string; due: string; repeatable: boolean; items: Omit<Item, "id">[] }> {
  const f = lang === "fr";
  return {
    opening: {
      name: f ? "Ouverture" : "Opening",
      kind: "opening",
      due: "08:30",
      repeatable: false,
      items: [
        { label: f ? "Alarme désactivée, lumières et ordinateurs ouverts" : "Alarm off, lights and computers on", type: "check", required: true },
        { label: f ? "Salles de traitement prêtes (papier, désinfectant)" : "Treatment rooms ready (paper, disinfectant)", type: "check", required: true },
        { label: f ? "Température du réfrigérateur à médicaments" : "Medication fridge temperature", type: "number", unit: "°C", min: 2, max: 8, required: true },
        { label: f ? "Agenda du jour vérifié, trous signalés" : "Today's schedule checked, gaps reported", type: "check", required: true },
      ],
    },
    closing: {
      name: f ? "Fermeture" : "Closing",
      kind: "closing",
      due: "18:30",
      repeatable: false,
      items: [
        { label: f ? "Instruments sales tous traités" : "All dirty instruments processed", type: "check", required: true },
        { label: f ? "Surfaces désinfectées" : "Surfaces disinfected", type: "check", required: true },
        { label: f ? "Caisse fermée et rapprochée" : "Cash closed and balanced", type: "check", required: true },
        { label: f ? "Portes verrouillées, alarme activée" : "Doors locked, alarm on", type: "check", required: true },
      ],
    },
    sterilization: {
      name: f ? "Registre de l'autoclave" : "Autoclave log",
      kind: "sterilization",
      due: "",
      repeatable: true,
      items: [
        { label: f ? "Numéro de cycle" : "Cycle number", type: "number", required: true },
        { label: f ? "Contenu de la charge" : "Load contents", type: "text", required: true },
        { label: f ? "Température atteinte" : "Temperature reached", type: "number", unit: "°C", min: 121, required: true },
        { label: f ? "Durée du plateau" : "Hold time", type: "number", unit: "min", min: 3, required: true },
        { label: f ? "Indicateur chimique conforme" : "Chemical indicator passed", type: "yesno", required: true },
        { label: f ? "Indicateur biologique (si fait)" : "Biological indicator (if done)", type: "yesno", required: false },
      ],
    },
  };
}

export function Operations() {
  const { lang } = useSession();
  const t = lang === "fr" ? fr : en;
  const [tab, setTab] = useState<"today" | "lists" | "log" | "requests" | "events" | "feedback">("today");
  return (
    <div className="stack-lg">
      <div className="segmented wrap" role="tablist">
        {(["today", "lists", "log", "requests", "events", "feedback"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {t.tabs[k]}
          </button>
        ))}
      </div>
      {tab === "today" && <Today t={t} />}
      {tab === "lists" && <Lists t={t} />}
      {tab === "log" && <LogBook t={t} />}
      {tab === "requests" && <OfficeRequests t={t} />}
      {tab === "events" && <EventsAdmin t={t} />}
      {tab === "feedback" && <Feedback t={t} />}
    </div>
  );
}

function Today({ t }: { t: T }) {
  const { t: base, lang, data } = useSession();
  const [date, setDate] = useState(() => new Date().toLocaleDateString("en-CA"));
  const [lists, setLists] = useState<OverviewList[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const { data: res, error: err } = await supabase.rpc("task_overview", { p_date: date });
    if (err) setError(friendly(err, base));
    else setLists((res as OverviewList[]) ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const nameOf = (id: string) => data.locations.find((l) => l.id === id)?.name ?? "";
  const hm = (iso: string) => new Date(iso).toLocaleTimeString(lang === "fr" ? "fr-CA" : "en-CA", { hour: "2-digit", minute: "2-digit" });
  const nowHm = new Date().toTimeString().slice(0, 5);
  const isToday = date === new Date().toLocaleDateString("en-CA");
  const byClinic = [...new Set(lists.map((l) => l.location_id))];
  const answer = (it: Item, a?: { v: string }) =>
    !a ? "—" : it.type === "check" ? "✓" : it.type === "yesno" ? (a.v === "yes" ? (lang === "fr" ? "Oui" : "Yes") : lang === "fr" ? "Non" : "No") : `${a.v}${it.unit ? ` ${it.unit}` : ""}`;
  return (
    <>
      <section className="controls card">
        <label className="field" htmlFor="ops-date">
          <span>{t.date}</span>
          <input id="ops-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
      </section>
      {error && <p className="error">{error}</p>}
      {lists.length === 0 && <p className="card muted">{t.noLists}</p>}
      {byClinic.map((loc) => (
        <section key={loc} className="card stack">
          <h2>{nameOf(loc)}</h2>
          <table className="table">
            <tbody>
              {lists
                .filter((l) => l.location_id === loc)
                .map((l) => {
                  const done = l.runs.find((r) => r.completed_at);
                  const late = !l.repeatable && !done && l.scheduled && l.due_time && (!isToday || nowHm > l.due_time.slice(0, 5));
                  const flagged = l.runs.some((r) => r.flagged);
                  return (
                    <Fragment key={l.id}>
                      <tr className={late || flagged ? "warn-row" : ""}>
                        <td>
                          <button type="button" className="link" onClick={() => setOpen(open === l.id ? null : l.id)} aria-expanded={open === l.id}>
                            {l.name}
                          </button>
                          <span className="muted small"> · {t.kinds[l.kind]} · {l.due_time ? t.dueAt(l.due_time.slice(0, 5)) : t.anytime}</span>
                        </td>
                        <td className="small">
                          {!l.scheduled ? (
                            <span className="muted">{t.notToday}</span>
                          ) : l.repeatable ? (
                            t.entries(l.runs.length)
                          ) : done ? (
                            <span className="ok-text">{t.done(done.completed_by ?? "", hm(done.completed_at!))}</span>
                          ) : l.runs.length ? (
                            t.inProgress
                          ) : (
                            <span className={late ? "warn-text" : "muted"}>{late ? t.late : t.notDone}</span>
                          )}
                          {flagged && <strong className="warn-text"> · {t.flagged}</strong>}
                        </td>
                      </tr>
                      {open === l.id && l.runs.length > 0 && (
                        <tr>
                          <td colSpan={2}>
                            <table className="table inner">
                              <thead>
                                <tr>
                                  {l.repeatable && <th>#</th>}
                                  {l.items.map((it) => (
                                    <th key={it.id}>{it.label}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {l.runs.map((r) => (
                                  <tr key={r.id} className={r.flagged ? "warn-row" : ""}>
                                    {l.repeatable && <td>{r.seq}</td>}
                                    {l.items.map((it) => {
                                      const a = r.answers[it.id];
                                      const who = a ? personName(data.persons.find((p) => p.id === a.by)) : "";
                                      return (
                                        <td key={it.id} className="small" title={a ? `${who} · ${hm(a.at)}` : undefined}>
                                          {answer(it, a)}
                                          {a && <span className="muted"> · {who.split(" ")[0]} {hm(a.at)}</span>}
                                        </td>
                                      );
                                    })}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
            </tbody>
          </table>
          <p className="muted small">{formatDate(date, lang, { weekday: "long", day: "numeric", month: "long" })}</p>
        </section>
      ))}
    </>
  );
}

function Lists({ t }: { t: T }) {
  const { t: base, lang, data, locationsWith } = useSession();
  const clinics = locationsWith("schedule");
  const [lists, setLists] = useState<TaskList[]>([]);
  const [editing, setEditing] = useState<TaskList | null>(null);
  const [error, setError] = useState("");
  useEscape(editing ? () => setEditing(null) : null);
  const load = useCallback(async () => {
    const res = await supabase.from("task_lists").select("*").in("location_id", clinics.map((c) => c.id)).order("sort").order("name");
    setLists((res.data as TaskList[]) ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clinics.length]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const nameOf = (id: string) => data.locations.find((l) => l.id === id)?.name ?? "";

  function start(kind: string) {
    const tpl = templates(lang)[kind];
    setEditing({
      id: "",
      location_id: clinics[0]?.id ?? "",
      name: tpl?.name ?? "",
      kind: tpl?.kind ?? "other",
      weekdays: [1, 2, 3, 4, 5],
      due_time: tpl?.due || null,
      repeatable: tpl?.repeatable ?? false,
      job_role_ids: [],
      items: (tpl?.items ?? [{ label: "", type: "check", required: true }]).map((x) => ({ ...x, id: newId() })),
      active: true,
    });
  }

  async function save() {
    if (!editing) return;
    setError("");
    const row = {
      location_id: editing.location_id,
      name: editing.name.trim(),
      kind: editing.kind,
      weekdays: editing.weekdays,
      due_time: editing.due_time || null,
      repeatable: editing.repeatable,
      job_role_ids: editing.job_role_ids,
      items: editing.items.filter((i) => i.label.trim()).map((i) => ({ ...i, label: i.label.trim(), min: i.min ?? null, max: i.max ?? null })),
      active: editing.active,
    };
    try {
      if (editing.id) must(await supabase.from("task_lists").update(row).eq("id", editing.id));
      else must(await supabase.from("task_lists").insert(row));
      setEditing(null);
      await load();
    } catch (e) {
      setError(friendly(e, base));
    }
  }

  const setItem = (i: number, patch: Partial<Item>) => editing && setEditing({ ...editing, items: editing.items.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const num = (v: string) => (v.trim() === "" ? null : Number(v.replace(",", ".")));

  return (
    <section className="card stack">
      <div className="row wrap">
        <strong>{t.templates}</strong>
        {(["opening", "closing", "sterilization"] as const).map((k) => (
          <button key={k} type="button" onClick={() => start(k)}>
            + {t.kinds[k]}
          </button>
        ))}
        <button type="button" onClick={() => start("blank")}>
          + {t.blank}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      <table className="table">
        <tbody>
          {lists.length === 0 && (
            <tr>
              <td className="muted">{t.noLists}</td>
            </tr>
          )}
          {lists.map((l) => (
            <tr key={l.id} className={l.active ? "" : "muted"}>
              <td>
                <strong>{l.name}</strong>
                <span className="muted small">
                  {" "}
                  · {t.kinds[l.kind]} · {nameOf(l.location_id)} · {l.weekdays.map((d) => t.days[d - 1]).join(", ")} · {l.due_time ? t.dueAt(l.due_time.slice(0, 5)) : t.anytime} ·{" "}
                  {l.items.length} {t.items.toLowerCase()}
                </span>
              </td>
              <td>
                <button type="button" className="link" onClick={() => setEditing({ ...l, due_time: l.due_time?.slice(0, 5) ?? null })}>
                  {t.edit}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {editing && (
        <div className="overlay" onClick={() => setEditing(null)}>
          <form
            className="dialog wide-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={editing.name || t.newList}
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <h2>{editing.id ? t.edit : t.newList}</h2>
            <div className="grid2">
              <label className="field" htmlFor="tl-name">
                <span>{t.name}</span>
                <input id="tl-name" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} required maxLength={120} />
              </label>
              <label className="field" htmlFor="tl-clinic">
                <span>{t.clinic}</span>
                <select id="tl-clinic" value={editing.location_id} onChange={(e) => setEditing({ ...editing, location_id: e.target.value })} disabled={!!editing.id}>
                  {clinics.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="tl-kind">
                <span>{t.kind}</span>
                <select id="tl-kind" value={editing.kind} onChange={(e) => setEditing({ ...editing, kind: e.target.value })}>
                  {Object.entries(t.kinds).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="tl-due">
                <span>{t.dueTime}</span>
                <input id="tl-due" type="time" value={editing.due_time ?? ""} onChange={(e) => setEditing({ ...editing, due_time: e.target.value || null })} />
              </label>
            </div>
            <fieldset className="row wrap">
              <legend className="small">{t.weekdays}</legend>
              {t.days.map((d, i) => (
                <label key={d} className="check">
                  <input
                    type="checkbox"
                    checked={editing.weekdays.includes(i + 1)}
                    onChange={(e) => setEditing({ ...editing, weekdays: e.target.checked ? [...editing.weekdays, i + 1].sort() : editing.weekdays.filter((x) => x !== i + 1) })}
                  />{" "}
                  {d}
                </label>
              ))}
            </fieldset>
            <label className="check">
              <input type="checkbox" checked={editing.repeatable} onChange={(e) => setEditing({ ...editing, repeatable: e.target.checked })} /> {t.repeatable}
            </label>
            <fieldset className="row wrap">
              <legend className="small">{t.positions}</legend>
              {data.jobRoles.map((j) => (
                <label key={j.id} className="check">
                  <input
                    type="checkbox"
                    checked={editing.job_role_ids.includes(j.id)}
                    onChange={(e) => setEditing({ ...editing, job_role_ids: e.target.checked ? [...editing.job_role_ids, j.id] : editing.job_role_ids.filter((x) => x !== j.id) })}
                  />{" "}
                  {lang === "fr" ? j.name_fr : j.name_en}
                </label>
              ))}
            </fieldset>
            <strong>{t.items}</strong>
            <p className="muted small">{t.rangeHint}</p>
            {editing.items.map((it, i) => (
              <div key={it.id} className="row wrap item-row">
                <input aria-label={`${t.label} ${i + 1}`} className="grow" value={it.label} placeholder={t.label} onChange={(e) => setItem(i, { label: e.target.value })} maxLength={200} />
                <select aria-label={`${t.type} ${i + 1}`} value={it.type} onChange={(e) => setItem(i, { type: e.target.value as Item["type"] })}>
                  {Object.entries(t.types).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                {it.type === "number" && (
                  <>
                    <input aria-label={`${t.unit} ${i + 1}`} className="tiny" value={it.unit ?? ""} placeholder={t.unit} onChange={(e) => setItem(i, { unit: e.target.value })} maxLength={10} />
                    <input aria-label={`${t.min} ${i + 1}`} className="tiny" inputMode="decimal" value={it.min ?? ""} placeholder={t.min} onChange={(e) => setItem(i, { min: num(e.target.value) })} />
                    <input aria-label={`${t.max} ${i + 1}`} className="tiny" inputMode="decimal" value={it.max ?? ""} placeholder={t.max} onChange={(e) => setItem(i, { max: num(e.target.value) })} />
                  </>
                )}
                <label className="check small">
                  <input type="checkbox" checked={it.required} onChange={(e) => setItem(i, { required: e.target.checked })} /> {t.required}
                </label>
                {i > 0 && (
                  <button type="button" className="link" aria-label={t.up} onClick={() => setEditing({ ...editing, items: [...editing.items.slice(0, i - 1), it, editing.items[i - 1], ...editing.items.slice(i + 1)] })}>
                    ↑
                  </button>
                )}
                <button type="button" className="link" onClick={() => setEditing({ ...editing, items: editing.items.filter((_, j) => j !== i) })}>
                  {t.remove}
                </button>
              </div>
            ))}
            <div>
              <button type="button" onClick={() => setEditing({ ...editing, items: [...editing.items, { id: newId(), label: "", type: "check", required: true }] })}>
                + {t.addItem}
              </button>
            </div>
            {error && <p className="error">{error}</p>}
            <div className="row">
              {editing.id && (
                <label className="check">
                  <input type="checkbox" checked={editing.active} onChange={(e) => setEditing({ ...editing, active: e.target.checked })} /> {t.active}
                </label>
              )}
              <span className="spacer" />
              <button type="button" onClick={() => setEditing(null)}>
                {t.cancel}
              </button>
              <button type="submit" className="primary">
                {t.save}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}

function LogBook({ t }: { t: T }) {
  const { t: base, lang, data, locationsWith } = useSession();
  const clinics = [...locationsWith("schedule"), ...locationsWith("reports")].filter((c, i, a) => a.findIndex((x) => x.id === c.id) === i);
  const [clinic, setClinic] = useState(clinics[0]?.id ?? "");
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [form, setForm] = useState({ category: "equipment", body: "" });
  const [showResolved, setShowResolved] = useState(false);
  const [followUp, setFollowUp] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    if (!clinic) return;
    const since = new Date(Date.now() - 90 * 86_400_000).toLocaleDateString("en-CA");
    const res = await supabase.from("log_entries").select("*").eq("location_id", clinic).gte("date", since).order("created_at", { ascending: false }).limit(300);
    setEntries((res.data as LogEntry[]) ?? []);
  }, [clinic]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const who = (id: string | null) => personName(data.persons.find((p) => p.id === id));
  const when = (iso: string) => new Date(iso).toLocaleString(lang === "fr" ? "fr-CA" : "en-CA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  async function add() {
    setError("");
    try {
      must(await supabase.from("log_entries").insert({ location_id: clinic, date: new Date().toLocaleDateString("en-CA"), category: form.category, body: form.body.trim() }));
      setForm({ ...form, body: "" });
      await load();
    } catch (e) {
      setError(friendly(e, base));
    }
  }
  async function resolve(e: LogEntry) {
    try {
      must(await supabase.from("log_entries").update({ resolved_at: new Date().toISOString(), follow_up: followUp[e.id]?.trim() || null }).eq("id", e.id));
      await load();
    } catch (err) {
      setError(friendly(err, base));
    }
  }

  const shown = entries.filter((e) => showResolved || !e.resolved_at);
  return (
    <section className="card stack">
      <div className="row wrap">
        {clinics.length > 1 && (
          <label className="field" htmlFor="log-clinic">
            <span>{t.clinic}</span>
            <select id="log-clinic" value={clinic} onChange={(e) => setClinic(e.target.value)}>
              {clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="check">
          <input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> {t.showResolved}
        </label>
      </div>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <strong>{t.newEntry}</strong>
        <div className="row wrap">
          <label className="field" htmlFor="log-cat">
            <span>{t.category}</span>
            <select id="log-cat" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
              {Object.entries(t.categories).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label className="field grow" htmlFor="log-body">
            <span>{t.text}</span>
            <textarea id="log-body" rows={2} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} required maxLength={4000} />
          </label>
          <button type="submit" className="primary">
            {t.add}
          </button>
        </div>
      </form>
      {error && <p className="error">{error}</p>}
      {shown.length === 0 && <p className="muted">{t.noEntries}</p>}
      {shown.map((e) => (
        <article key={e.id} className={`log-entry ${e.resolved_at ? "resolved" : ""}`}>
          <div className="row wrap small">
            <span className="pill">{t.categories[e.category]}</span>
            <span className="muted">
              {who(e.author_id)} · {when(e.created_at)}
            </span>
          </div>
          <p>{e.body}</p>
          {e.resolved_at ? (
            <p className="small ok-text">
              {t.resolved(who(e.resolved_by), when(e.resolved_at))}
              {e.follow_up ? ` — ${e.follow_up}` : ""}
            </p>
          ) : (
            <div className="row wrap">
              <input aria-label={t.followUp} className="grow" placeholder={t.followUp} value={followUp[e.id] ?? ""} onChange={(ev) => setFollowUp({ ...followUp, [e.id]: ev.target.value })} maxLength={2000} />
              <button type="button" onClick={() => resolve(e)}>
                {t.resolve}
              </button>
            </div>
          )}
        </article>
      ))}
    </section>
  );
}

// ================================================================ office requests

interface HelpRequest {
  id: string;
  location_id: string;
  person_id: string;
  category: string;
  title: string;
  body: string | null;
  urgency: string;
  status: string;
  assigned_to: string | null;
  created_at: string;
}
interface HelpComment {
  id: string;
  request_id: string;
  person_id: string | null;
  body: string;
  created_at: string;
}
interface HelpRoute {
  id: string;
  category: string;
  location_id: string | null;
  person_id: string;
}

function OfficeRequests({ t }: { t: T }) {
  const { t: base, lang, data, locationsWith, managesCompany } = useSession();
  const [list, setList] = useState<HelpRequest[]>([]);
  const [comments, setComments] = useState<HelpComment[]>([]);
  const [routes, setRoutes] = useState<HelpRoute[]>([]);
  const [showClosed, setShowClosed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [route, setRoute] = useState({ category: "orthotics", location_id: "", person_id: "" });
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const r = await supabase.from("help_requests").select("*").order("created_at", { ascending: false }).limit(300);
    const rows = (r.data as HelpRequest[]) ?? [];
    setList(rows);
    if (rows.length) {
      const c = await supabase.from("help_comments").select("*").in("request_id", rows.map((x) => x.id)).order("created_at");
      setComments((c.data as HelpComment[]) ?? []);
    }
    const ro = await supabase.from("help_routes").select("*");
    setRoutes((ro.data as HelpRoute[]) ?? []);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const who = (id: string | null) => personName(data.persons.find((p) => p.id === id));
  const nameOf = (id: string | null) => (id ? (data.locations.find((l) => l.id === id)?.name ?? "") : t.everyClinic);
  const when = (iso: string) => new Date(iso).toLocaleString(lang === "fr" ? "fr-CA" : "en-CA", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const isAdmin = data.companies.some((c) => managesCompany(c.id));
  const routeClinics = locationsWith("schedule");

  async function act(id: string, status: string, take = false) {
    const { data: res, error: err } = await supabase.rpc("update_help_request", { p_id: id, p_status: status, p_assign_to_me: take });
    if (err || !res?.ok) setError(err ? friendly(err, base) : String(res?.reason));
    await load();
  }
  async function send(id: string) {
    if (!reply.trim()) return;
    await supabase.rpc("comment_help_request", { p_id: id, p_body: reply });
    setReply("");
    await load();
  }

  const shown = list.filter((r) => showClosed || r.status === "open" || r.status === "in_progress");
  return (
    <>
      <section className="card stack">
        <label className="check">
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> {t.showClosed}
        </label>
        {error && <p className="error">{error}</p>}
        {shown.length === 0 && <p className="muted">{t.noRequests}</p>}
        <table className="table">
          <tbody>
            {shown.map((r) => (
              <Fragment key={r.id}>
                <tr className={r.urgency === "high" && r.status === "open" ? "warn-row" : ""}>
                  <td>
                    <button type="button" className="link" onClick={() => setOpen(open === r.id ? null : r.id)} aria-expanded={open === r.id}>
                      {r.title}
                    </button>
                    <div className="muted small">
                      {t.reqCategories[r.category]} · {nameOf(r.location_id)} · {t.from} {who(r.person_id)} · {when(r.created_at)}
                      {comments.some((c) => c.request_id === r.id) ? ` · 💬 ${comments.filter((c) => c.request_id === r.id).length}` : ""}
                    </div>
                  </td>
                  <td className="small">{t.urgencies[r.urgency]}</td>
                  <td>
                    <span className={`pill ${r.status === "done" ? "ok" : ""}`}>{t.statuses[r.status]}</span>
                    {r.assigned_to && <div className="muted small">{t.assigned(who(r.assigned_to))}</div>}
                  </td>
                  <td className="row">
                    {r.status === "open" && (
                      <button type="button" onClick={() => act(r.id, "in_progress", true)}>
                        {t.take}
                      </button>
                    )}
                    {(r.status === "open" || r.status === "in_progress") && (
                      <button type="button" onClick={() => act(r.id, "done")}>
                        {t.markDone}
                      </button>
                    )}
                    {(r.status === "done" || r.status === "cancelled") && (
                      <button type="button" className="link" onClick={() => act(r.id, "open")}>
                        {t.reopen}
                      </button>
                    )}
                  </td>
                </tr>
                {open === r.id && (
                  <tr>
                    <td colSpan={4}>
                      {r.body && <p>{r.body}</p>}
                      {comments
                        .filter((c) => c.request_id === r.id)
                        .map((c) => (
                          <p key={c.id} className="small">
                            <strong>{who(c.person_id)}</strong> <span className="muted">{when(c.created_at)}</span> — {c.body}
                          </p>
                        ))}
                      <form
                        className="row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          send(r.id);
                        }}
                      >
                        <input aria-label={t.comment} className="grow" value={reply} onChange={(e) => setReply(e.target.value)} placeholder={t.comment} maxLength={2000} />
                        <button type="submit">{t.send}</button>
                      </form>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card stack">
        <strong>{t.routes}</strong>
        <p className="muted small">{t.routesHint}</p>
        <table className="table">
          <tbody>
            {routes.map((x) => (
              <tr key={x.id}>
                <td>{t.reqCategories[x.category]}</td>
                <td>{nameOf(x.location_id)}</td>
                <td>{who(x.person_id)}</td>
                <td>
                  <button type="button" className="link" onClick={async () => { await supabase.from("help_routes").delete().eq("id", x.id); await load(); }}>
                    {t.remove}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <form
          className="row wrap"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              must(await supabase.from("help_routes").insert({ category: route.category, location_id: route.location_id || null, person_id: route.person_id }));
              await load();
            } catch (err) {
              setError(friendly(err, base));
            }
          }}
        >
          <select aria-label={t.category} value={route.category} onChange={(e) => setRoute({ ...route, category: e.target.value })}>
            {Object.entries(t.reqCategories).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <select aria-label={t.clinic} value={route.location_id} onChange={(e) => setRoute({ ...route, location_id: e.target.value })}>
            {isAdmin && <option value="">{t.everyClinic}</option>}
            {routeClinics.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <select aria-label={t.person} value={route.person_id} onChange={(e) => setRoute({ ...route, person_id: e.target.value })} required>
            <option value="">{t.person}</option>
            {[...data.persons].sort((a, b) => personName(a).localeCompare(personName(b))).map((p) => (
              <option key={p.id} value={p.id}>
                {personName(p)}
              </option>
            ))}
          </select>
          <button type="submit">{t.addRoute}</button>
        </form>
      </section>
    </>
  );
}

// ================================================================ events

interface EventRow {
  id: string;
  title: string;
  description: string | null;
  place: string | null;
  starts_at: string;
  ends_at: string;
  location_ids: string[];
  job_role_ids: string[];
  rsvp: boolean;
  cancelled: boolean;
  people: { person_id: string; name: string; response: string | null; attended: boolean | null }[];
}

const localInput = (iso: string) => {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

function EventsAdmin({ t }: { t: T }) {
  const { t: base, lang, data, locationsWith } = useSession();
  const clinics = locationsWith("schedule");
  const [events, setEvents] = useState<EventRow[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<{ id: string | null; title: string; description: string; place: string; starts: string; ends: string; location_ids: string[]; job_role_ids: string[]; rsvp: boolean } | null>(null);
  const [error, setError] = useState("");
  useEscape(form ? () => setForm(null) : null);
  const load = useCallback(async () => {
    const { data: res } = await supabase.rpc("events_overview", { p_from: new Date(Date.now() - 7 * 86_400_000).toLocaleDateString("en-CA") });
    setEvents((res as EventRow[]) ?? []);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const when = (iso: string) => new Date(iso).toLocaleString(lang === "fr" ? "fr-CA" : "en-CA", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  async function save() {
    if (!form) return;
    setError("");
    const { data: res, error: err } = await supabase.rpc("save_event", {
      p_id: form.id,
      p_title: form.title,
      p_description: form.description,
      p_place: form.place,
      p_starts_at: new Date(form.starts).toISOString(),
      p_ends_at: new Date(form.ends).toISOString(),
      p_location_ids: form.location_ids,
      p_job_role_ids: form.job_role_ids,
      p_rsvp: form.rsvp,
    });
    if (err) return setError(friendly(err, base));
    if (!res?.ok) return setError(String(res?.reason));
    setForm(null);
    await load();
  }

  const start = () => {
    const s = new Date(Date.now() + 7 * 86_400_000);
    s.setHours(18, 0, 0, 0);
    const e = new Date(s.getTime() + 2 * 3_600_000);
    setForm({ id: null, title: "", description: "", place: "", starts: localInput(s.toISOString()), ends: localInput(e.toISOString()), location_ids: clinics.length === 1 ? [clinics[0].id] : [], job_role_ids: [], rsvp: true });
  };

  return (
    <section className="card stack">
      <div className="row">
        <button type="button" className="primary" onClick={start}>
          + {t.newEvent}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {events.length === 0 && <p className="muted">{t.noEvents}</p>}
      <table className="table">
        <tbody>
          {events.map((e) => {
            const count = (k: string | null) => e.people.filter((p) => p.response === k).length;
            return (
              <Fragment key={e.id}>
                <tr className={e.cancelled ? "muted" : ""}>
                  <td>
                    <button type="button" className="link" onClick={() => setOpen(open === e.id ? null : e.id)} aria-expanded={open === e.id}>
                      {e.title}
                    </button>
                    <div className="muted small">
                      {when(e.starts_at)}
                      {e.place ? ` · ${e.place}` : ""} · {e.location_ids.length ? e.location_ids.map((id) => data.locations.find((l) => l.id === id)?.name).join(", ") : t.everyClinic}
                    </div>
                  </td>
                  <td className="small">
                    {e.cancelled ? t.statuses.cancelled : `${t.responses.yes} ${count("yes")} · ${t.responses.maybe} ${count("maybe")} · ${t.responses.no} ${count("no")} · ${t.responses.none} ${count(null)}`}
                  </td>
                  <td>
                    {!e.cancelled && (
                      <button
                        type="button"
                        className="link"
                        onClick={() =>
                          setForm({ id: e.id, title: e.title, description: e.description ?? "", place: e.place ?? "", starts: localInput(e.starts_at), ends: localInput(e.ends_at), location_ids: e.location_ids, job_role_ids: e.job_role_ids, rsvp: e.rsvp })
                        }
                      >
                        {t.edit}
                      </button>
                    )}
                  </td>
                </tr>
                {open === e.id && (
                  <tr>
                    <td colSpan={3}>
                      {e.description && <p>{e.description}</p>}
                      <table className="table inner">
                        <tbody>
                          {e.people.map((p) => (
                            <tr key={p.person_id}>
                              <td>{p.name}</td>
                              <td className="small">{t.responses[p.response ?? "none"]}</td>
                              <td>
                                <label className="check small">
                                  <input
                                    type="checkbox"
                                    checked={!!p.attended}
                                    onChange={async (ev) => {
                                      await supabase.rpc("mark_attendance", { p_event_id: e.id, p_person_id: p.person_id, p_attended: ev.target.checked });
                                      await load();
                                    }}
                                  />{" "}
                                  {t.attended}
                                </label>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {!e.cancelled && (
                        <button
                          type="button"
                          className="link"
                          onClick={async () => {
                            if (!window.confirm(`${t.cancelEvent} ?`)) return;
                            await supabase.rpc("cancel_event", { p_id: e.id });
                            await load();
                          }}
                        >
                          {t.cancelEvent}
                        </button>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>

      {form && (
        <div className="overlay" onClick={() => setForm(null)}>
          <form
            className="dialog wide-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t.newEvent}
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <h2>{form.id ? t.edit : t.newEvent}</h2>
            <div className="grid2">
              <label className="field" htmlFor="ev-title">
                <span>{t.title}</span>
                <input id="ev-title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required maxLength={160} />
              </label>
              <label className="field" htmlFor="ev-place">
                <span>{t.place}</span>
                <input id="ev-place" value={form.place} onChange={(e) => setForm({ ...form, place: e.target.value })} maxLength={200} />
              </label>
              <label className="field" htmlFor="ev-start">
                <span>{t.starts}</span>
                <input id="ev-start" type="datetime-local" value={form.starts} onChange={(e) => setForm({ ...form, starts: e.target.value })} required />
              </label>
              <label className="field" htmlFor="ev-end">
                <span>{t.ends}</span>
                <input id="ev-end" type="datetime-local" value={form.ends} onChange={(e) => setForm({ ...form, ends: e.target.value })} required />
              </label>
            </div>
            <label className="field" htmlFor="ev-desc">
              <span>{t.description}</span>
              <textarea id="ev-desc" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} maxLength={4000} />
            </label>
            <fieldset className="row wrap">
              <legend className="small">{t.invite}</legend>
              {clinics.map((c) => (
                <label key={c.id} className="check">
                  <input
                    type="checkbox"
                    checked={form.location_ids.includes(c.id)}
                    onChange={(e) => setForm({ ...form, location_ids: e.target.checked ? [...form.location_ids, c.id] : form.location_ids.filter((x) => x !== c.id) })}
                  />{" "}
                  {c.name}
                </label>
              ))}
            </fieldset>
            <fieldset className="row wrap">
              <legend className="small">{t.positions}</legend>
              {data.jobRoles.map((j) => (
                <label key={j.id} className="check">
                  <input
                    type="checkbox"
                    checked={form.job_role_ids.includes(j.id)}
                    onChange={(e) => setForm({ ...form, job_role_ids: e.target.checked ? [...form.job_role_ids, j.id] : form.job_role_ids.filter((x) => x !== j.id) })}
                  />{" "}
                  {lang === "fr" ? j.name_fr : j.name_en}
                </label>
              ))}
            </fieldset>
            <label className="check">
              <input type="checkbox" checked={form.rsvp} onChange={(e) => setForm({ ...form, rsvp: e.target.checked })} /> {t.rsvp}
            </label>
            {error && <p className="error">{error}</p>}
            <div className="row">
              <span className="spacer" />
              <button type="button" onClick={() => setForm(null)}>
                {t.cancel}
              </button>
              <button type="submit" className="primary">
                {t.save}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}

// ================================================================ shift feedback

interface FeedbackRow {
  id: string;
  location_id: string;
  date: string;
  mood: number;
  tags: string[];
  comment: string | null;
  person_id: string | null;
  name: string | null;
}

const FACES = ["😣", "🙁", "😐", "🙂", "😄"];

function Feedback({ t }: { t: T }) {
  const { lang, data, locationsWith, reload } = useSession();
  const [rows, setRows] = useState<FeedbackRow[]>([]);
  const clinics = locationsWith("schedule");
  const load = useCallback(async () => {
    const to = new Date().toLocaleDateString("en-CA");
    const from = new Date(Date.now() - 56 * 86_400_000).toLocaleDateString("en-CA");
    const { data: res } = await supabase.rpc("feedback_report", { p_from: from, p_to: to });
    setRows((res as FeedbackRow[]) ?? []);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const weekOf = (d: string) => {
    const x = new Date(`${d}T12:00:00Z`);
    x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
    return x.toISOString().slice(0, 10);
  };
  const weeks = [...new Set(rows.map((r) => weekOf(r.date)))].sort().reverse();
  const avg = (list: FeedbackRow[]) => (list.length ? (list.reduce((a, r) => a + r.mood, 0) / list.length).toFixed(1) : "—");
  const cutoff = new Date(Date.now() - 30 * 86_400_000).toLocaleDateString("en-CA");
  const recent = rows.filter((r) => r.date >= cutoff);
  const tagCount = Object.entries(recent.flatMap((r) => r.tags).reduce<Record<string, number>>((a, k) => ({ ...a, [k]: (a[k] ?? 0) + 1 }), {})).sort((a, b) => b[1] - a[1]);
  return (
    <>
      <p className="muted small">{t.feedbackHint}</p>
      <div className="kpi-grid">
        {clinics.map((c) => {
          const mine = recent.filter((r) => r.location_id === c.id);
          return (
            <section key={c.id} className="card stack">
              <h2>{c.name}</h2>
              <dl className="kpis">
                <div>
                  <dt>
                    {t.avg} · {t.last30}
                  </dt>
                  <dd className={mine.length && Number(avg(mine)) < 3 ? "warn-text" : ""}>{avg(mine)} / 5</dd>
                </div>
                <div>
                  <dt>{t.answers(mine.length)}</dt>
                  <dd>{[1, 2, 3, 4, 5].map((m) => `${FACES[m - 1]}${mine.filter((r) => r.mood === m).length}`).join(" ")}</dd>
                </div>
              </dl>
              <label className="check small">
                <input
                  type="checkbox"
                  checked={c.shift_feedback !== false}
                  onChange={async (e) => {
                    await supabase.from("locations").update({ shift_feedback: e.target.checked }).eq("id", c.id);
                    await reload();
                  }}
                />{" "}
                {t.feedbackOn}
              </label>
            </section>
          );
        })}
      </div>
      <section className="card stack">
        <strong>{t.byWeek}</strong>
        <table className="table">
          <tbody>
            {weeks.map((w) => {
              const list = rows.filter((r) => weekOf(r.date) === w);
              return (
                <tr key={w}>
                  <td>{formatDate(w, lang, { day: "numeric", month: "short" })}</td>
                  <td className="num mono">{avg(list)}</td>
                  <td className="small muted">{t.answers(list.length)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {tagCount.length > 0 && (
          <p className="small">
            <strong>{t.topReasons} :</strong> {tagCount.slice(0, 5).map(([k, n]) => `${t.feedbackTags[k] ?? k} (${n})`).join(", ")}
          </p>
        )}
      </section>
      <section className="card stack">
        <table className="table">
          <tbody>
            {rows
              .filter((r) => r.comment || r.mood <= 2)
              .slice(0, 100)
              .map((r) => (
                <tr key={r.id} className={r.mood <= 2 ? "warn-row" : ""}>
                  <td>{formatDate(r.date, lang, { day: "numeric", month: "short" })}</td>
                  <td>{FACES[r.mood - 1]}</td>
                  <td className="small">{r.name ?? <span className="muted">{t.anonymousName}</span>}</td>
                  <td className="small">
                    {r.tags.map((k) => t.feedbackTags[k] ?? k).join(", ")}
                    {r.comment ? ` — ${r.comment}` : ""}
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
