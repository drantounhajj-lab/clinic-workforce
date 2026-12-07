import { useCallback, useEffect, useMemo, useState } from "react";
import { friendly } from "../i18n";
import { suggestions, useHrText } from "../hrI18n";
import { personName, useSession } from "../session";
import { must, supabase } from "../supabase";

// ---------------------------------------------------------------- types

type Tab = "people" | "due" | "expiring" | "review" | "birthdays" | "templates" | "report" | "badges";
type FileTab = "file" | "info" | "evaluations" | "checklist" | "departure" | "badges";

interface HrPerson {
  id: string;
  name: string;
  clinics: string | null;
  start_date: string | null;
  active: boolean;
  checklist_done: number;
  checklist_total: number;
  to_sign: number;
  to_review: number;
  last_day: string | null;
  access_revoked: boolean;
}
interface RecordRow {
  id: string;
  person_id: string;
  category: string;
  discipline_level: string | null;
  title: string;
  body: string | null;
  storage_path: string | null;
  file_name: string | null;
  sha256: string | null;
  visible_to_employee: boolean;
  requires_signature: boolean;
  expires_on: string | null;
  status: "active" | "pending_review" | "rejected" | "archived";
  review_note: string | null;
  created_by: string | null;
  created_at: string;
  signed_at: string | null;
  signed_name: string | null;
  signature: string | null;
  signed_device: string | null;
  signed_sha256: string | null;
  employee_comment: string | null;
}
interface Credential {
  id: string;
  person_id: string;
  name: string;
  expires_on: string | null;
}
interface Criterion {
  id: string;
  label: string;
}
interface Template {
  id: string;
  title: string;
  kind: "probation" | "annual" | "other";
  criteria: Criterion[];
  allow_self: boolean;
  active: boolean;
}
type Scores = Record<string, { rating: number | null; comment?: string | null }>;
interface Goal {
  id: string;
  text: string;
  result?: "met" | "partly" | "not_met" | null;
  note?: string | null;
}
interface Evaluation {
  id: string;
  person_id: string;
  template_id: string | null;
  location_id: string | null;
  title: string;
  kind: string;
  criteria: Criterion[];
  period_start: string | null;
  period_end: string | null;
  status: "draft" | "self_review" | "shared" | "acknowledged";
  scores: Scores;
  self_scores: Scores | null;
  self_comment: string | null;
  self_submitted_at: string | null;
  overall_comment: string | null;
  strengths: string | null;
  goals: Goal[];
  previous_goals: Goal[];
  average: number | null;
  evaluator_id: string | null;
  created_at: string;
  shared_at: string | null;
  acknowledged_at: string | null;
  employee_comment: string | null;
}
interface Addendum {
  id: string;
  evaluation_id: string;
  author_id: string | null;
  body: string;
  created_at: string;
}
interface Badge {
  code: string;
  category: string;
  title_fr: string;
  title_en: string;
  milestone: boolean;
}

const RECORD_CATEGORIES = ["contract", "licence", "cpr", "certificate", "tax_form", "id", "other", "discipline", "note"];
const LEVELS = ["verbal", "written", "final", "suspension"];
// Local date (not UTC): in the evening, UTC is already tomorrow.
const today = () => new Date().toLocaleDateString("en-CA");
const newId = () => Math.random().toString(36).slice(2, 10);
const safeName = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\w.-]+/g, "-")
    .slice(-120);

async function sha256(file: File): Promise<string | null> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

function useFmt() {
  const { lang } = useSession();
  const loc = lang === "fr" ? "fr-CA" : "en-CA";
  return {
    date: (d: string | null | undefined) => (d ? new Date(d.length === 10 ? `${d}T12:00:00` : d).toLocaleDateString(loc, { year: "numeric", month: "short", day: "numeric" }) : ""),
    dateTime: (d: string | null | undefined) => (d ? new Date(d).toLocaleString(loc, { dateStyle: "medium", timeStyle: "short" }) : ""),
  };
}

async function openStored(path: string) {
  const { data, error } = await supabase.storage.from("workforce").createSignedUrl(path, 600);
  if (error || !data) throw error ?? new Error("file");
  window.open(data.signedUrl, "_blank", "noopener");
}

function Stars({ value, onChange, label, na }: { value: number | null | undefined; onChange?: (v: number | null) => void; label: string; na: string }) {
  return (
    <span className="stars" role={onChange ? "radiogroup" : undefined} aria-label={label}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className={`star${value != null && n <= value ? " on" : ""}`}
          disabled={!onChange}
          aria-label={`${n}/5`}
          aria-pressed={value === n}
          onClick={() => onChange?.(n)}
        >
          ★
        </button>
      ))}
      {onChange && (
        <button type="button" className={`link small${value == null ? " strong" : ""}`} onClick={() => onChange(null)}>
          {na}
        </button>
      )}
    </span>
  );
}

function SignaturePath({ d }: { d: string }) {
  return (
    <svg className="signature" viewBox="0 0 300 120" role="img" aria-label="signature">
      <path d={d} fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ---------------------------------------------------------------- page

export function Hr({ onChange }: { onChange: () => void }) {
  const h = useHrText();
  const [tab, setTab] = useState<Tab>("people");
  const [open, setOpen] = useState<{ personId: string; tab: FileTab; kind?: string } | null>(null);
  if (open) return <PersonFile key={open.personId} personId={open.personId} initialTab={open.tab} startKind={open.kind} onBack={() => setOpen(null)} onChange={onChange} />;
  return (
    <div className="stack-lg">
      <div className="segmented wrap" role="tablist">
        {(Object.keys(h.tabs) as Tab[]).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {h.tabs[k]}
          </button>
        ))}
      </div>
      {tab === "people" && <People onOpen={(personId) => setOpen({ personId, tab: "file" })} />}
      {tab === "due" && <Due onStart={(personId, kind) => setOpen({ personId, tab: "evaluations", kind })} />}
      {tab === "expiring" && <Expiring onOpen={(personId) => setOpen({ personId, tab: "file" })} />}
      {tab === "review" && <Review onChange={onChange} onOpen={(personId) => setOpen({ personId, tab: "file" })} />}
      {tab === "birthdays" && <Birthdays onOpen={(personId) => setOpen({ personId, tab: "info" })} />}
      {tab === "templates" && <Templates />}
      {tab === "report" && <Report />}
      {tab === "badges" && <TeamBadges />}
    </div>
  );
}

