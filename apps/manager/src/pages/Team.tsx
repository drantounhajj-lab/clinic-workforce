import { useCallback, useEffect, useState } from "react";
import { MonitoringPolicyButton } from "./MonitoringPolicy";
import { friendly } from "../i18n";
import { personName, useSession } from "../session";
import { must, supabase } from "../supabase";
import { useTeamText } from "../teamI18n";
import { downloadBlob } from "../excel";
import { saveWorkbook } from "../workbook";

// ---------------------------------------------------------------- shared

type Tab = "policies" | "forms" | "surveys" | "training";

interface Audience {
  company_ids: string[];
  location_ids: string[];
  job_role_ids: string[];
}
const noAudience = (): Audience => ({ company_ids: [], location_ids: [], job_role_ids: [] });

/** A question in a form or a survey. */
interface Question {
  id: string;
  type: string;
  label: string;
  required?: boolean;
  options?: string[];
}

const newId = () => Math.random().toString(36).slice(2, 10);
const safeName = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\w.-]+/g, "-")
    .slice(-120);

function useFormatters() {
  const { lang } = useSession();
  const loc = lang === "fr" ? "fr-CA" : "en-CA";
  return {
    dateTime: (iso: string | null) => (iso ? new Intl.DateTimeFormat(loc, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : ""),
    date: (iso: string | null) => (iso ? new Intl.DateTimeFormat(loc, { dateStyle: "medium" }).format(new Date(iso.length === 10 ? `${iso}T12:00:00` : iso)) : ""),
  };
}

function AudiencePicker({ value, onChange, withEmployers = true }: { value: Audience; onChange: (a: Audience) => void; withEmployers?: boolean }) {
  const { lang, data } = useSession();
  const tt = useTeamText();
  if (!data) return null;
  const toggle = (key: keyof Audience, id: string) =>
    onChange({ ...value, [key]: value[key].includes(id) ? value[key].filter((x) => x !== id) : [...value[key], id] });
  const group = (key: keyof Audience, title: string, items: { id: string; name: string }[]) =>
    items.length > 1 && (
      <fieldset className="checks">
        <legend className="small strong">{title}</legend>
        {items.map((i) => (
          <label key={i.id} className="check small">
            <input type="checkbox" checked={value[key].includes(i.id)} onChange={() => toggle(key, i.id)} />
            <span>{i.name}</span>
          </label>
        ))}
      </fieldset>
    );
  return (
    <div className="stack-sm">
      <span className="small strong">{tt.audience}</span>
      <span className="muted small">
        {value.company_ids.length + value.location_ids.length + value.job_role_ids.length === 0 ? tt.everyone : ""}
      </span>
      <div className="row wrap top">
        {withEmployers && group("company_ids", tt.employers, data.companies.map((c) => ({ id: c.id, name: c.legal_name })))}
        {group("location_ids", tt.clinics, data.locations.map((l) => ({ id: l.id, name: l.name })))}
        {group("job_role_ids", tt.positions, data.jobRoles.map((j) => ({ id: j.id, name: lang === "fr" ? j.name_fr : j.name_en })))}
      </div>
    </div>
  );
}

function QuestionsEditor({ value, onChange, types }: { value: Question[]; onChange: (q: Question[]) => void; types: Record<string, string> }) {
  const tt = useTeamText();
  const set = (i: number, patch: Partial<Question>) => onChange(value.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  return (
    <div className="stack-sm">
      {value.map((q, i) => (
        <div key={q.id} className="row wrap top question-row">
          <label className="field grow">
            <span>
              {i + 1}. {tt.label}
            </span>
            <input value={q.label} maxLength={300} onChange={(e) => set(i, { label: e.target.value })} />
          </label>
          <label className="field">
            <span>{tt.type}</span>
            <select value={q.type} onChange={(e) => set(i, { type: e.target.value })}>
              {Object.entries(types).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {q.type === "choice" && (
            <label className="field">
              <span>{tt.options}</span>
              <textarea rows={3} value={(q.options ?? []).join("\n")} onChange={(e) => set(i, { options: e.target.value.split("\n") })} />
            </label>
          )}
          {"required" in q && (
            <label className="check small">
              <input type="checkbox" checked={!!q.required} onChange={(e) => set(i, { required: e.target.checked })} />
              <span>{tt.required}</span>
            </label>
          )}
          <button type="button" className="link small" onClick={() => onChange(value.filter((_, j) => j !== i))}>
            {tt.remove}
          </button>
        </div>
      ))}
    </div>
  );
}

const cleanQuestions = (qs: Question[]) =>
  qs
    .filter((q) => q.label.trim())
    .map((q) => ({ ...q, label: q.label.trim(), options: q.type === "choice" ? (q.options ?? []).map((o) => o.trim()).filter(Boolean) : undefined }));

// ---------------------------------------------------------------- page

export function Team() {
  const tt = useTeamText();
  const [tab, setTab] = useState<Tab>("policies");
  return (
    <div className="stack-lg">
      <div className="segmented" role="tablist">
        {(Object.keys(tt.tabs) as Tab[]).map((k) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>
            {tt.tabs[k]}
          </button>
        ))}
      </div>
      {tab === "policies" && <Policies />}
      {tab === "forms" && <Forms />}
      {tab === "surveys" && <Surveys />}
      {tab === "training" && <Training />}
    </div>
  );
}

// ---------------------------------------------------------------- policies

interface Doc {
  id: string;
  title: string;
  category: string;
  description: string | null;
  company_ids: string[] | null;
  location_ids: string[] | null;
  job_role_ids: string[] | null;
  archived: boolean;
  document_versions: { id: string; version: number; storage_path: string; file_name: string; uploaded_at: string; note: string | null }[];
}
interface ReportRow {
  person_id: string;
  opens: number;
  first_opened_at: string | null;
  last_opened_at: string | null;
  opened_latest: boolean;
}

function Policies() {
  const { t, data, lang } = useSession();
  const tt = useTeamText();
  const fmt = useFormatters();
  const [docs, setDocs] = useState<Doc[]>([]);
  const [reports, setReports] = useState<Record<string, ReportRow[]>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<{ title: string; category: string; description: string; audience: Audience; file: File | null } | null>(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await supabase.from("documents").select("*, document_versions(id, version, storage_path, file_name, uploaded_at, note)").order("title");
    if (res.error) setError(friendly(res.error, t));
    else setDocs((res.data as Doc[]).map((d) => ({ ...d, document_versions: [...d.document_versions].sort((a, b) => b.version - a.version) })));
  }, [t]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const account = data.me.account_id;
  const name = (id: string) => personName(data.persons.find((p) => p.id === id));

  async function upload(docId: string | null, file: File, fields: { title?: string; category?: string; description?: string; audience?: Audience; note?: string }) {
    setError("");
    setMsg(tt.uploading);
    setBusy(true);
    try {
      const folder = docId ?? crypto.randomUUID();
      const path = `${account}/documents/${folder}/${Date.now()}-${safeName(file.name)}`;
      const up = await supabase.storage.from("workforce").upload(path, file, { contentType: file.type || undefined, upsert: false });
      if (up.error) throw up.error;
      const a = fields.audience ?? noAudience();
      const { data: res, error: err } = await supabase.rpc("publish_document", {
        p_document_id: docId,
        p_title: fields.title ?? null,
        p_category: fields.category ?? null,
        p_description: fields.description ?? null,
        p_company_ids: a.company_ids,
        p_location_ids: a.location_ids,
        p_job_role_ids: a.job_role_ids,
        p_storage_path: path,
        p_file_name: file.name,
        p_mime_type: file.type || null,
        p_size_bytes: file.size,
        p_note: fields.note ?? null,
      });
      if (err) throw err;
      if (!res?.ok) throw new Error(t.error);
      setMsg(tt.published(res.version));
      setForm(null);
      await load();
    } catch (e) {
      setMsg("");
      setError(friendly(e, t));
    } finally {
      setBusy(false);
    }
  }

  async function openFile(path: string) {
    const { data: s, error: err } = await supabase.storage.from("workforce").createSignedUrl(path, 120);
    if (err || !s) setError(err ? friendly(err, t) : t.error);
    else window.open(s.signedUrl, "_blank", "noopener");
  }

  async function report(id: string) {
    if (open === id) return setOpen(null);
    const { data: res, error: err } = await supabase.rpc("document_report", { p_document_id: id });
    if (err || !res?.ok) return setError(err ? friendly(err, t) : t.error);
    // Who hasn't opened the latest version first, then by name
    const people = [...(res.people as ReportRow[])].sort(
      (a, b) => Number(a.opened_latest) - Number(b.opened_latest) || name(a.person_id).localeCompare(name(b.person_id)),
    );
    setReports({ ...reports, [id]: people });
    setOpen(id);
  }

  async function exportLog() {
    const all = await Promise.all(docs.filter((d) => !d.archived).map(async (d) => [d, ((await supabase.rpc("document_report", { p_document_id: d.id })).data?.people as ReportRow[]) ?? []] as const));
    await saveWorkbook(
      [
        {
          name: tt.tabs.policies,
          header: [tt.title, tt.version(0).replace(/\s*0$/, ""), tt.person, tt.opens, tt.firstOpened, tt.lastOpened, tt.latest],
          rows: all.flatMap(([d, people]) =>
            people.map((p) => [d.title, d.document_versions[0]?.version ?? null, name(p.person_id), p.opens, fmt.dateTime(p.first_opened_at), fmt.dateTime(p.last_opened_at), p.opened_latest ? tt.yes : tt.no]),
          ),
        },
      ],
      "registre-politiques.xlsx",
    );
  }

  async function exportAll() {
    setBusy(true);
    try {
      const JSZip = (await import("jszip")).default;
      const zip = new JSZip();
      for (const d of docs.filter((x) => !x.archived)) {
        const v = d.document_versions[0];
        if (!v) continue;
        const file = await supabase.storage.from("workforce").download(v.storage_path);
        if (file.data) zip.file(`${safeName(d.title)} (v${v.version}) - ${safeName(v.file_name)}`, file.data);
      }
      downloadBlob(await zip.generateAsync({ type: "blob" }), "politiques.zip");
    } catch (e) {
      setError(friendly(e, t));
    } finally {
      setBusy(false);
    }
  }

  const audienceText = (d: Doc) => {
    const parts = [
      ...(d.company_ids ?? []).map((id) => data.companies.find((c) => c.id === id)?.legal_name),
      ...(d.location_ids ?? []).map((id) => data.locations.find((l) => l.id === id)?.name),
      ...(d.job_role_ids ?? []).map((id) => { const j = data.jobRoles.find((x) => x.id === id); return lang === "fr" ? j?.name_fr : j?.name_en; }),
    ].filter(Boolean);
    return parts.length ? parts.join(", ") : tt.everyone;
  };

  return (
    <div className="stack">
      <div className="row wrap">
        <button type="button" className="primary" onClick={() => setForm({ title: "", category: "policy", description: "", audience: noAudience(), file: null })}>
          {tt.newPolicy}
        </button>
        <MonitoringPolicyButton onCreate={(file, f) => upload(null, file, f)} />
        <button type="button" onClick={exportLog} disabled={!docs.length}>
          {tt.exportLog}
        </button>
        <button type="button" onClick={exportAll} disabled={!docs.length || busy}>
          {tt.exportAll}
        </button>
      </div>
      {msg && <p className="notice">{msg}</p>}
      {error && <p className="error">{error}</p>}

      {form && (
        <form
          className="card stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (form.file && form.title.trim()) upload(null, form.file, { title: form.title, category: form.category, description: form.description, audience: form.audience });
          }}
        >
          <h2>{tt.newPolicy}</h2>
          <div className="grid2">
            <label className="field" htmlFor="doc-title">
              <span>{tt.title}</span>
              <input id="doc-title" required maxLength={150} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            </label>
            <label className="field" htmlFor="doc-cat">
              <span>{tt.category}</span>
              <select id="doc-cat" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {Object.entries(tt.categories).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="field" htmlFor="doc-desc">
            <span>{tt.description}</span>
            <input id="doc-desc" maxLength={1000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </label>
          <label className="field" htmlFor="doc-file">
            <span>{tt.file}</span>
            <input id="doc-file" type="file" required accept=".pdf,.doc,.docx,.png,.jpg,.jpeg" onChange={(e) => setForm({ ...form, file: e.target.files?.[0] ?? null })} />
          </label>
          <AudiencePicker value={form.audience} onChange={(audience) => setForm({ ...form, audience })} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy || !form.file || !form.title.trim()}>
              {tt.publish}
            </button>
            <button type="button" onClick={() => setForm(null)}>
              {t.cancel}
            </button>
          </div>
        </form>
      )}

      {docs.length === 0 && <p className="muted">{tt.noPolicies}</p>}
      {docs.map((d) => {
        const v = d.document_versions[0];
        const rows = reports[d.id] ?? [];
        return (
          <article key={d.id} className={`card stack ${d.archived ? "muted" : ""}`}>
            <div className="row spread">
              <strong>
                {d.title} <span className="tag">{tt.categories[d.category]}</span>
                {d.archived && <span className="tag">{tt.archived}</span>}
              </strong>
              <span className="small muted">
                {v ? `${v.file_name} · ${tt.version(v.version)} · ${fmt.date(v.uploaded_at)}` : ""}
              </span>
            </div>
            {d.description && <p className="small">{d.description}</p>}
            <p className="small muted">
              {tt.audience} : {audienceText(d)}
            </p>
            <div className="row wrap">
              {v && (
                <button type="button" className="link" onClick={() => openFile(v.storage_path)}>
                  {tt.open}
                </button>
              )}
              <button type="button" className="link" onClick={() => report(d.id)}>
                {tt.whoOpened}
              </button>
              <label className="link button-link" htmlFor={`nv-${d.id}`}>
                {tt.newVersion}
                <input
                  id={`nv-${d.id}`}
                  type="file"
                  className="visually-hidden"
                  accept=".pdf,.doc,.docx,.png,.jpg,.jpeg"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) upload(d.id, f, { note: window.prompt(tt.versionNote) ?? undefined });
                  }}
                />
              </label>
              <button type="button" className="link" onClick={async () => { must(await supabase.from("documents").update({ archived: !d.archived }).eq("id", d.id)); await load(); }}>
                {d.archived ? tt.unarchive : tt.archive}
              </button>
            </div>
            {open === d.id && (
              <div className="stack-sm">
                <strong className="small">{tt.openedCount(rows.filter((r) => r.opened_latest).length, rows.length)}</strong>
                <table className="table small">
                  <thead>
                    <tr>
                      <th>{tt.person}</th>
                      <th>{tt.latest}</th>
                      <th>{tt.opens}</th>
                      <th>{tt.firstOpened}</th>
                      <th>{tt.lastOpened}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.person_id} className={r.opens === 0 ? "warn-row" : ""}>
                        <td>{name(r.person_id)}</td>
                        <td>{r.opened_latest ? `✓ ${tt.yes}` : tt.no}</td>
                        <td className="num">{r.opens}</td>
                        <td>{fmt.dateTime(r.first_opened_at) || tt.never}</td>
                        <td>{fmt.dateTime(r.last_opened_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- forms

interface FormTemplate {
  id: string;
  title: string;
  description: string | null;
  fields: Question[];
  location_ids: string[] | null;
  job_role_ids: string[] | null;
  active: boolean;
}
interface Submission {
  id: string;
  template_id: string;
  person_id: string;
  location_id: string | null;
  answers: Record<string, unknown>;
  fields_snapshot: Question[];
  submitted_at: string;
}

function Forms() {
  const { t, data } = useSession();
  const tt = useTeamText();
  const fmt = useFormatters();
  const [list, setList] = useState<FormTemplate[]>([]);
  const [edit, setEdit] = useState<(Omit<FormTemplate, "id"> & { id: string | null; audience: Audience }) | null>(null);
  const [subs, setSubs] = useState<Record<string, Submission[]>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const res = await supabase.from("form_templates").select("*").order("title");
    if (res.error) setError(friendly(res.error, t));
    else setList(res.data as FormTemplate[]);
  }, [t]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;

  async function save() {
    if (!edit) return;
    setError("");
    const row = {
      title: edit.title.trim(),
      description: edit.description?.trim() || null,
      fields: cleanQuestions(edit.fields),
      location_ids: edit.audience.location_ids.length ? edit.audience.location_ids : null,
      job_role_ids: edit.audience.job_role_ids.length ? edit.audience.job_role_ids : null,
    };
    const res = edit.id ? await supabase.from("form_templates").update(row).eq("id", edit.id) : await supabase.from("form_templates").insert(row);
    if (res.error) return setError(friendly(res.error, t));
    setEdit(null);
    await load();
  }

  async function showSubs(id: string) {
    if (open === id) return setOpen(null);
    const res = await supabase.from("form_submissions").select("*").eq("template_id", id).order("submitted_at", { ascending: false }).limit(200);
    if (res.error) return setError(friendly(res.error, t));
    setSubs({ ...subs, [id]: res.data as Submission[] });
    setOpen(id);
  }

  async function openPhoto(path: string) {
    const { data: s } = await supabase.storage.from("workforce").createSignedUrl(path, 120);
    if (s) window.open(s.signedUrl, "_blank", "noopener");
  }

  const answerText = (q: Question, v: unknown) =>
    v == null || v === "" ? "" : q.type === "yesno" || q.type === "check" ? (v === true ? tt.yes : v === false ? tt.no : String(v)) : q.type === "photo" ? tt.photo : String(v);

  async function exportSubs(tpl: FormTemplate) {
    const rows = subs[tpl.id] ?? [];
    await saveWorkbook(
      [
        {
          name: tpl.title,
          header: [tt.submittedAt, tt.person, tt.clinic, ...tpl.fields.map((f) => f.label)],
          rows: rows.map((s) => [
            fmt.dateTime(s.submitted_at),
            personName(data!.persons.find((p) => p.id === s.person_id)),
            data!.locations.find((l) => l.id === s.location_id)?.name ?? "",
            ...tpl.fields.map((f) => answerText(f, s.answers[f.id])),
          ]),
        },
      ],
      `${safeName(tpl.title)}.xlsx`,
    );
  }

  return (
    <div className="stack">
      <div className="row">
        <button
          type="button"
          className="primary"
          onClick={() => setEdit({ id: null, title: "", description: "", fields: [{ id: newId(), type: "check", label: "", required: true }], location_ids: null, job_role_ids: null, active: true, audience: noAudience() })}
        >
          {tt.newForm}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {edit && (
        <div className="card stack">
          <h2>{edit.id ? edit.title : tt.newForm}</h2>
          <label className="field" htmlFor="f-title">
            <span>{tt.title}</span>
            <input id="f-title" maxLength={150} value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} />
          </label>
          <label className="field" htmlFor="f-desc">
            <span>{tt.description}</span>
            <input id="f-desc" maxLength={1000} value={edit.description ?? ""} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
          </label>
          <strong className="small">{tt.fields}</strong>
          <QuestionsEditor value={edit.fields} types={tt.fieldTypes} onChange={(fields) => setEdit({ ...edit, fields })} />
          <button type="button" className="link small" onClick={() => setEdit({ ...edit, fields: [...edit.fields, { id: newId(), type: "text", label: "", required: false }] })}>
            + {tt.addField}
          </button>
          <AudiencePicker value={edit.audience} withEmployers={false} onChange={(audience) => setEdit({ ...edit, audience })} />
          <div className="row">
            <button type="button" className="primary" disabled={!edit.title.trim() || !cleanQuestions(edit.fields).length} onClick={save}>
              {tt.save}
            </button>
            <button type="button" onClick={() => setEdit(null)}>
              {t.cancel}
            </button>
          </div>
        </div>
      )}
      {list.length === 0 && <p className="muted">{tt.noForms}</p>}
      {list.map((f) => (
        <article key={f.id} className={`card stack ${f.active ? "" : "muted"}`}>
          <div className="row spread">
            <strong>
              {f.title} {!f.active && <span className="tag">{tt.inactive}</span>}
            </strong>
            <span className="small muted">
              {f.fields.length} · {(f.location_ids ?? []).map((id) => data.locations.find((l) => l.id === id)?.name).join(", ") || tt.everyone}
            </span>
          </div>
          <div className="row wrap">
            <button type="button" className="link" onClick={() => showSubs(f.id)}>
              {tt.submissions}
            </button>
            <button
              type="button"
              className="link"
              onClick={() => setEdit({ ...f, audience: { company_ids: [], location_ids: f.location_ids ?? [], job_role_ids: f.job_role_ids ?? [] } })}
            >
              {tt.edit}
            </button>
            <button type="button" className="link" onClick={async () => { must(await supabase.from("form_templates").update({ active: !f.active }).eq("id", f.id)); await load(); }}>
              {f.active ? tt.deactivate : tt.reactivate}
            </button>
          </div>
          {open === f.id && (
            <div className="stack-sm">
              {(subs[f.id] ?? []).length === 0 ? (
                <p className="muted small">{tt.noSubmissions}</p>
              ) : (
                <>
                  <button type="button" className="link small" onClick={() => exportSubs(f)}>
                    {tt.exportExcel}
                  </button>
                  <div className="grid-wrap">
                    <table className="table small">
                      <thead>
                        <tr>
                          <th>{tt.submittedAt}</th>
                          <th>{tt.person}</th>
                          {f.fields.map((q) => (
                            <th key={q.id}>{q.label}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(subs[f.id] ?? []).map((s) => (
                          <tr key={s.id}>
                            <td>{fmt.dateTime(s.submitted_at)}</td>
                            <td>{personName(data.persons.find((p) => p.id === s.person_id))}</td>
                            {f.fields.map((q) => (
                              <td key={q.id}>
                                {q.type === "photo" && typeof s.answers[q.id] === "string" ? (
                                  <button type="button" className="link small" onClick={() => openPhoto(String(s.answers[q.id]))}>
                                    {tt.photo}
                                  </button>
                                ) : (
                                  answerText(q, s.answers[q.id])
                                )}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- surveys

interface Survey {
  id: string;
  title: string;
  description: string | null;
  questions: Question[];
  anonymous: boolean;
  location_ids: string[] | null;
  job_role_ids: string[] | null;
  closes_at: string | null;
  status: "open" | "closed";
  created_at: string;
}
interface Results {
  responses: number;
  audience: number;
  hidden: boolean;
  answers: { answers: Record<string, unknown>; person_id: string | null }[];
}

function Surveys() {
  const { t, data } = useSession();
  const tt = useTeamText();
  const fmt = useFormatters();
  const [list, setList] = useState<Survey[]>([]);
  const [edit, setEdit] = useState<{ title: string; description: string; anonymous: boolean; closes: string; questions: Question[]; audience: Audience } | null>(null);
  const [results, setResults] = useState<Record<string, Results>>({});
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const res = await supabase.from("surveys").select("*").order("created_at", { ascending: false });
    if (res.error) setError(friendly(res.error, t));
    else setList(res.data as Survey[]);
  }, [t]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;

  async function create() {
    if (!edit) return;
    const res = await supabase.from("surveys").insert({
      title: edit.title.trim(),
      description: edit.description.trim() || null,
      anonymous: edit.anonymous,
      closes_at: edit.closes ? new Date(`${edit.closes}T23:59:00`).toISOString() : null,
      questions: cleanQuestions(edit.questions),
      location_ids: edit.audience.location_ids.length ? edit.audience.location_ids : null,
      job_role_ids: edit.audience.job_role_ids.length ? edit.audience.job_role_ids : null,
    });
    if (res.error) return setError(friendly(res.error, t));
    setEdit(null);
    await load();
  }

  async function showResults(id: string) {
    if (results[id]) {
      const { [id]: _gone, ...rest } = results;
      return setResults(rest);
    }
    const { data: res, error: err } = await supabase.rpc("survey_results", { p_survey_id: id });
    if (err || !res?.ok) return setError(err ? friendly(err, t) : t.error);
    setResults({ ...results, [id]: res as Results });
  }

  const summary = (q: Question, r: Results) => {
    const values = r.answers.map((a) => a.answers[q.id]).filter((v) => v != null && v !== "");
    if (q.type === "rating") {
      const nums = values.map(Number).filter((n) => n >= 1 && n <= 5);
      const avg = nums.length ? (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(1) : "–";
      return (
        <span>
          {tt.average(avg)} · {[1, 2, 3, 4, 5].map((n) => `${n}★ ${nums.filter((x) => x === n).length}`).join("  ")}
        </span>
      );
    }
    if (q.type === "choice") return <span>{(q.options ?? []).map((o) => `${o} : ${values.filter((v) => v === o).length}`).join(" · ")}</span>;
    return (
      <ul className="plain">
        {values.map((v, i) => (
          <li key={i}>« {String(v)} »</li>
        ))}
      </ul>
    );
  };

  return (
    <div className="stack">
      <div className="row">
        <button type="button" className="primary" onClick={() => setEdit({ title: "", description: "", anonymous: true, closes: "", questions: [{ id: newId(), type: "rating", label: "" }], audience: noAudience() })}>
          {tt.newSurvey}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {edit && (
        <div className="card stack">
          <h2>{tt.newSurvey}</h2>
          <label className="field" htmlFor="s-title">
            <span>{tt.title}</span>
            <input id="s-title" maxLength={150} value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} />
          </label>
          <label className="field" htmlFor="s-desc">
            <span>{tt.description}</span>
            <input id="s-desc" maxLength={1000} value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
          </label>
          <div className="row wrap">
            <label className="check">
              <input type="checkbox" checked={edit.anonymous} onChange={(e) => setEdit({ ...edit, anonymous: e.target.checked })} />
              <span>{tt.anonymous}</span>
            </label>
            <label className="field" htmlFor="s-close">
              <span>{tt.closesAt}</span>
              <input id="s-close" type="date" value={edit.closes} onChange={(e) => setEdit({ ...edit, closes: e.target.value })} />
            </label>
          </div>
          <strong className="small">{tt.fields}</strong>
          <QuestionsEditor value={edit.questions} types={tt.questionTypes} onChange={(questions) => setEdit({ ...edit, questions })} />
          <button type="button" className="link small" onClick={() => setEdit({ ...edit, questions: [...edit.questions, { id: newId(), type: "text", label: "" }] })}>
            + {tt.addQuestion}
          </button>
          <AudiencePicker value={edit.audience} withEmployers={false} onChange={(audience) => setEdit({ ...edit, audience })} />
          <div className="row">
            <button type="button" className="primary" disabled={!edit.title.trim() || !cleanQuestions(edit.questions).length} onClick={create}>
              {tt.publish}
            </button>
            <button type="button" onClick={() => setEdit(null)}>
              {t.cancel}
            </button>
          </div>
        </div>
      )}
      {list.length === 0 && <p className="muted">{tt.noSurveys}</p>}
      {list.map((s) => {
        const r = results[s.id];
        const closed = s.status === "closed" || (s.closes_at && Date.parse(s.closes_at) < Date.now());
        return (
          <article key={s.id} className="card stack">
            <div className="row spread">
              <strong>
                {s.title} {s.anonymous && <span className="tag">{tt.anonymousTag}</span>} {closed && <span className="tag">{tt.closed}</span>}
              </strong>
              <span className="small muted">{fmt.date(s.created_at)}</span>
            </div>
            <div className="row wrap">
              <button type="button" className="link" onClick={() => showResults(s.id)}>
                {tt.results}
              </button>
              {!closed && (
                <button type="button" className="link" onClick={async () => { must(await supabase.from("surveys").update({ status: "closed" }).eq("id", s.id)); await load(); }}>
                  {tt.close}
                </button>
              )}
            </div>
            {r && (
              <div className="stack-sm small">
                <strong>{tt.responsesOf(r.responses, r.audience)}</strong>
                {r.hidden ? (
                  <p className="muted">{tt.hiddenUntil3}</p>
                ) : (
                  s.questions.map((q, i) => (
                    <div key={q.id}>
                      <span className="strong">
                        {i + 1}. {q.label}
                      </span>
                      <div>{summary(q, r)}</div>
                    </div>
                  ))
                )}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- training

interface Lesson {
  id: string;
  title: string;
  kind: "text" | "link" | "file";
  body?: string;
  url?: string;
  path?: string;
  file_name?: string;
}
interface QuizQuestion {
  id: string;
  type?: "single" | "multi" | "truefalse";
  question: string;
  choices: string[];
  answer?: number | null;
  answers?: number[] | null;
  explanation?: string | null;
  image_path?: string | null;
}
interface Course {
  id: string;
  kind: "course" | "quiz";
  title: string;
  description: string | null;
  lessons: Lesson[];
  quiz: QuizQuestion[];
  pass_percent: number;
  active: boolean;
  review_status: "pending" | "published" | "rejected";
  open_to_audience: boolean;
  location_ids: string[] | null;
  job_role_ids: string[] | null;
  draw_count: number | null;
  max_attempts: number | null;
  retry_wait_hours: number;
  repeat_months: number | null;
  created_by: string | null;
}
interface Progress {
  course_id: string;
  person_id: string;
  completed_lessons: string[];
  best_score: number | null;
  passed_at: string | null;
}
interface Assignment {
  course_id: string;
  person_id: string;
  due_date: string | null;
}
interface QuizResults {
  people: { person_id: string; name: string; attempts: number; best_score: number | null; passed_at: string | null }[];
  questions: { id: string; question: string; answered: number; wrong: number }[];
}
type CourseDraft = Omit<Course, "id" | "review_status" | "created_by"> & { id: string | null; files: Record<string, File>; images: Record<string, File> };

const numOrNull = (v: string) => (v.trim() === "" ? null : Math.max(0, Math.round(Number(v)) || 0) || null);

function Training() {
  const { t, data, locationsWith } = useSession();
  const tt = useTeamText();
  const fmt = useFormatters();
  const [list, setList] = useState<Course[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [progress, setProgress] = useState<Progress[]>([]);
  const [edit, setEdit] = useState<CourseDraft | null>(null);
  const [assigning, setAssigning] = useState<{ courseId: string; people: string[]; due: string } | null>(null);
  const [results, setResults] = useState<{ courseId: string; data: QuizResults } | null>(null);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const [c, a, p] = await Promise.all([
      supabase.from("courses").select("*").eq("review_status", "published").order("title"),
      supabase.from("course_assignments").select("course_id, person_id, due_date"),
      supabase.from("course_progress").select("course_id, person_id, completed_lessons, best_score, passed_at"),
    ]);
    if (c.error) setError(friendly(c.error, t));
    setList((c.data as Course[]) ?? []);
    setAssignments((a.data as Assignment[]) ?? []);
    setProgress((p.data as Progress[]) ?? []);
  }, [t]);
  useEffect(() => {
    load();
  }, [load]);
  if (!data) return null;
  const mine = new Set(locationsWith("employees").map((l) => l.id));
  const people = data.persons
    .filter((p) => data.employments.some((e) => e.person_id === p.id && e.employment_locations.some((x) => mine.has(x.location_id))))
    .sort((a, b) => personName(a).localeCompare(personName(b)));

  const blank = (kind: "course" | "quiz"): CourseDraft => ({
    id: null,
    kind,
    title: "",
    description: "",
    lessons: [],
    quiz: kind === "quiz" ? [{ id: newId(), type: "single", question: "", choices: ["", ""], answer: 0 }] : [],
    pass_percent: 80,
    active: true,
    open_to_audience: false,
    location_ids: [],
    job_role_ids: [],
    draw_count: null,
    max_attempts: null,
    retry_wait_hours: 0,
    repeat_months: null,
    files: {},
    images: {},
  });

  const cleanQuiz = (qs: QuizQuestion[]) =>
    qs
      .filter((q) => q.question.trim() && q.choices.filter((c) => c.trim()).length >= 2)
      .map((q) => {
        const choices = q.choices.map((c) => c.trim()).filter(Boolean);
        const type = q.type ?? "single";
        return {
          id: q.id,
          type,
          question: q.question.trim(),
          choices,
          answer: type === "multi" ? null : Math.min(Math.max(0, q.answer ?? 0), choices.length - 1),
          answers: type === "multi" ? [...new Set((q.answers ?? []).filter((i) => i >= 0 && i < choices.length))].sort() : null,
          explanation: q.explanation?.trim() || null,
          image_path: q.image_path ?? null,
        };
      });

  async function save() {
    if (!edit) return;
    setError("");
    try {
      const row = {
        kind: edit.kind,
        title: edit.title.trim(),
        description: edit.description?.trim() || null,
        pass_percent: edit.pass_percent,
        quiz: cleanQuiz(edit.quiz),
        lessons: edit.lessons.filter((l) => l.title.trim()),
        open_to_audience: edit.open_to_audience,
        location_ids: edit.location_ids?.length ? edit.location_ids : null,
        job_role_ids: edit.job_role_ids?.length ? edit.job_role_ids : null,
        draw_count: edit.draw_count,
        max_attempts: edit.max_attempts,
        retry_wait_hours: edit.retry_wait_hours,
        repeat_months: edit.repeat_months,
      };
      let id = edit.id;
      if (id) must(await supabase.from("courses").update(row).eq("id", id));
      else id = (must(await supabase.from("courses").insert(row).select("id").single()) as { id: string }).id;
      // Files for "file" lessons and question pictures, stored under the course
      const lessons = [...row.lessons];
      const quiz = [...row.quiz];
      const upload = async (file: File) => {
        const path = `${data!.me.account_id}/courses/${id}/${Date.now()}-${safeName(file.name)}`;
        const up = await supabase.storage.from("workforce").upload(path, file, { contentType: file.type || undefined });
        if (up.error) throw up.error;
        return path;
      };
      for (const [lessonId, file] of Object.entries(edit.files)) {
        const i = lessons.findIndex((l) => l.id === lessonId);
        if (i >= 0) lessons[i] = { ...lessons[i], path: await upload(file), file_name: file.name };
      }
      for (const [qId, file] of Object.entries(edit.images)) {
        const i = quiz.findIndex((q) => q.id === qId);
        if (i >= 0) quiz[i] = { ...quiz[i], image_path: await upload(file) };
      }
      if (Object.keys(edit.files).length || Object.keys(edit.images).length) must(await supabase.from("courses").update({ lessons, quiz }).eq("id", id));
      setEdit(null);
      await load();
    } catch (e) {
      setError(friendly(e, t));
    }
  }

  async function assign() {
    if (!assigning) return;
    const { data: res, error: err } = await supabase.rpc("assign_course", { p_course_id: assigning.courseId, p_person_ids: assigning.people, p_due_date: assigning.due || null });
    if (err || !res?.ok) return setError(err ? friendly(err, t) : t.error);
    setMsg(tt.assigned(res.assigned));
    setAssigning(null);
    await load();
  }

  async function showResults(courseId: string) {
    if (results?.courseId === courseId) return setResults(null);
    const { data: res, error: err } = await supabase.rpc("quiz_results", { p_course_id: courseId });
    if (err || !res?.ok) return setError(err ? friendly(err, t) : t.error);
    setResults({ courseId, data: res as QuizResults });
  }

  const setLesson = (i: number, patch: Partial<Lesson>) => edit && setEdit({ ...edit, lessons: edit.lessons.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const setQ = (i: number, patch: Partial<QuizQuestion>) => edit && setEdit({ ...edit, quiz: edit.quiz.map((q, j) => (j === i ? { ...q, ...patch } : q)) });

  return (
    <div className="stack">
      <div className="row">
        <button type="button" className="primary" onClick={() => setEdit(blank("course"))}>
          {tt.newCourse}
        </button>
        <button type="button" onClick={() => setEdit(blank("quiz"))}>
          {tt.newQuiz}
        </button>
      </div>
      {msg && <p className="notice">{msg}</p>}
      {error && <p className="error">{error}</p>}
      {edit && (
        <div className="card stack">
          <h2>{edit.id ? edit.title : edit.kind === "quiz" ? tt.newQuiz : tt.newCourse}</h2>
          <div className="grid2">
            <label className="field" htmlFor="c-title">
              <span>{tt.title}</span>
              <input id="c-title" maxLength={150} value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} />
            </label>
            <label className="field" htmlFor="c-pass">
              <span>{tt.passPercent}</span>
              <input id="c-pass" type="number" min={1} max={100} value={edit.pass_percent} onChange={(e) => setEdit({ ...edit, pass_percent: Math.min(100, Math.max(1, Number(e.target.value) || 80)) })} />
            </label>
          </div>
          <label className="field" htmlFor="c-desc">
            <span>{tt.description}</span>
            <input id="c-desc" maxLength={2000} value={edit.description ?? ""} onChange={(e) => setEdit({ ...edit, description: e.target.value })} />
          </label>
          {edit.kind === "course" && (
            <>
              <strong className="small">{tt.lessons}</strong>
              {edit.lessons.map((l, i) => (
                <div key={l.id} className="row wrap top question-row">
                  <label className="field grow">
                    <span>
                      {i + 1}. {tt.lessonTitle}
                    </span>
                    <input value={l.title} maxLength={150} onChange={(e) => setLesson(i, { title: e.target.value })} />
                  </label>
                  <label className="field">
                    <span>{tt.type}</span>
                    <select value={l.kind} onChange={(e) => setLesson(i, { kind: e.target.value as Lesson["kind"] })}>
                      {Object.entries(tt.lessonKinds).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                  {l.kind === "text" && (
                    <label className="field grow">
                      <span>{tt.body}</span>
                      <textarea rows={4} value={l.body ?? ""} onChange={(e) => setLesson(i, { body: e.target.value })} />
                    </label>
                  )}
                  {l.kind === "link" && (
                    <label className="field grow">
                      <span>{tt.url}</span>
                      <input type="url" value={l.url ?? ""} onChange={(e) => setLesson(i, { url: e.target.value })} />
                    </label>
                  )}
                  {l.kind === "file" && (
                    <label className="field">
                      <span>{l.file_name ?? tt.file}</span>
                      <input type="file" onChange={(e) => e.target.files?.[0] && setEdit({ ...edit, files: { ...edit.files, [l.id]: e.target.files[0] } })} />
                    </label>
                  )}
                  <button type="button" className="link small" onClick={() => setEdit({ ...edit, lessons: edit.lessons.filter((_, j) => j !== i) })}>
                    {tt.remove}
                  </button>
                </div>
              ))}
              <button type="button" className="link small" onClick={() => setEdit({ ...edit, lessons: [...edit.lessons, { id: newId(), title: "", kind: "text", body: "" }] })}>
                + {tt.addLesson}
              </button>
            </>
          )}
          <strong className="small">{tt.quiz}</strong>
          {edit.quiz.map((q, i) => {
            const type = q.type ?? "single";
            return (
              <div key={q.id} className="stack-sm question-row">
                <div className="row wrap top">
                  <label className="field grow">
                    <span>
                      {i + 1}. {tt.question}
                    </span>
                    <input value={q.question} maxLength={300} onChange={(e) => setQ(i, { question: e.target.value })} />
                  </label>
                  <label className="field">
                    <span>{tt.questionType}</span>
                    <select
                      value={type}
                      onChange={(e) => {
                        const next = e.target.value as QuizQuestion["type"];
                        setQ(i, next === "truefalse" ? { type: next, choices: [...tt.trueFalse], answer: 0 } : { type: next, answers: next === "multi" ? [] : null });
                      }}
                    >
                      {Object.entries(tt.qTypes).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="row wrap top">
                  {type !== "truefalse" && (
                    <label className="field">
                      <span>{tt.choices}</span>
                      <textarea rows={3} value={q.choices.join("\n")} onChange={(e) => setQ(i, { choices: e.target.value.split("\n") })} />
                    </label>
                  )}
                  {type === "single" && (
                    <label className="field">
                      <span>{tt.correct}</span>
                      <input type="number" min={1} max={Math.max(1, q.choices.length)} value={(q.answer ?? 0) + 1} onChange={(e) => setQ(i, { answer: Math.max(0, Number(e.target.value) - 1) })} />
                    </label>
                  )}
                  {type === "multi" && (
                    <label className="field">
                      <span>{tt.correctMulti}</span>
                      <input
                        defaultValue={(q.answers ?? []).map((x) => x + 1).join(",")}
                        onChange={(e) =>
                          setQ(i, {
                            answers: e.target.value
                              .split(/[,\s]+/)
                              .map((x) => Number(x) - 1)
                              .filter((x) => Number.isInteger(x) && x >= 0),
                          })
                        }
                      />
                    </label>
                  )}
                  {type === "truefalse" && (
                    <label className="field">
                      <span>{tt.correct}</span>
                      <select value={q.answer ?? 0} onChange={(e) => setQ(i, { answer: Number(e.target.value) })}>
                        {q.choices.map((c, ci) => (
                          <option key={ci} value={ci}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="field grow">
                    <span>{tt.explanation}</span>
                    <input maxLength={500} value={q.explanation ?? ""} onChange={(e) => setQ(i, { explanation: e.target.value })} />
                  </label>
                  <label className="field">
                    <span>
                      {tt.image}
                      {q.image_path ? ` · ${tt.hasImage}` : ""}
                    </span>
                    <input type="file" accept="image/*" onChange={(e) => e.target.files?.[0] && setEdit({ ...edit, images: { ...edit.images, [q.id]: e.target.files[0] } })} />
                  </label>
                  <button type="button" className="link small" onClick={() => setEdit({ ...edit, quiz: edit.quiz.filter((_, j) => j !== i) })}>
                    {tt.remove}
                  </button>
                </div>
              </div>
            );
          })}
          <button type="button" className="link small" onClick={() => setEdit({ ...edit, quiz: [...edit.quiz, { id: newId(), type: "single", question: "", choices: ["", ""], answer: 0 }] })}>
            + {tt.addQuizQuestion}
          </button>
          {edit.quiz.length > 0 && (
            <>
              <strong className="small">{tt.settings}</strong>
              <div className="grid2">
                <label className="field" htmlFor="c-draw">
                  <span>{tt.drawCount}</span>
                  <input id="c-draw" type="number" min={1} value={edit.draw_count ?? ""} onChange={(e) => setEdit({ ...edit, draw_count: numOrNull(e.target.value) })} />
                </label>
                <label className="field" htmlFor="c-max">
                  <span>{tt.maxAttempts}</span>
                  <input id="c-max" type="number" min={1} max={20} value={edit.max_attempts ?? ""} onChange={(e) => setEdit({ ...edit, max_attempts: numOrNull(e.target.value) })} />
                </label>
                <label className="field" htmlFor="c-wait">
                  <span>{tt.retryWait}</span>
                  <input id="c-wait" type="number" min={0} max={720} value={edit.retry_wait_hours} onChange={(e) => setEdit({ ...edit, retry_wait_hours: Math.min(720, Math.max(0, Number(e.target.value) || 0)) })} />
                </label>
                <label className="field" htmlFor="c-repeat">
                  <span>{tt.repeatMonths}</span>
                  <input id="c-repeat" type="number" min={1} max={60} value={edit.repeat_months ?? ""} onChange={(e) => setEdit({ ...edit, repeat_months: numOrNull(e.target.value) })} />
                </label>
              </div>
            </>
          )}
          <label className="check">
            <input type="checkbox" checked={edit.open_to_audience} onChange={(e) => setEdit({ ...edit, open_to_audience: e.target.checked })} />
            <span>{tt.openToAudience}</span>
          </label>
          {edit.open_to_audience && (
            <AudiencePicker
              withEmployers={false}
              value={{ company_ids: [], location_ids: edit.location_ids ?? [], job_role_ids: edit.job_role_ids ?? [] }}
              onChange={(a) => setEdit({ ...edit, location_ids: a.location_ids, job_role_ids: a.job_role_ids })}
            />
          )}
          <div className="row">
            <button type="button" className="primary" disabled={!edit.title.trim()} onClick={save}>
              {tt.save}
            </button>
            <button type="button" onClick={() => setEdit(null)}>
              {t.cancel}
            </button>
          </div>
        </div>
      )}
      {list.length === 0 && <p className="muted">{tt.noCourses}</p>}
      {list.map((c) => {
        const who = assignments.filter((a) => a.course_id === c.id);
        const employeeAuthor = c.kind === "quiz" && c.created_by && !data.roles.some((r) => r.person_id === c.created_by) ? personName(data.persons.find((p) => p.id === c.created_by)) : "";
        return (
          <article key={c.id} className="card stack">
            <div className="row spread">
              <strong>
                {c.title}
                <span className="pill muted-pill">{c.kind === "quiz" ? tt.kindQuiz : tt.kindCourse}</span>
                {employeeAuthor && <span className="small muted"> · {tt.employeeQuiz(employeeAuthor)}</span>}
              </strong>
              <span className="small muted">
                {c.kind === "course" ? `${c.lessons.length} ${tt.lessons.toLowerCase()} · ` : ""}
                {c.quiz.length} {tt.quiz.toLowerCase()} · {c.pass_percent} %{c.repeat_months ? ` · ↻ ${c.repeat_months}` : ""}
              </span>
            </div>
            <div className="row wrap">
              <button
                type="button"
                className="link"
                onClick={() =>
                  setEdit({
                    ...c,
                    location_ids: c.location_ids ?? [],
                    job_role_ids: c.job_role_ids ?? [],
                    files: {},
                    images: {},
                  })
                }
              >
                {tt.edit}
              </button>
              <button type="button" className="link" onClick={() => setAssigning({ courseId: c.id, people: [], due: "" })}>
                {tt.assign}
              </button>
              {c.quiz.length > 0 && (
                <button type="button" className="link" onClick={() => showResults(c.id)}>
                  {results?.courseId === c.id ? tt.hideResults : tt.results}
                </button>
              )}
            </div>
            {results?.courseId === c.id && (
              <div className="subcard stack-sm">
                {results.data.people.length === 0 ? (
                  <p className="muted small">{tt.noAttempts}</p>
                ) : (
                  <>
                    <table className="table small">
                      <thead>
                        <tr>
                          <th />
                          <th>{tt.attemptsCol}</th>
                          <th>{tt.bestCol}</th>
                          <th>{tt.passedCol}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {results.data.people.map((r) => (
                          <tr key={r.person_id}>
                            <td>{r.name}</td>
                            <td>{r.attempts}</td>
                            <td>{r.best_score != null ? `${r.best_score} %` : ""}</td>
                            <td>{r.passed_at ? fmt.date(r.passed_at) : ""}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <strong className="small">{tt.hardest}</strong>
                    {results.data.questions
                      .filter((q) => q.answered > 0)
                      .map((q) => (
                        <span key={q.id} className="small">
                          {q.question} · {tt.wrongRate(q.wrong, q.answered)}
                        </span>
                      ))}
                  </>
                )}
              </div>
            )}
            {assigning?.courseId === c.id && (
              <div className="stack-sm">
                <strong className="small">{tt.assignTo}</strong>
                <button type="button" className="link small" onClick={() => setAssigning({ ...assigning, people: people.map((p) => p.id) })}>
                  {tt.selectAll}
                </button>
                <div className="checks-grid">
                  {people.map((p) => (
                    <label key={p.id} className="check small">
                      <input
                        type="checkbox"
                        checked={assigning.people.includes(p.id)}
                        onChange={(e) =>
                          setAssigning({ ...assigning, people: e.target.checked ? [...assigning.people, p.id] : assigning.people.filter((x) => x !== p.id) })
                        }
                      />
                      <span>{personName(p)}</span>
                    </label>
                  ))}
                </div>
                <label className="field" htmlFor={`due-${c.id}`}>
                  <span>{tt.dueDate}</span>
                  <input id={`due-${c.id}`} type="date" value={assigning.due} onChange={(e) => setAssigning({ ...assigning, due: e.target.value })} />
                </label>
                <div className="row">
                  <button type="button" className="primary" disabled={!assigning.people.length} onClick={assign}>
                    {tt.assign} ({assigning.people.length})
                  </button>
                  <button type="button" onClick={() => setAssigning(null)}>
                    {t.cancel}
                  </button>
                </div>
              </div>
            )}
            {who.length > 0 && (
              <table className="table small">
                <tbody>
                  {who.map((a) => {
                    const pr = progress.find((x) => x.course_id === c.id && x.person_id === a.person_id);
                    const late = !pr?.passed_at && a.due_date && a.due_date < new Date().toLocaleDateString("en-CA");
                    return (
                      <tr key={a.person_id} className={late ? "warn-row" : ""}>
                        <td>{personName(data.persons.find((p) => p.id === a.person_id))}</td>
                        <td>
                          {pr ? tt.lessonsDone(pr.completed_lessons.filter((id) => c.lessons.some((l) => l.id === id)).length, c.lessons.length) : tt.notStarted}
                          {pr?.best_score != null ? ` · ${tt.score(pr.best_score)}` : ""}
                        </td>
                        <td>
                          {pr?.passed_at ? tt.passedOn(fmt.date(pr.passed_at)) : a.due_date ? `${fmt.date(a.due_date)}${late ? ` · ${tt.overdue}` : ""}` : ""}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </article>
        );
      })}
    </div>
  );
}
