import { Fragment, useCallback, useEffect, useState } from "react";
import { formatDate, friendly } from "../i18n";
import { personName, useSession } from "../session";
import { must, supabase } from "../supabase";
import { useEscape } from "../useEscape";

const en = {
  tabs: { today: "Today", lists: "Checklists", log: "Log book" },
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
};
const fr: typeof en = {
  tabs: { today: "Aujourd'hui", lists: "Listes", log: "Registre" },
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
  const [tab, setTab] = useState<"today" | "lists" | "log">("today");
  return (
    <div className="stack-lg">
      <div className="segmented wrap" role="tablist">
        {(["today", "lists", "log"] as const).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {t.tabs[k]}
          </button>
        ))}
      </div>
      {tab === "today" && <Today t={t} />}
      {tab === "lists" && <Lists t={t} />}
      {tab === "log" && <LogBook t={t} />}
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