function People({ onOpen }: { onOpen: (id: string) => void }) {
  const { t } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [list, setList] = useState<HrPerson[] | null>(null);
  const [q, setQ] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    supabase.rpc("hr_people").then(({ data, error: err }) => {
      if (err) setError(friendly(err, t));
      setList((data as HrPerson[]) ?? []);
    });
  }, [t]);
  if (!list) return <p className="muted">{t.loading}</p>;
  const shown = list.filter((p) => `${p.name} ${p.clinics ?? ""}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="card stack">
      {error && <p className="error">{error}</p>}
      <label className="field" htmlFor="hr-search" style={{ maxWidth: 320 }}>
        <span>{h.search}</span>
        <input id="hr-search" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      {list.length === 0 && <p className="muted">{h.noPeople}</p>}
      {shown.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{h.name}</th>
                <th>{h.clinics}</th>
                <th>{h.hired}</th>
                <th>{h.checklist}</th>
                <th>{h.toSign}</th>
                <th>{h.toReview}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.id}>
                  <td>
                    <strong>{p.name}</strong>
                    {!p.active && <span className="pill muted-pill">{h.former}</span>}
                    {p.active && p.last_day && <span className="pill warn">{h.leaving} {fmt.date(p.last_day)}</span>}
                    {p.access_revoked && <span className="pill muted-pill">{h.accessOffPill}</span>}
                  </td>
                  <td className="small">{p.clinics}</td>
                  <td className="small">{fmt.date(p.start_date)}</td>
                  <td className="small">{p.checklist_total ? `${p.checklist_done}/${p.checklist_total}` : "—"}</td>
                  <td className="small">{p.to_sign || ""}</td>
                  <td className="small">{p.to_review ? <span className="badge">{p.to_review}</span> : ""}</td>
                  <td>
                    <button type="button" className="link" onClick={() => onOpen(p.id)}>
                      {h.open}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- one person's file

function PersonFile({ personId, initialTab, startKind, onBack, onChange }: { personId: string; initialTab: FileTab; startKind?: string; onBack: () => void; onChange: () => void }) {
  const { data } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [tab, setTab] = useState<FileTab>(initialTab);
  if (!data) return null;
  const person = data.persons.find((p) => p.id === personId);
  const emps = data.employments.filter((e) => e.person_id === personId);
  const clinicIds = [...new Set(emps.flatMap((e) => e.employment_locations.map((x) => x.location_id)))];
  const clinics = data.locations.filter((l) => clinicIds.includes(l.id));
  const start = emps.map((e) => e.start_date).sort()[0];
  return (
    <div className="stack-lg">
      <button type="button" className="link" onClick={onBack} style={{ alignSelf: "flex-start", justifySelf: "start" }}>
        {h.back}
      </button>
      <div className="card row spread">
        <div>
          <h1 style={{ margin: 0 }}>{personName(person)}</h1>
          <p className="muted small" style={{ margin: 0 }}>
            {clinics.map((c) => c.name).join(", ")}
            {start ? ` · ${h.hired} ${fmt.date(start)}` : ""}
          </p>
        </div>
      </div>
      <div className="segmented" role="tablist">
        {(Object.keys(h.fileTabs) as FileTab[]).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {h.fileTabs[k]}
          </button>
        ))}
      </div>
      {tab === "file" && <FileRecords personId={personId} onChange={onChange} />}
      {tab === "info" && <Info personId={personId} />}
      {tab === "departure" && <Departure personId={personId} />}
      {tab === "evaluations" && <Evaluations personId={personId} clinics={clinics} startKind={startKind} />}
      {tab === "checklist" && <Checklist personId={personId} />}
      {tab === "badges" && <PersonBadges personId={personId} />}
    </div>
  );
}

interface RecordDraft {
  category: string;
  discipline_level: string;
  title: string;
  body: string;
  file: File | null;
  visible: boolean;
  requires_signature: boolean;
  expires_on: string;
}
const emptyDraft = (): RecordDraft => ({ category: "contract", discipline_level: "written", title: "", body: "", file: null, visible: true, requires_signature: true, expires_on: "" });

function FileRecords({ personId, onChange }: { personId: string; onChange: () => void }) {
  const { t, data } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [records, setRecords] = useState<RecordRow[]>([]);
  const [creds, setCreds] = useState<Credential[]>([]);
  const [draft, setDraft] = useState<RecordDraft | null>(null);
  const [editing, setEditing] = useState<RecordRow | null>(null);
  const [proof, setProof] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<{ id: string; note: string; credentialId: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const [r, c] = await Promise.all([
      supabase.from("person_records").select("*").eq("person_id", personId).order("created_at", { ascending: false }),
      supabase.from("credentials").select("id, person_id, name, expires_on").eq("person_id", personId).order("name"),
    ]);
    if (r.error) setError(friendly(r.error, t));
    setRecords((r.data as RecordRow[]) ?? []);
    setCreds((c.data as Credential[]) ?? []);
  }, [personId, t]);
  useEffect(() => {
    load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMsg("");
    try {
      await fn();
      await load();
      onChange();
    } catch (e) {
      setError(friendly(e, t));
    } finally {
      setBusy(false);
    }
  };
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const { data: res, error: err } = await supabase.rpc(fn, args);
    if (err) throw err;
    if (!res?.ok) throw new Error(res?.reason ?? t.error);
    return res;
  };

  async function add() {
    if (!draft || !data) return;
    await run(async () => {
      let path: string | null = null;
      let hash: string | null = null;
      if (draft.file) {
        path = `${data.me.account_id}/people/${personId}/${Date.now()}-${safeName(draft.file.name)}`;
        hash = await sha256(draft.file);
        const up = await supabase.storage.from("workforce").upload(path, draft.file, { contentType: draft.file.type || undefined });
        if (up.error) throw up.error;
      }
      await rpc("add_person_record", {
        p_person_id: personId,
        p_category: draft.category,
        p_title: draft.title.trim(),
        p_body: draft.body.trim() || null,
        p_storage_path: path,
        p_file_name: draft.file?.name ?? null,
        p_mime_type: draft.file?.type || null,
        p_size_bytes: draft.file?.size ?? null,
        p_sha256: hash,
        p_visible: draft.category === "note" ? false : draft.visible,
        p_requires_signature: draft.category === "note" ? false : draft.requires_signature,
        p_expires_on: draft.expires_on || null,
        p_discipline_level: draft.category === "discipline" ? draft.discipline_level : null,
      });
      setDraft(null);
      setMsg(h.saved);
    });
  }

  const author = (id: string | null) => personName(data?.persons.find((p) => p.id === id));
  const shown = records.filter((r) => showArchived || r.status !== "archived");
  const canAdd = draft && draft.title.trim() && (draft.file || draft.body.trim());

  return (
    <div className="stack">
      {msg && <p className="notice">{msg}</p>}
      {error && <p className="error">{error}</p>}
      <div className="row">
        <button type="button" className="primary" onClick={() => setDraft(draft ? null : emptyDraft())}>
          {h.addRecord}
        </button>
        <label className="check small">
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
          <span>{h.archived}</span>
        </label>
      </div>
      {draft && (
        <div className="card stack">
          <div className="grid2">
            <label className="field" htmlFor="rec-cat">
              <span>{h.category}</span>
              <select
                id="rec-cat"
                value={draft.category}
                onChange={(e) => {
                  const c = e.target.value;
                  setDraft({ ...draft, category: c, visible: c !== "note", requires_signature: c === "contract" || c === "discipline" });
                }}
              >
                {RECORD_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {h.categories[c]}
                  </option>
                ))}
              </select>
            </label>
            {draft.category === "discipline" && (
              <label className="field" htmlFor="rec-level">
                <span>{h.level}</span>
                <select id="rec-level" value={draft.discipline_level} onChange={(e) => setDraft({ ...draft, discipline_level: e.target.value })}>
                  {LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {h.levels[l]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field" htmlFor="rec-title">
              <span>{h.title}</span>
              <input id="rec-title" maxLength={150} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </label>
            {draft.category !== "note" && draft.category !== "discipline" && (
              <label className="field" htmlFor="rec-exp">
                <span>{h.expiresOn}</span>
                <input id="rec-exp" type="date" value={draft.expires_on} onChange={(e) => setDraft({ ...draft, expires_on: e.target.value })} />
              </label>
            )}
          </div>
          <label className="field" htmlFor="rec-body">
            <span>{h.details}</span>
            <textarea id="rec-body" rows={4} maxLength={5000} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
          </label>
          {draft.category !== "note" && (
            <label className="field" htmlFor="rec-file">
              <span>{h.file}</span>
              <input id="rec-file" type="file" onChange={(e) => setDraft({ ...draft, file: e.target.files?.[0] ?? null })} />
            </label>
          )}
          {draft.category === "note" ? (
            <p className="muted small">{h.noteHint}</p>
          ) : (
            <div className="row wrap">
              <label className="check">
                <input type="checkbox" checked={draft.visible || draft.requires_signature} disabled={draft.requires_signature} onChange={(e) => setDraft({ ...draft, visible: e.target.checked })} />
                <span>{h.visible}</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={draft.requires_signature} onChange={(e) => setDraft({ ...draft, requires_signature: e.target.checked, visible: e.target.checked || draft.visible })} />
                <span>{h.requiresSignature}</span>
              </label>
            </div>
          )}
          {draft.category === "discipline" && <p className="muted small">{h.disciplineHint}</p>}
          <div className="row">
            <button type="button" className="primary" disabled={!canAdd || busy} onClick={add}>
              {h.save}
            </button>
            <button type="button" onClick={() => setDraft(null)}>
              {h.cancel}
            </button>
          </div>
        </div>
      )}
      {shown.length === 0 && <p className="muted">{h.noRecords}</p>}
      {shown.map((r) => {
        const expired = r.expires_on && r.expires_on < today();
        return (
          <article key={r.id} className={`card stack-sm${r.category === "discipline" ? " warn-card" : ""}`}>
            <div className="row spread wrap">
              <div>
                <span className="small muted">
                  {h.categories[r.category]}
                  {r.discipline_level ? ` · ${h.levels[r.discipline_level]}` : ""}
                </span>
                <div>
                  <strong>{r.title}</strong>
                  {r.status === "pending_review" && <span className="pill warn">{h.pending}</span>}
                  {r.status === "rejected" && <span className="pill muted-pill">{h.refused}</span>}
                  {r.status === "archived" && <span className="pill muted-pill">{h.archived}</span>}
                  {!r.visible_to_employee && <span className="pill muted-pill">{h.managersOnly}</span>}
                  {r.requires_signature && !r.signed_at && <span className="pill warn">{h.waitingSignature}</span>}
                  {r.signed_at && <span className="pill ok">{h.signedOn(fmt.date(r.signed_at))}</span>}
                  {r.expires_on && <span className={`pill ${expired ? "warn" : "muted-pill"}`}>{expired ? h.expired(fmt.date(r.expires_on)) : h.expires(fmt.date(r.expires_on))}</span>}
                </div>
              </div>
              <span className="small muted">
                {fmt.date(r.created_at)} · {h.uploadedBy(author(r.created_by))}
              </span>
            </div>
            {r.body && <p className="pre small" style={{ margin: 0 }}>{r.body}</p>}
            {r.review_note && <p className="small muted">{r.review_note}</p>}
            {r.employee_comment && (
              <p className="small">
                <strong>{h.employeeComment} :</strong> {r.employee_comment}
              </p>
            )}
            <div className="row wrap">
              {r.storage_path && (
                <button type="button" className="link" onClick={() => run(() => openStored(r.storage_path!))}>
                  {r.file_name ?? h.file}
                </button>
              )}
              {r.signed_at && (
                <button type="button" className="link" onClick={() => setProof(proof === r.id ? null : r.id)}>
                  {h.signatureProof}
                </button>
              )}
              {r.status === "pending_review" && (
                <button type="button" className="link" onClick={() => setReviewing({ id: r.id, note: "", credentialId: creds.find((c) => c.name.toLowerCase().includes(r.category === "cpr" ? "rcr" : ""))?.id ?? "" })}>
                  {h.approve} / {h.refuse}
                </button>
              )}
              {!r.signed_at && r.status !== "pending_review" && r.category !== "discipline" && (
                <button type="button" className="link" onClick={() => setEditing(r)}>
                  {h.edit}
                </button>
              )}
              {r.status === "active" && (
                <button type="button" className="link" onClick={() => run(async () => void (await rpc("archive_person_record", { p_id: r.id, p_archived: true })))}>
                  {h.archive}
                </button>
              )}
              {r.status === "archived" && (
                <button type="button" className="link" onClick={() => run(async () => void (await rpc("archive_person_record", { p_id: r.id, p_archived: false })))}>
                  {h.restore}
                </button>
              )}
              {!r.signed_at && r.category !== "discipline" && (
                <button
                  type="button"
                  className="link danger"
                  onClick={() => window.confirm(h.confirmDelete) && run(async () => void (await rpc("delete_person_record", { p_id: r.id })))}
                >
                  {h.delete}
                </button>
              )}
            </div>
            {reviewing?.id === r.id && (
              <div className="subcard stack-sm">
                {r.expires_on && ["licence", "cpr", "certificate"].includes(r.category) && (
                  <label className="field" htmlFor={`cred-${r.id}`}>
                    <span>{h.updateCredential}</span>
                    <select id={`cred-${r.id}`} value={reviewing.credentialId} onChange={(e) => setReviewing({ ...reviewing, credentialId: e.target.value })}>
                      <option value="">{h.newCredential}</option>
                      {creds.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                          {c.expires_on ? ` · ${fmt.date(c.expires_on)}` : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label className="field" htmlFor={`note-${r.id}`}>
                  <span>{h.reasonOptional}</span>
                  <input id={`note-${r.id}`} maxLength={500} value={reviewing.note} onChange={(e) => setReviewing({ ...reviewing, note: e.target.value })} />
                </label>
                <div className="row">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await rpc("review_person_record", { p_id: r.id, p_approve: true, p_note: reviewing.note || null, p_credential_id: reviewing.credentialId || null });
                        setReviewing(null);
                      })
                    }
                  >
                    {h.approve}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await rpc("review_person_record", { p_id: r.id, p_approve: false, p_note: reviewing.note || null });
                        setReviewing(null);
                      })
                    }
                  >
                    {h.refuse}
                  </button>
                  <button type="button" className="link" onClick={() => setReviewing(null)}>
                    {h.cancel}
                  </button>
                </div>
              </div>
            )}
            {editing?.id === r.id && (
              <div className="subcard stack-sm">
                <div className="grid2">
                  <label className="field" htmlFor={`et-${r.id}`}>
                    <span>{h.title}</span>
                    <input id={`et-${r.id}`} maxLength={150} value={editing.title} onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
                  </label>
                  {r.category !== "note" && (
                    <label className="field" htmlFor={`ee-${r.id}`}>
                      <span>{h.expiresOn}</span>
                      <input id={`ee-${r.id}`} type="date" value={editing.expires_on ?? ""} onChange={(e) => setEditing({ ...editing, expires_on: e.target.value || null })} />
                    </label>
                  )}
                </div>
                <label className="field" htmlFor={`eb-${r.id}`}>
                  <span>{h.details}</span>
                  <textarea id={`eb-${r.id}`} rows={3} value={editing.body ?? ""} onChange={(e) => setEditing({ ...editing, body: e.target.value })} />
                </label>
                {r.category !== "note" && (
                  <div className="row wrap">
                    <label className="check">
                      <input type="checkbox" checked={editing.visible_to_employee || editing.requires_signature} disabled={editing.requires_signature} onChange={(e) => setEditing({ ...editing, visible_to_employee: e.target.checked })} />
                      <span>{h.visible}</span>
                    </label>
                    <label className="check">
                      <input type="checkbox" checked={editing.requires_signature} onChange={(e) => setEditing({ ...editing, requires_signature: e.target.checked })} />
                      <span>{h.requiresSignature}</span>
                    </label>
                  </div>
                )}
                <div className="row">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !editing.title.trim()}
                    onClick={() =>
                      run(async () => {
                        await rpc("update_person_record", {
                          p_id: r.id,
                          p_title: editing.title,
                          p_body: editing.body,
                          p_visible: editing.visible_to_employee,
                          p_requires_signature: editing.requires_signature,
                          p_expires_on: editing.expires_on,
                        });
                        setEditing(null);
                      })
                    }
                  >
                    {h.save}
                  </button>
                  <button type="button" onClick={() => setEditing(null)}>
                    {h.cancel}
                  </button>
                </div>
              </div>
            )}
            {proof === r.id && r.signed_at && (
              <div className="subcard stack-sm">
                <strong className="small">{h.signatureProof}</strong>
                {r.signature && <SignaturePath d={r.signature} />}
                <dl className="facts proof small">
                  <dt>{h.signedBy}</dt>
                  <dd>{r.signed_name}</dd>
                  <dt>{h.signedAt}</dt>
                  <dd>{fmt.dateTime(r.signed_at)}</dd>
                  {r.signed_device && (
                    <>
                      <dt>{h.device}</dt>
                      <dd>{r.signed_device}</dd>
                    </>
                  )}
                  {r.signed_sha256 && (
                    <>
                      <dt>{h.fingerprint}</dt>
                      <dd className="mono">
                        {r.signed_sha256}
                        {r.signed_sha256 === r.sha256 ? ` · ${h.fingerprintOk}` : ""}
                      </dd>
                    </>
                  )}
                </dl>
                <button type="button" className="link small" style={{ alignSelf: "flex-start", justifySelf: "start" }} onClick={() => window.print()}>
                  {h.print}
                </button>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- evaluations

function Evaluations({ personId, clinics, startKind }: { personId: string; clinics: { id: string; name: string }[]; startKind?: string }) {
  const { t, data } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [list, setList] = useState<Evaluation[]>([]);
  const [addenda, setAddenda] = useState<Addendum[]>([]);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [learning, setLearning] = useState<{ title: string; best_score: number | null; passed_at: string | null }[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [starting, setStarting] = useState<{ templateId: string; locationId: string; from: string; to: string } | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const [e, a, tp, pr] = await Promise.all([
      supabase.from("evaluations").select("*").eq("person_id", personId).order("created_at", { ascending: false }),
      supabase.from("evaluation_addenda").select("*").order("created_at"),
      supabase.from("evaluation_templates").select("*").eq("active", true).order("title"),
      supabase.from("course_progress").select("best_score, passed_at, courses(title)").eq("person_id", personId),
    ]);
    if (e.error) setError(friendly(e.error, t));
    setList((e.data as Evaluation[]) ?? []);
    setAddenda((a.data as Addendum[]) ?? []);
    setTemplates((tp.data as Template[]) ?? []);
    setLearning((((pr.data as unknown) as { best_score: number | null; passed_at: string | null; courses: { title: string } | null }[]) ?? []).map((x) => ({ title: x.courses?.title ?? "", best_score: x.best_score, passed_at: x.passed_at })));
  }, [personId, t]);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (startKind && templates.length && !starting && !openId) {
      const tpl = templates.find((x) => x.kind === startKind) ?? templates[0];
      setStarting({ templateId: tpl.id, locationId: clinics[0]?.id ?? "", from: "", to: today() });
    }
    // only once, when templates arrive
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templates.length]);

  async function create() {
    if (!starting) return;
    setError("");
    const { data: res, error: err } = await supabase.rpc("save_evaluation", {
      p_id: null,
      p_person_id: personId,
      p_template_id: starting.templateId,
      p_location_id: starting.locationId || null,
      p_period_start: starting.from || null,
      p_period_end: starting.to || null,
      p_scores: {},
      p_overall: null,
      p_strengths: null,
      p_goals: [],
    });
    if (err || !res?.ok) return setError(err ? friendly(err, t) : (res?.reason ?? t.error));
    setStarting(null);
    await load();
    setOpenId(res.id);
  }

  const open = list.find((e) => e.id === openId);
  if (open) {
    return (
      <EvaluationView
        ev={open}
        template={templates.find((x) => x.id === open.template_id)}
        addenda={addenda.filter((a) => a.evaluation_id === open.id)}
        learning={learning}
        onClose={() => {
          setOpenId(null);
          load();
        }}
        onChange={load}
      />
    );
  }
  return (
    <div className="stack">
      {error && <p className="error">{error}</p>}
      {templates.length === 0 ? (
        <p className="muted">{h.noTemplates}</p>
      ) : (
        <div className="row">
          <button type="button" className="primary" onClick={() => setStarting({ templateId: templates[0].id, locationId: clinics[0]?.id ?? "", from: "", to: today() })}>
            {h.newEvaluation}
          </button>
        </div>
      )}
      {starting && (
        <div className="card stack">
          <div className="grid2">
            <label className="field" htmlFor="ev-tpl">
              <span>{h.template}</span>
              <select id="ev-tpl" value={starting.templateId} onChange={(e) => setStarting({ ...starting, templateId: e.target.value })}>
                {templates.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="ev-loc">
              <span>{h.clinic}</span>
              <select id="ev-loc" value={starting.locationId} onChange={(e) => setStarting({ ...starting, locationId: e.target.value })}>
                {clinics.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field" htmlFor="ev-from">
              <span>{h.periodStart}</span>
              <input id="ev-from" type="date" value={starting.from} onChange={(e) => setStarting({ ...starting, from: e.target.value })} />
            </label>
            <label className="field" htmlFor="ev-to">
              <span>{h.periodEnd}</span>
              <input id="ev-to" type="date" value={starting.to} onChange={(e) => setStarting({ ...starting, to: e.target.value })} />
            </label>
          </div>
          <div className="row">
            <button type="button" className="primary" onClick={create}>
              {h.start}
            </button>
            <button type="button" onClick={() => setStarting(null)}>
              {h.cancel}
            </button>
          </div>
        </div>
      )}
      {list.length === 0 && !starting && <p className="muted">{h.noEvaluations}</p>}
      {list.map((e) => (
        <article key={e.id} className="card row spread wrap">
          <div>
            <strong>{e.title}</strong>
            <span className={`pill ${e.status === "acknowledged" ? "ok" : e.status === "shared" ? "muted-pill" : "warn"}`}>{h.status[e.status]}</span>
            <div className="small muted">
              {fmt.date(e.shared_at ?? e.created_at)}
              {e.average != null ? ` · ${h.average} ${Number(e.average).toFixed(1)}/5` : ""}
              {e.evaluator_id ? ` · ${personName(data?.persons.find((p) => p.id === e.evaluator_id))}` : ""}
            </div>
          </div>
          <button
            type="button"
            className="link"
            onClick={async () => {
              await load();
              setOpenId(e.id);
            }}
          >
            {h.open}
          </button>
        </article>
      ))}
    </div>
  );
}

function EvaluationView({
  ev,
  template,
  addenda,
  learning,
  onClose,
  onChange,
}: {
  ev: Evaluation;
  template: Template | undefined;
  addenda: Addendum[];
  learning: { title: string; best_score: number | null; passed_at: string | null }[];
  onClose: () => void;
  onChange: () => Promise<void>;
}) {
  const { t, data } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const editable = ev.status === "draft" || ev.status === "self_review";
  const [scores, setScores] = useState<Scores>(ev.scores ?? {});
  const [overall, setOverall] = useState(ev.overall_comment ?? "");
  const [strengths, setStrengths] = useState(ev.strengths ?? "");
  const [goals, setGoals] = useState<Goal[]>(ev.goals ?? []);
  const [prev, setPrev] = useState<Goal[]>(ev.previous_goals ?? []);
  const [addendum, setAddendum] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");

  const ratings = Object.values(scores)
    .map((s) => s.rating)
    .filter((r): r is number => r != null);
  const avg = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null;

  const call = async (fn: string, args: Record<string, unknown>, after?: () => void) => {
    setBusy(true);
    setError("");
    setMsg("");
    const { data: res, error: err } = await supabase.rpc(fn, args);
    setBusy(false);
    if (err || !res?.ok) {
      setError(err ? friendly(err, t) : (res?.reason ?? t.error));
      return false;
    }
    after?.();
    await onChange();
    return true;
  };
  const save = () =>
    call(
      "save_evaluation",
      {
        p_id: ev.id,
        p_person_id: null,
        p_template_id: null,
        p_location_id: ev.location_id,
        p_period_start: ev.period_start,
        p_period_end: ev.period_end,
        p_scores: scores,
        p_overall: overall,
        p_strengths: strengths,
        p_goals: goals.filter((g) => g.text.trim()),
        p_previous_goals: prev.map((g) => ({ id: g.id, result: g.result ?? null, note: g.note ?? null })),
      },
      () => setMsg(h.saved),
    );
  const setScore = (id: string, patch: Partial<{ rating: number | null; comment: string }>) =>
    setScores((s) => ({ ...s, [id]: { rating: s[id]?.rating ?? null, comment: s[id]?.comment ?? "", ...patch } }));

  return (
    <div className="stack evaluation">
      <div className="row spread wrap no-print">
        <button type="button" className="link" onClick={onClose}>
          ← {h.fileTabs.evaluations}
        </button>
        <button type="button" className="link" onClick={() => window.print()}>
          {h.print}
        </button>
      </div>
      <div className="card stack">
        <div className="row spread wrap">
          <div>
            <h2 style={{ margin: 0 }}>{ev.title}</h2>
            <p className="small muted" style={{ margin: 0 }}>
              {personName(data?.persons.find((p) => p.id === ev.person_id))}
              {ev.period_start && ev.period_end ? ` · ${fmt.date(ev.period_start)} – ${fmt.date(ev.period_end)}` : ev.period_end ? ` · ${fmt.date(ev.period_end)}` : ""}
              {ev.evaluator_id ? ` · ${h.evaluator} : ${personName(data?.persons.find((p) => p.id === ev.evaluator_id))}` : ""}
            </p>
          </div>
          <div className="stack-sm" style={{ alignItems: "flex-end" }}>
            <span className={`pill ${ev.status === "acknowledged" ? "ok" : "warn"}`}>{h.status[ev.status]}</span>
            {avg != null && (
              <strong>
                {h.average} {avg.toFixed(1)}/5
              </strong>
            )}
          </div>
        </div>
        {msg && <p className="notice">{msg}</p>}
        {error && <p className="error">{error}</p>}
        {prev.length > 0 && (
          <div className="stack-sm">
            <strong>{h.previousGoals}</strong>
            {prev.map((g, i) => (
              <div key={g.id} className="row wrap top">
                <span className="grow">{g.text}</span>
                {editable ? (
                  <>
                    <select aria-label={g.text} value={g.result ?? ""} onChange={(e) => setPrev(prev.map((x, j) => (j === i ? { ...x, result: (e.target.value || null) as Goal["result"] } : x)))}>
                      <option value="">—</option>
                      {(["met", "partly", "not_met"] as const).map((r) => (
                        <option key={r} value={r}>
                          {h.results[r]}
                        </option>
                      ))}
                    </select>
                    <input aria-label={h.resultNote} placeholder={h.resultNote} value={g.note ?? ""} onChange={(e) => setPrev(prev.map((x, j) => (j === i ? { ...x, note: e.target.value } : x)))} />
                  </>
                ) : (
                  <span className="small">
                    {g.result ? h.results[g.result] : "—"}
                    {g.note ? ` · ${g.note}` : ""}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
        <div className="stack-sm">
          <strong>{h.criteria}</strong>
          {ev.criteria.map((c) => {
            const s = scores[c.id];
            const self = ev.self_scores?.[c.id];
            return (
              <div key={c.id} className="criterion">
                <div className="row spread wrap">
                  <span>{c.label}</span>
                  <Stars value={s?.rating} label={c.label} na={h.notApplicable} onChange={editable ? (v) => setScore(c.id, { rating: v }) : undefined} />
                </div>
                {ev.self_submitted_at && self && <span className="small muted">{h.selfRating(self.rating)}</span>}
                {editable ? (
                  <input aria-label={`${c.label} · ${h.comment}`} placeholder={h.comment} maxLength={2000} value={s?.comment ?? ""} onChange={(e) => setScore(c.id, { comment: e.target.value })} />
                ) : (
                  s?.comment && <p className="small" style={{ margin: 0 }}>{s.comment}</p>
                )}
              </div>
            );
          })}
        </div>
        {ev.self_submitted_at && ev.self_comment && (
          <p className="small">
            <strong>{h.selfComment} :</strong> {ev.self_comment}
          </p>
        )}
        {editable ? (
          <>
            <label className="field" htmlFor="ev-strengths">
              <span>{h.strengths}</span>
              <textarea id="ev-strengths" rows={2} maxLength={3000} value={strengths} onChange={(e) => setStrengths(e.target.value)} />
            </label>
            <label className="field" htmlFor="ev-overall">
              <span>{h.overall}</span>
              <textarea id="ev-overall" rows={4} maxLength={5000} value={overall} onChange={(e) => setOverall(e.target.value)} />
            </label>
            <div className="stack-sm">
              <strong>{h.goals}</strong>
              {goals.map((g, i) => (
                <div key={g.id} className="row">
                  <input className="grow" aria-label={h.goals} maxLength={500} value={g.text} onChange={(e) => setGoals(goals.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))} />
                  <button type="button" className="link small" onClick={() => setGoals(goals.filter((_, j) => j !== i))}>
                    {h.remove}
                  </button>
                </div>
              ))}
              <button type="button" className="link small" style={{ alignSelf: "flex-start", justifySelf: "start" }} onClick={() => setGoals([...goals, { id: newId(), text: "" }])}>
                {h.addGoal}
              </button>
            </div>
            <div className="row wrap no-print">
              <button type="button" disabled={busy} onClick={save}>
                {h.saveDraft}
              </button>
              {ev.status === "draft" && template?.allow_self && (
                <button type="button" disabled={busy} onClick={async () => (await save()) && call("request_self_evaluation", { p_id: ev.id })}>
                  {h.askSelf}
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={busy || ratings.length === 0}
                onClick={async () => window.confirm(h.confirmShare) && (await save()) && call("share_evaluation", { p_id: ev.id }, onClose)}
              >
                {h.share}
              </button>
              <button type="button" className="link danger" disabled={busy} onClick={() => window.confirm(h.confirmDeleteDraft) && call("delete_evaluation", { p_id: ev.id }, onClose)}>
                {h.deleteDraft}
              </button>
            </div>
          </>
        ) : (
          <>
            {ev.strengths && (
              <p>
                <strong>{h.strengths} :</strong> {ev.strengths}
              </p>
            )}
            {ev.overall_comment && (
              <p className="pre">
                <strong>{h.overall} :</strong> {ev.overall_comment}
              </p>
            )}
            {ev.goals.length > 0 && (
              <div>
                <strong>{h.goals}</strong>
                <ul>
                  {ev.goals.map((g) => (
                    <li key={g.id}>{g.text}</li>
                  ))}
                </ul>
              </div>
            )}
            <p className="small muted">
              {ev.shared_at && h.sharedOn(fmt.date(ev.shared_at))}
              {ev.acknowledged_at && ` · ${h.readOn(fmt.date(ev.acknowledged_at))}`}
            </p>
            {ev.employee_comment && (
              <p className="subcard">
                <strong>{h.employeeComment} :</strong> {ev.employee_comment}
              </p>
            )}
            {addenda.length > 0 && (
              <div className="stack-sm">
                <strong>{h.addenda}</strong>
                {addenda.map((a) => (
                  <p key={a.id} className="small subcard" style={{ margin: 0 }}>
                    {fmt.date(a.created_at)} · {personName(data?.persons.find((p) => p.id === a.author_id))} — {a.body}
                  </p>
                ))}
              </div>
            )}
            <div className="row top no-print">
              <label className="field grow" htmlFor="ev-add">
                <span>{h.addAddendum}</span>
                <textarea id="ev-add" rows={2} maxLength={3000} value={addendum} onChange={(e) => setAddendum(e.target.value)} />
              </label>
              <button type="button" disabled={busy || !addendum.trim()} onClick={() => call("add_evaluation_addendum", { p_id: ev.id, p_body: addendum }, () => setAddendum(""))}>
                {h.addendum}
              </button>
            </div>
          </>
        )}
      </div>
      {learning.length > 0 && (
        <div className="card stack-sm no-print">
          <strong>{h.learning}</strong>
          {learning.map((l, i) => (
            <span key={i} className="small">
              {l.title} · {h.bestScore(l.best_score)}
              {l.passed_at ? ` · ${h.passed} ${fmt.date(l.passed_at)}` : ""}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- checklist, badges for one person

function Checklist({ personId }: { personId: string }) {
  const { t } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [items, setItems] = useState<{ id: string; title: string; category: string | null; done: boolean; manual: boolean; checked_at: string | null }[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const { data, error: err } = await supabase.rpc("person_checklist", { p_person_id: personId });
    if (err) setError(friendly(err, t));
    setItems(data?.items ?? []);
  }, [personId, t]);
  useEffect(() => {
    load();
  }, [load]);
  if (!items) return <p className="muted">{t.loading}</p>;
  const done = items.filter((i) => i.done).length;
  return (
    <div className="card stack">
      {error && <p className="error">{error}</p>}
      {items.length === 0 ? (
        <p className="muted">{h.noChecklist}</p>
      ) : (
        <>
          <div className="meter" aria-label={`${done}/${items.length}`}>
            <span style={{ width: `${Math.round((100 * done) / items.length)}%` }} />
          </div>
          <p className="small muted">{h.checklistHint}</p>
          {items.map((i) => (
            <label key={i.id} className="check">
              <input
                type="checkbox"
                checked={i.done}
                disabled={i.done && !i.manual}
                onChange={async (e) => {
                  const checked = e.target.checked;
                  setItems(items.map((x) => (x.id === i.id ? { ...x, done: checked, manual: checked, checked_at: new Date().toISOString() } : x)));
                  await supabase.rpc("check_onboarding_item", { p_person_id: personId, p_item_id: i.id, p_done: checked });
                  load();
                }}
              />
              <span>
                {i.title}
                {i.done && <span className="small muted"> · {i.manual ? `${h.byHand} ${fmt.date(i.checked_at)}` : h.fromFile}</span>}
              </span>
            </label>
          ))}
        </>
      )}
    </div>
  );
}

function useBadgeCatalog() {
  const [badges, setBadges] = useState<Badge[]>([]);
  useEffect(() => {
    supabase
      .from("badges")
      .select("code, category, title_fr, title_en, milestone")
      .order("sort")
      .then(({ data }) => setBadges((data as Badge[]) ?? []));
  }, []);
  return badges;
}

function PersonBadges({ personId }: { personId: string }) {
  const { lang } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const catalog = useBadgeCatalog();
  const [earned, setEarned] = useState<{ badge_code: string; earned_at: string }[]>([]);
  const [kudos, setKudos] = useState<{ id: string; kind: string; note: string | null; from_person_id: string | null; created_at: string }[]>([]);
  const { data } = useSession();
  useEffect(() => {
    supabase
      .from("person_badges")
      .select("badge_code, earned_at")
      .eq("person_id", personId)
      .then(({ data: d }) => setEarned((d as { badge_code: string; earned_at: string }[]) ?? []));
    supabase
      .from("kudos")
      .select("id, kind, note, from_person_id, created_at")
      .eq("to_person_id", personId)
      .order("created_at", { ascending: false })
      .then(({ data: d }) => setKudos((d as typeof kudos) ?? []));
  }, [personId]);
  const title = (code: string) => {
    const b = catalog.find((x) => x.code === code);
    return b ? (lang === "fr" ? b.title_fr : b.title_en) : code;
  };
  return (
    <div className="stack">
      <div className="card stack-sm">
        {earned.length === 0 && <p className="muted">{h.noBadges}</p>}
        <div className="badge-wall">
          {earned
            .sort((a, b) => b.earned_at.localeCompare(a.earned_at))
            .map((b) => (
              <div key={b.badge_code} className="badge-chip">
                <strong>{title(b.badge_code)}</strong>
                <span className="small muted">{fmt.date(b.earned_at)}</span>
              </div>
            ))}
        </div>
      </div>
      {kudos.length > 0 && (
        <div className="card stack-sm">
          <strong>{h.recognition}</strong>
          {kudos.map((k) => (
            <span key={k.id} className="small">
              {fmt.date(k.created_at)} · {h.kudosKinds[k.kind]} · {h.from(personName(data?.persons.find((p) => p.id === k.from_person_id)))}
              {k.note ? ` — ${k.note}` : ""}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- lists across people

function Due({ onStart }: { onStart: (personId: string, kind: string) => void }) {
  const { t } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [list, setList] = useState<{ person_id: string; name: string; kind: string; due_on: string }[] | null>(null);
  useEffect(() => {
    supabase.rpc("evaluations_due").then(({ data }) => setList(data ?? []));
  }, []);
  if (!list) return <p className="muted">{t.loading}</p>;
  return (
    <div className="card stack">
      {list.length === 0 && <p className="muted">{h.noneDue}</p>}
      {list.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>{h.name}</th>
              <th>{h.kind}</th>
              <th>{h.dueOn}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((d) => (
              <tr key={`${d.person_id}-${d.kind}-${d.due_on}`} className={d.due_on < today() ? "warn-row" : ""}>
                <td>{d.name}</td>
                <td>{h.dueKinds[d.kind] ?? d.kind}</td>
                <td>
                  {fmt.date(d.due_on)}
                  {d.due_on < today() && <span className="pill warn">{h.late}</span>}
                </td>
                <td>
                  <button type="button" className="link" onClick={() => onStart(d.person_id, d.kind)}>
                    {h.start}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Expiring({ onOpen }: { onOpen: (personId: string) => void }) {
  const { t } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [list, setList] = useState<{ kind: string; id: string; person_id: string; name: string; title: string; expires_on: string; blocks_scheduling: boolean }[] | null>(null);
  useEffect(() => {
    supabase.rpc("hr_expiring", { p_days: 60 }).then(({ data }) => setList(data ?? []));
  }, []);
  if (!list) return <p className="muted">{t.loading}</p>;
  return (
    <div className="card stack">
      {list.length === 0 && <p className="muted">{h.noneExpiring}</p>}
      {list.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>{h.name}</th>
              <th>{h.title}</th>
              <th>{h.expiresOn}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.map((x) => (
              <tr key={`${x.kind}-${x.id}`} className={x.expires_on < today() ? "warn-row" : ""}>
                <td>{x.name}</td>
                <td>
                  {x.title}
                  {x.blocks_scheduling && <span className="pill muted-pill">{h.blocksScheduling}</span>}
                </td>
                <td>{x.expires_on < today() ? h.expired(fmt.date(x.expires_on)) : fmt.date(x.expires_on)}</td>
                <td>
                  <button type="button" className="link" onClick={() => onOpen(x.person_id)}>
                    {h.open}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

interface QuizToReview {
  id: string;
  title: string;
  description: string | null;
  author: string;
  quiz: { id: string; type?: string; question: string; choices: string[]; answer?: number; answers?: number[]; explanation?: string | null }[];
  created_at: string;
}

function Review({ onChange, onOpen }: { onChange: () => void; onOpen: (personId: string) => void }) {
  const { t, data } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [docs, setDocs] = useState<RecordRow[]>([]);
  const [quizzes, setQuizzes] = useState<QuizToReview[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const [d, q] = await Promise.all([
      supabase.from("person_records").select("*").eq("status", "pending_review").order("created_at"),
      supabase.rpc("quizzes_to_review"),
    ]);
    setDocs((d.data as RecordRow[]) ?? []);
    setQuizzes((q.data as QuizToReview[]) ?? []);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const decide = async (fn: string, id: string, approve: boolean) => {
    setError("");
    const { data: res, error: err } = await supabase.rpc(fn, { p_id: id, p_approve: approve, p_note: notes[id] || null });
    if (err || !res?.ok) setError(err ? friendly(err, t) : (res?.reason ?? t.error));
    await load();
    onChange();
  };
  return (
    <div className="stack">
      {error && <p className="error">{error}</p>}
      <div className="card stack">
        <h2>{h.documentsToReview}</h2>
        {docs.length === 0 && <p className="muted">{h.nothingToReview}</p>}
        {docs.map((r) => (
          <div key={r.id} className="subcard stack-sm">
            <div className="row spread wrap">
              <span>
                <strong>{personName(data?.persons.find((p) => p.id === r.person_id))}</strong> · {h.categories[r.category]} · {r.title}
                {r.expires_on && <span className="pill muted-pill">{h.expires(fmt.date(r.expires_on))}</span>}
              </span>
              <span className="small muted">{fmt.date(r.created_at)}</span>
            </div>
            <div className="row wrap">
              {r.storage_path && (
                <button type="button" className="link" onClick={() => openStored(r.storage_path!).catch((e) => setError(friendly(e, t)))}>
                  {r.file_name ?? h.file}
                </button>
              )}
              <button type="button" className="link" onClick={() => onOpen(r.person_id)}>
                {h.fileTabs.file}
              </button>
            </div>
            <div className="row wrap">
              <input aria-label={h.reasonOptional} placeholder={h.reasonOptional} value={notes[r.id] ?? ""} onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })} />
              <button type="button" className="primary" onClick={() => decide("review_person_record", r.id, true)}>
                {h.approve}
              </button>
              <button type="button" onClick={() => decide("review_person_record", r.id, false)}>
                {h.refuse}
              </button>
            </div>
          </div>
        ))}
      </div>
      <div className="card stack">
        <h2>{h.quizzesToReview}</h2>
        {quizzes.length === 0 && <p className="muted">{h.nothingToReview}</p>}
        {quizzes.map((q) => (
          <div key={q.id} className="subcard stack-sm">
            <div className="row spread wrap">
              <span>
                <strong>{q.title}</strong> · {h.by(q.author)} · {h.questions(q.quiz.length)}
              </span>
              <span className="small muted">{fmt.date(q.created_at)}</span>
            </div>
            {q.description && <p className="small muted">{q.description}</p>}
            <ol className="small">
              {q.quiz.map((x) => {
                const right = x.type === "multi" ? (x.answers ?? []) : [x.answer ?? -1];
                return (
                  <li key={x.id}>
                    {x.question}
                    <ul>
                      {x.choices.map((c, i) => (
                        <li key={i} className={right.includes(i) ? "ok-text" : ""}>
                          {c}
                          {right.includes(i) ? ` ✓ ${h.rightAnswer}` : ""}
                        </li>
                      ))}
                    </ul>
                    {x.explanation && (
                      <span className="muted">
                        {h.why} : {x.explanation}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
            <div className="row wrap">
              <input aria-label={h.reasonOptional} placeholder={h.reasonOptional} value={notes[q.id] ?? ""} onChange={(e) => setNotes({ ...notes, [q.id]: e.target.value })} />
              <button type="button" className="primary" onClick={() => decide("review_quiz", q.id, true)}>
                {h.approve}
              </button>
              <button type="button" onClick={() => decide("review_quiz", q.id, false)}>
                {h.refuse}
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- templates and checklist items

function Templates() {
  const { t, lang } = useSession();
  const h = useHrText();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [items, setItems] = useState<{ id: string; title: string; category: string | null; needs_signature: boolean; sort: number; active: boolean; stage: "onboarding" | "offboarding"; auto_check: string | null }[]>([]);
  const [edit, setEdit] = useState<(Omit<Template, "id"> & { id: string | null }) | null>(null);
  const [newItem, setNewItem] = useState<{ title: string; category: string; needs_signature: boolean; stage: "onboarding" | "offboarding"; auto_check: string } | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const [a, b] = await Promise.all([
      supabase.from("evaluation_templates").select("*").order("title"),
      supabase.from("onboarding_items").select("*").order("sort").order("title"),
    ]);
    if (a.error) setError(friendly(a.error, t));
    setTemplates((a.data as Template[]) ?? []);
    setItems((b.data as typeof items) ?? []);
  }, [t]);
  useEffect(() => {
    load();
  }, [load]);
  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      await fn();
      await load();
    } catch (e) {
      setError(friendly(e, t));
    }
  };
  const sug = suggestions[lang];

  return (
    <div className="stack-lg">
      {error && <p className="error">{error}</p>}
      <div className="card stack">
        <div className="row spread wrap">
          <h2>{h.evaluationTemplates}</h2>
          <div className="row">
            <button type="button" onClick={() => setEdit({ id: null, title: "", kind: "other", criteria: [{ id: newId(), label: "" }], allow_self: false, active: true })}>
              {h.newTemplate}
            </button>
            {templates.length === 0 && (
              <button
                type="button"
                onClick={() =>
                  run(async () =>
                    must(
                      await supabase.from("evaluation_templates").insert(
                        sug.templates.map((x) => ({ title: x.title, kind: x.kind, allow_self: x.allow_self, criteria: x.criteria.map((label) => ({ id: newId(), label })) })),
                      ),
                    ),
                  )
                }
              >
                {h.suggested}
              </button>
            )}
          </div>
        </div>
        {edit && (
          <div className="subcard stack">
            <div className="grid2">
              <label className="field" htmlFor="tpl-title">
                <span>{h.title}</span>
                <input id="tpl-title" maxLength={120} value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} />
              </label>
              <label className="field" htmlFor="tpl-kind">
                <span>{h.kind}</span>
                <select id="tpl-kind" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value as Template["kind"] })}>
                  {(["probation", "annual", "other"] as const).map((k) => (
                    <option key={k} value={k}>
                      {h.kinds[k]}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <strong className="small">{h.criteria}</strong>
            {edit.criteria.map((c, i) => (
              <div key={c.id} className="row">
                <input className="grow" aria-label={`${h.criteria} ${i + 1}`} maxLength={150} value={c.label} onChange={(e) => setEdit({ ...edit, criteria: edit.criteria.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
                <button type="button" className="link small" onClick={() => setEdit({ ...edit, criteria: edit.criteria.filter((_, j) => j !== i) })}>
                  {h.remove}
                </button>
              </div>
            ))}
            <button type="button" className="link small" style={{ alignSelf: "flex-start", justifySelf: "start" }} onClick={() => setEdit({ ...edit, criteria: [...edit.criteria, { id: newId(), label: "" }] })}>
              {h.addCriterion}
            </button>
            <label className="check">
              <input type="checkbox" checked={edit.allow_self} onChange={(e) => setEdit({ ...edit, allow_self: e.target.checked })} />
              <span>{h.allowSelf}</span>
            </label>
            <label className="check">
              <input type="checkbox" checked={edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked })} />
              <span>{h.active}</span>
            </label>
            <div className="row">
              <button
                type="button"
                className="primary"
                disabled={!edit.title.trim() || !edit.criteria.some((c) => c.label.trim())}
                onClick={() =>
                  run(async () => {
                    const row = { title: edit.title.trim(), kind: edit.kind, allow_self: edit.allow_self, active: edit.active, criteria: edit.criteria.filter((c) => c.label.trim()) };
                    if (edit.id) must(await supabase.from("evaluation_templates").update(row).eq("id", edit.id));
                    else must(await supabase.from("evaluation_templates").insert(row));
                    setEdit(null);
                  })
                }
              >
                {h.save}
              </button>
              <button type="button" onClick={() => setEdit(null)}>
                {h.cancel}
              </button>
            </div>
          </div>
        )}
        {templates.map((x) => (
          <div key={x.id} className="row spread wrap">
            <span>
              <strong>{x.title}</strong> · {h.kinds[x.kind]} · {x.criteria.length} {h.criteria.toLowerCase()}
              {!x.active && <span className="pill muted-pill">{h.archived}</span>}
            </span>
            <button type="button" className="link" onClick={() => setEdit({ ...x })}>
              {h.edit}
            </button>
          </div>
        ))}
      </div>

      {(["onboarding", "offboarding"] as const).map((stage) => {
        const list = items.filter((i) => i.stage === stage);
        return (
          <div key={stage} className="card stack">
            <div className="row spread wrap">
              <h2>{stage === "onboarding" ? h.checklistItems : h.departureList}</h2>
              <div className="row">
                <button type="button" onClick={() => setNewItem({ title: "", category: "", needs_signature: false, stage, auto_check: "" })}>
                  {h.newItem}
                </button>
                {list.length === 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      run(async () =>
                        must(
                          await supabase
                            .from("onboarding_items")
                            .insert(
                              (stage === "onboarding"
                                ? sug.items.map((x, i) => ({ title: x.title, category: x.category, needs_signature: x.needs_signature, auto_check: null, sort: i + 1, stage }))
                                : sug.offboarding.map((x, i) => ({ title: x.title, category: null, needs_signature: false, auto_check: x.auto_check, sort: i + 1, stage }))) as Record<string, unknown>[],
                            ),
                        ),
                      )
                    }
                  >
                    {stage === "onboarding" ? h.suggestedItems : h.suggestedDeparture}
                  </button>
                )}
              </div>
            </div>
            {stage === "onboarding" && <p className="small muted">{h.checklistHint}</p>}
            {newItem?.stage === stage && (
              <div className="subcard row wrap top">
                <label className="field grow" htmlFor={`it-title-${stage}`}>
                  <span>{h.title}</span>
                  <input id={`it-title-${stage}`} maxLength={150} value={newItem.title} onChange={(e) => setNewItem({ ...newItem, title: e.target.value })} />
                </label>
                {stage === "onboarding" ? (
                  <>
                    <label className="field" htmlFor="it-cat">
                      <span>{h.autoCategory}</span>
                      <select id="it-cat" value={newItem.category} onChange={(e) => setNewItem({ ...newItem, category: e.target.value })}>
                        <option value="">{h.byHandOnly}</option>
                        {RECORD_CATEGORIES.filter((c) => c !== "note" && c !== "discipline").map((c) => (
                          <option key={c} value={c}>
                            {h.categories[c]}
                          </option>
                        ))}
                      </select>
                    </label>
                    {newItem.category && (
                      <label className="check">
                        <input type="checkbox" checked={newItem.needs_signature} onChange={(e) => setNewItem({ ...newItem, needs_signature: e.target.checked })} />
                        <span>{h.needsSignature}</span>
                      </label>
                    )}
                  </>
                ) : (
                  <label className="check">
                    <input type="checkbox" checked={newItem.auto_check === "access_revoked"} onChange={(e) => setNewItem({ ...newItem, auto_check: e.target.checked ? "access_revoked" : "" })} />
                    <span>{h.autoAccessOption}</span>
                  </label>
                )}
                <button
                  type="button"
                  className="primary"
                  disabled={!newItem.title.trim()}
                  onClick={() =>
                    run(async () => {
                      must(
                        await supabase.from("onboarding_items").insert({
                          title: newItem.title.trim(),
                          stage,
                          category: stage === "onboarding" ? newItem.category || null : null,
                          needs_signature: stage === "onboarding" && !!newItem.category && newItem.needs_signature,
                          auto_check: stage === "offboarding" ? newItem.auto_check || null : null,
                          sort: list.length + 1,
                        }),
                      );
                      setNewItem(null);
                    })
                  }
                >
                  {h.save}
                </button>
              </div>
            )}
            {list.map((i) => (
              <div key={i.id} className="row spread wrap">
                <span className={i.active ? "" : "muted"}>
                  {i.title}
                  {i.category && (
                    <span className="small muted">
                      {" "}
                      · {h.categories[i.category]}
                      {i.needs_signature ? ` · ${h.needsSignature}` : ""}
                    </span>
                  )}
                  {i.auto_check === "access_revoked" && <span className="small muted"> · {h.autoAccess}</span>}
                </span>
                <label className="check small">
                  <input type="checkbox" checked={i.active} onChange={(e) => run(async () => must(await supabase.from("onboarding_items").update({ active: e.target.checked }).eq("id", i.id)))} />
                  <span>{h.active}</span>
                </label>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- report and badges

function Report() {
  const { data } = useSession();
  const h = useHrText();
  const [templates, setTemplates] = useState<Template[]>([]);
  const [tplId, setTplId] = useState("");
  const [rows, setRows] = useState<{ location_id: string | null; criterion_id: string; average: number; count: number }[]>([]);
  useEffect(() => {
    supabase
      .from("evaluation_templates")
      .select("*")
      .order("title")
      .then(({ data: d }) => {
        const list = (d as Template[]) ?? [];
        setTemplates(list);
        if (list[0]) setTplId(list[0].id);
      });
  }, []);
  useEffect(() => {
    if (!tplId) return;
    supabase.rpc("evaluation_report", { p_template_id: tplId }).then(({ data: d }) => setRows(d ?? []));
  }, [tplId]);
  const tpl = templates.find((x) => x.id === tplId);
  const locIds = useMemo(() => [...new Set(rows.map((r) => r.location_id ?? ""))], [rows]);
  const cell = (crit: string, loc: string | null) => rows.find((r) => r.criterion_id === crit && (r.location_id ?? "") === (loc ?? ""));
  const all = (crit: string) => {
    const rs = rows.filter((r) => r.criterion_id === crit);
    const n = rs.reduce((a, r) => a + Number(r.count), 0);
    return n ? rs.reduce((a, r) => a + Number(r.average) * Number(r.count), 0) / n : null;
  };
  return (
    <div className="card stack">
      <p className="small muted">{h.reportHint}</p>
      <label className="field" htmlFor="rep-tpl" style={{ maxWidth: 360 }}>
        <span>{h.template}</span>
        <select id="rep-tpl" value={tplId} onChange={(e) => setTplId(e.target.value)}>
          {templates.map((x) => (
            <option key={x.id} value={x.id}>
              {x.title}
            </option>
          ))}
        </select>
      </label>
      {tpl && rows.length === 0 && <p className="muted">{h.noData}</p>}
      {tpl && rows.length > 0 && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{h.criteria}</th>
                {locIds.map((l) => (
                  <th key={l}>{data?.locations.find((x) => x.id === l)?.name ?? "—"}</th>
                ))}
                <th>{h.allClinics}</th>
              </tr>
            </thead>
            <tbody>
              {tpl.criteria.map((c) => (
                <tr key={c.id}>
                  <td>{c.label}</td>
                  {locIds.map((l) => {
                    const v = cell(c.id, l || null);
                    return (
                      <td key={l} className="num">
                        {v ? `${Number(v.average).toFixed(1)} (${v.count})` : "—"}
                      </td>
                    );
                  })}
                  <td className="num strong">{all(c.id)?.toFixed(1) ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function TeamBadges() {
  const { lang, data } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const catalog = useBadgeCatalog();
  const [list, setList] = useState<{ person_id: string; name: string; code: string; earned_at: string }[]>([]);
  const [clinic, setClinic] = useState<{ location_id: string; badge_code: string; period: string }[]>([]);
  useEffect(() => {
    supabase.rpc("team_badges", { p_days: 90 }).then(({ data: d }) => setList(d ?? []));
    supabase
      .from("location_badges")
      .select("location_id, badge_code, period")
      .order("period", { ascending: false })
      .then(({ data: d }) => setClinic((d as typeof clinic) ?? []));
  }, []);
  const b = (code: string) => catalog.find((x) => x.code === code);
  const title = (code: string) => (b(code) ? (lang === "fr" ? b(code)!.title_fr : b(code)!.title_en) : code);
  const milestones = list.filter((x) => b(x.code)?.milestone);
  return (
    <div className="stack">
      {milestones.length > 0 && (
        <div className="card stack-sm notice-card">
          <h2>{h.milestones}</h2>
          <p className="small muted">{h.milestoneHint}</p>
          {milestones.map((m) => (
            <span key={`${m.person_id}-${m.code}`}>
              <strong>{m.name}</strong> · {title(m.code)} · {fmt.date(m.earned_at)}
            </span>
          ))}
        </div>
      )}
      <div className="card stack-sm">
        <h2>{h.recentBadges}</h2>
        {list.length === 0 && <p className="muted">{h.noBadges}</p>}
        {list.map((x) => (
          <span key={`${x.person_id}-${x.code}`} className="small">
            {fmt.date(x.earned_at)} · <strong>{x.name}</strong> · {title(x.code)}
          </span>
        ))}
      </div>
      {clinic.length > 0 && (
        <div className="card stack-sm">
          <h2>{h.clinicBadges}</h2>
          {clinic.map((c) => (
            <span key={`${c.location_id}-${c.badge_code}-${c.period}`} className="small">
              {c.period} · <strong>{data?.locations.find((l) => l.id === c.location_id)?.name}</strong> · {title(c.badge_code)}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- information, departure, birthdays

interface Profile {
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  address_line: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
  emergency_name: string | null;
  emergency_relation: string | null;
  emergency_phone: string | null;
  birthday_month: number | null;
  birthday_day: number | null;
  share_birthday: boolean;
  updated_at: string | null;
  updated_by: string | null;
}
const PROFILE_FIELDS = ["phone", "address_line", "city", "province", "postal_code", "emergency_name", "emergency_relation", "emergency_phone"] as const;

function useMonths() {
  const { lang } = useSession();
  return useMemo(() => Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleDateString(lang === "fr" ? "fr-CA" : "en-CA", { month: "long" })), [lang]);
}

function Info({ personId }: { personId: string }) {
  const { t } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const months = useMonths();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [edit, setEdit] = useState<Profile | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    const { data, error: err } = await supabase.rpc("person_profile", { p_person_id: personId });
    if (err || !data?.ok) setError(err ? friendly(err, t) : t.error);
    setProfile(data?.profile ?? null);
  }, [personId, t]);
  useEffect(() => {
    load();
  }, [load]);
  if (!profile) return <p className="muted">{t.loading}</p>;
  const label: Record<(typeof PROFILE_FIELDS)[number], string> = {
    phone: h.phone,
    address_line: h.address,
    city: h.city,
    province: h.province,
    postal_code: h.postalCode,
    emergency_name: `${h.emergency} · ${h.emergencyName}`,
    emergency_relation: `${h.emergency} · ${h.emergencyRelation}`,
    emergency_phone: `${h.emergency} · ${h.emergencyPhone}`,
  };
  const empty = PROFILE_FIELDS.every((f) => !profile[f]) && !profile.birthday_month;
  async function save() {
    if (!edit) return;
    setError("");
    const { data, error: err } = await supabase.rpc("update_person_profile", { p_person_id: personId, p: edit });
    if (err || !data?.ok) return setError(err ? friendly(err, t) : (data?.reason ?? t.error));
    setEdit(null);
    setMsg(h.saved);
    load();
  }
  if (edit) {
    return (
      <div className="card stack">
        {error && <p className="error">{error}</p>}
        <div className="grid2">
          {PROFILE_FIELDS.map((f) => (
            <label key={f} className="field" htmlFor={`pf-${f}`}>
              <span>{label[f]}</span>
              <input id={`pf-${f}`} maxLength={200} value={edit[f] ?? ""} onChange={(e) => setEdit({ ...edit, [f]: e.target.value })} />
            </label>
          ))}
          <label className="field" htmlFor="pf-month">
            <span>
              {h.birthday} · {h.month}
            </span>
            <select id="pf-month" value={edit.birthday_month ?? ""} onChange={(e) => setEdit({ ...edit, birthday_month: e.target.value ? Number(e.target.value) : null })}>
              <option value="">—</option>
              {months.map((m, i) => (
                <option key={i} value={i + 1}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label className="field" htmlFor="pf-day">
            <span>
              {h.birthday} · {h.day}
            </span>
            <input id="pf-day" type="number" min={1} max={31} value={edit.birthday_day ?? ""} onChange={(e) => setEdit({ ...edit, birthday_day: e.target.value ? Number(e.target.value) : null })} />
          </label>
        </div>
        <label className="check">
          <input type="checkbox" checked={edit.share_birthday} onChange={(e) => setEdit({ ...edit, share_birthday: e.target.checked })} />
          <span>{h.shareBirthday}</span>
        </label>
        <div className="row">
          <button type="button" className="primary" onClick={save}>
            {h.save}
          </button>
          <button type="button" onClick={() => setEdit(null)}>
            {h.cancel}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="card stack">
      {msg && <p className="notice">{msg}</p>}
      {error && <p className="error">{error}</p>}
      {empty && <p className="muted">{h.noInfo}</p>}
      <dl className="facts proof">
        <dt>{h.email}</dt>
        <dd>{profile.email ?? "—"}</dd>
        <dt>{h.phone}</dt>
        <dd>{profile.phone ?? "—"}</dd>
        <dt>{h.address}</dt>
        <dd>{[profile.address_line, profile.city, profile.province, profile.postal_code].filter(Boolean).join(", ") || "—"}</dd>
        <dt>{h.emergency}</dt>
        <dd>{[profile.emergency_name, profile.emergency_relation, profile.emergency_phone].filter(Boolean).join(" · ") || "—"}</dd>
        <dt>{h.birthday}</dt>
        <dd>
          {profile.birthday_month ? `${profile.birthday_day} ${months[profile.birthday_month - 1]}` : "—"}
          {profile.birthday_month && !profile.share_birthday ? ` · ${h.notShared}` : ""}
        </dd>
      </dl>
      {profile.updated_at && <p className="small muted">{h.updated(fmt.date(profile.updated_at), profile.updated_by ?? "")}</p>}
      <button type="button" style={{ justifySelf: "start", alignSelf: "flex-start" }} onClick={() => setEdit({ ...profile })}>
        {h.edit}
      </button>
    </div>
  );
}

interface OffboardingState {
  offboarding: { last_day: string; reason: string; notes: string | null; revoke_access_on: string | null; started_by: string | null; started_at: string; completed_at: string | null } | null;
  access_revoked_at: string | null;
  access_revoked_by: string | null;
  has_login: boolean;
  items: { id: string; title: string; auto_check: string | null; done: boolean; manual: boolean; checked_at: string | null }[];
}

function Departure({ personId }: { personId: string }) {
  const { t } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const [state, setState] = useState<OffboardingState | null>(null);
  const [form, setForm] = useState({ last_day: today(), reason: "resignation", notes: "", revoke: "after_last_day" });
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    const { data, error: err } = await supabase.rpc("person_offboarding", { p_person_id: personId });
    if (err || !data?.ok) return setError(err ? friendly(err, t) : t.error);
    setState(data as OffboardingState);
  }, [personId, t]);
  useEffect(() => {
    load();
  }, [load]);
  const call = async (fn: string, args: Record<string, unknown>, done?: (res: Record<string, unknown>) => void) => {
    setError("");
    setMsg("");
    const { data, error: err } = await supabase.rpc(fn, args);
    if (err || !data?.ok) return setError(err ? friendly(err, t) : data?.reason === "owner" ? h.ownerCantLeave : (data?.reason ?? t.error));
    done?.(data);
    await load();
  };
  if (!state) return error ? <p className="error">{error}</p> : <p className="muted">{t.loading}</p>;
  const o = state.offboarding;
  const access = (
    <div className="row spread wrap">
      <span>
        {state.access_revoked_at ? (
          <span className="pill muted-pill">{h.accessOff(fmt.date(state.access_revoked_at))}</span>
        ) : o?.revoke_access_on ? (
          <span className="pill warn">{h.accessOffPlanned(fmt.date(o.revoke_access_on))}</span>
        ) : (
          <span className="pill ok">{h.accessOn}</span>
        )}
        {!state.has_login && <span className="small muted"> · {h.noLogin}</span>}
      </span>
      {state.access_revoked_at ? (
        <button type="button" onClick={() => call("set_access", { p_person_id: personId, p_on: true })}>
          {h.turnOn}
        </button>
      ) : (
        <button type="button" className="danger" onClick={() => window.confirm(h.confirmTurnOff) && call("set_access", { p_person_id: personId, p_on: false })}>
          {h.turnOff}
        </button>
      )}
    </div>
  );
  if (!o) {
    return (
      <div className="stack">
        {error && <p className="error">{error}</p>}
        <div className="card stack-sm">{access}</div>
        <div className="card stack">
          <h2>{h.startDeparture}</h2>
          <p className="small muted">{h.departureHint}</p>
          <div className="grid2">
            <label className="field" htmlFor="off-day">
              <span>{h.lastDay}</span>
              <input id="off-day" type="date" value={form.last_day} onChange={(e) => setForm({ ...form, last_day: e.target.value })} />
            </label>
            <label className="field" htmlFor="off-reason">
              <span>{h.reason}</span>
              <select id="off-reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })}>
                {Object.entries(h.reasons).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field" htmlFor="off-notes">
            <span>{h.privateNotes}</span>
            <textarea id="off-notes" rows={3} maxLength={3000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </label>
          <fieldset className="stack-sm">
            <legend className="small">{h.revokeWhen}</legend>
            {Object.entries(h.revokeOptions).map(([k, v]) => (
              <label key={k} className="check">
                <input type="radio" name="off-revoke" checked={form.revoke === k} onChange={() => setForm({ ...form, revoke: k })} />
                <span>{v}</span>
              </label>
            ))}
          </fieldset>
          <button
            type="button"
            className="primary"
            style={{ justifySelf: "start", alignSelf: "flex-start" }}
            disabled={!form.last_day}
            onClick={() =>
              call("start_offboarding", { p_person_id: personId, p_last_day: form.last_day, p_reason: form.reason, p_notes: form.notes || null, p_revoke: form.revoke }, (res) =>
                setMsg(h.employmentsEnded(Number(res.employments_ended ?? 0))),
              )
            }
          >
            {h.startDeparture}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="stack">
      {msg && <p className="notice">{msg}</p>}
      {error && <p className="error">{error}</p>}
      <div className="card stack-sm">
        <strong>{h.departureOn(fmt.date(o.last_day))}</strong>
        <span className="small muted">
          {h.reasons[o.reason]}
          {o.started_by ? ` · ${o.started_by}` : ""}
          {o.completed_at ? ` · ${h.completed(fmt.date(o.completed_at))}` : ""}
        </span>
        {o.notes && <p className="pre small">{o.notes}</p>}
        {access}
      </div>
      <div className="card stack">
        <h2>{h.departureList}</h2>
        {state.items.length === 0 && <p className="muted">{h.noDepartureItems}</p>}
        {state.items.map((i) => (
          <label key={i.id} className="check">
            <input
              type="checkbox"
              checked={i.done}
              disabled={!!i.auto_check}
              onChange={async (e) => {
                const checked = e.target.checked;
                setState({ ...state, items: state.items.map((x) => (x.id === i.id ? { ...x, done: checked, manual: checked } : x)) });
                await supabase.rpc("check_onboarding_item", { p_person_id: personId, p_item_id: i.id, p_done: checked });
                load();
              }}
            />
            <span>
              {i.title}
              {i.auto_check && <span className="small muted"> · {h.autoAccess}</span>}
              {i.done && i.checked_at && <span className="small muted"> · {fmt.date(i.checked_at)}</span>}
            </span>
          </label>
        ))}
        <div className="row wrap">
          {o.completed_at ? (
            <button type="button" onClick={() => call("complete_offboarding", { p_person_id: personId, p_done: false })}>
              {h.reopen}
            </button>
          ) : (
            <button type="button" className="primary" onClick={() => call("complete_offboarding", { p_person_id: personId, p_done: true })}>
              {h.complete}
            </button>
          )}
          <button type="button" className="link danger" onClick={() => window.confirm(h.confirmCancel) && call("cancel_offboarding", { p_person_id: personId })}>
            {h.cancelDeparture}
          </button>
        </div>
      </div>
    </div>
  );
}

interface BirthdaySettings {
  auto_message: boolean;
  from_owner: boolean;
  from_managers: boolean;
  message_fr: string;
  message_en: string;
  remind_days: number;
  post_in_channel: boolean;
}

function Birthdays({ onOpen }: { onOpen: (personId: string) => void }) {
  const { t, data } = useSession();
  const h = useHrText();
  const fmt = useFmt();
  const months = useMonths();
  const isOwner = !!data?.roles.some((r) => r.person_id === data.me.id && r.role === "owner");
  const isManager = !!data?.roles.some((r) => r.person_id === data.me.id);
  const [list, setList] = useState<{ person_id: string; name: string; month: number; day: number; next: string; share: boolean; today: boolean; clinics: string | null }[]>([]);
  const [missing, setMissing] = useState<{ person_id: string; name: string }[]>([]);
  const [settings, setSettings] = useState<BirthdaySettings | null>(null);
  const [mine, setMine] = useState<{ send: boolean; message_fr: string; message_en: string }>({ send: true, message_fr: "", message_en: "" });
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const defaults: BirthdaySettings = {
    auto_message: false,
    from_owner: true,
    from_managers: true,
    message_fr: "Bonne fête {name}! Toute l'équipe te souhaite une très belle journée. 🎂",
    message_en: "Happy birthday {name}! The whole team wishes you a wonderful day. 🎂",
    remind_days: 3,
    post_in_channel: true,
  };
  const load = useCallback(async () => {
    const [u, m, s, my] = await Promise.all([
      supabase.rpc("upcoming_birthdays", { p_days: 60 }),
      supabase.rpc("missing_birthdays"),
      supabase.from("birthday_settings").select("*").maybeSingle(),
      supabase.from("birthday_sender_settings").select("send, message_fr, message_en").maybeSingle(),
    ]);
    setList(u.data ?? []);
    setMissing(m.data ?? []);
    setSettings((s.data as BirthdaySettings | null) ?? defaults);
    if (my.data) setMine({ send: my.data.send, message_fr: my.data.message_fr ?? "", message_en: my.data.message_en ?? "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  async function saveSettings() {
    if (!settings || !data) return;
    setError("");
    setMsg("");
    const { error: err } = await supabase.from("birthday_settings").upsert({ account_id: data.me.account_id, ...settings, updated_at: new Date().toISOString() });
    if (err) return setError(friendly(err, t));
    setMsg(h.saved);
  }
  async function saveMine() {
    setError("");
    setMsg("");
    const { data: res, error: err } = await supabase.rpc("set_my_birthday_message", { p_send: mine.send, p_message_fr: mine.message_fr || null, p_message_en: mine.message_en || null });
    if (err || !res?.ok) return setError(err ? friendly(err, t) : t.error);
    setMsg(h.saved);
  }
  return (
    <div className="stack">
      {msg && <p className="notice">{msg}</p>}
      {error && <p className="error">{error}</p>}
      <div className="card stack-sm">
        <h2>{h.upcomingBirthdays}</h2>
        {list.length === 0 && <p className="muted">{h.noBirthdays}</p>}
        {list.map((b) => (
          <div key={b.person_id} className="row spread wrap">
            <span>
              <strong>{b.today ? `🎂 ${h.today}` : fmt.date(b.next)}</strong> · {b.name}
              <span className="small muted">
                {" "}
                · {b.day} {months[b.month - 1]}
                {b.clinics ? ` · ${b.clinics}` : ""}
                {!b.share ? ` · ${h.notShared}` : ""}
              </span>
            </span>
            <button type="button" className="link" onClick={() => onOpen(b.person_id)}>
              {h.open}
            </button>
          </div>
        ))}
      </div>
      {missing.length > 0 && (
        <div className="card stack-sm">
          <h2>{h.missingBirthdays}</h2>
          <p className="small muted">{h.missingHint}</p>
          <p className="small">{missing.map((m) => m.name).join(", ")}</p>
        </div>
      )}
      {settings && (
        <div className="card stack">
          <h2>{h.birthdaySettings}</h2>
          {!isOwner && <p className="small muted">{h.ownerOnly}</p>}
          <fieldset className="stack-sm" disabled={!isOwner}>
            <label className="check">
              <input type="checkbox" checked={settings.auto_message} onChange={(e) => setSettings({ ...settings, auto_message: e.target.checked })} />
              <span>{h.autoMessage}</span>
            </label>
            <div className="row wrap">
              <label className="check">
                <input type="checkbox" checked={settings.from_owner} onChange={(e) => setSettings({ ...settings, from_owner: e.target.checked })} />
                <span>{h.fromOwner}</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={settings.from_managers} onChange={(e) => setSettings({ ...settings, from_managers: e.target.checked })} />
                <span>{h.fromManagers}</span>
              </label>
            </div>
            <label className="field" htmlFor="bd-fr">
              <span>{h.messageFr}</span>
              <textarea id="bd-fr" rows={2} maxLength={500} value={settings.message_fr} onChange={(e) => setSettings({ ...settings, message_fr: e.target.value })} />
            </label>
            <label className="field" htmlFor="bd-en">
              <span>{h.messageEn}</span>
              <textarea id="bd-en" rows={2} maxLength={500} value={settings.message_en} onChange={(e) => setSettings({ ...settings, message_en: e.target.value })} />
            </label>
            <p className="small muted">{h.nameHint}</p>
            <label className="field" htmlFor="bd-days" style={{ maxWidth: 420 }}>
              <span>{h.remindDays}</span>
              <input id="bd-days" type="number" min={0} max={14} value={settings.remind_days} onChange={(e) => setSettings({ ...settings, remind_days: Math.min(14, Math.max(0, Number(e.target.value) || 0)) })} />
            </label>
            <label className="check">
              <input type="checkbox" checked={settings.post_in_channel} onChange={(e) => setSettings({ ...settings, post_in_channel: e.target.checked })} />
              <span>{h.postInChannel}</span>
            </label>
            {isOwner && (
              <button type="button" className="primary" style={{ justifySelf: "start", alignSelf: "flex-start" }} onClick={saveSettings}>
                {h.save}
              </button>
            )}
          </fieldset>
        </div>
      )}
      {isManager && (
        <div className="card stack">
          <h2>{h.myMessage}</h2>
          <label className="check">
            <input type="checkbox" checked={mine.send} onChange={(e) => setMine({ ...mine, send: e.target.checked })} />
            <span>{h.mySend}</span>
          </label>
          <p className="small muted">{h.myMessageHint}</p>
          <label className="field" htmlFor="my-fr">
            <span>{h.messageFr}</span>
            <textarea id="my-fr" rows={2} maxLength={500} value={mine.message_fr} placeholder={settings?.message_fr} onChange={(e) => setMine({ ...mine, message_fr: e.target.value })} />
          </label>
          <label className="field" htmlFor="my-en">
            <span>{h.messageEn}</span>
            <textarea id="my-en" rows={2} maxLength={500} value={mine.message_en} placeholder={settings?.message_en} onChange={(e) => setMine({ ...mine, message_en: e.target.value })} />
          </label>
          <button type="button" style={{ justifySelf: "start", alignSelf: "flex-start" }} onClick={saveMine}>
            {h.save}
          </button>
        </div>
      )}
    </div>
  );
}
