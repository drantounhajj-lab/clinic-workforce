import { type ActivityColumns, type ActivityRow, aggregateAppointments, guessActivityColumns, normText } from "@clinic-workforce/timesheet";
import { addDays } from "@clinic-workforce/rules";
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatDate, friendly } from "../i18n";
import { personName, useSession } from "../session";
import { supabase } from "../supabase";
import { useEscape } from "../useEscape";
import { exceljs, parseCsv } from "./ImportSchedule";

const en = {
  title: "Clinic performance",
  hint: "From your patient schedule (Medesync): export the appointment list (one line per appointment) as CSV or Excel, then import it here. Labour cost comes from hours punched × hourly rate.",
  clinic: "Clinic",
  allClinics: "All my clinics",
  period: "Period",
  periods: { lastWeek: "Last week", thisWeek: "This week", thisMonth: "This month", lastMonth: "Last month", last30: "Last 30 days" } as Record<string, string>,
  importBtn: "Import appointments",
  lastImport: (d: string) => `Appointments imported up to ${d}.`,
  noImport: "No appointments imported yet for these clinics.",
  revenue: "Revenue",
  labour: "Labour cost",
  labourPct: "Labour %",
  fill: "Schedules filled",
  empty: "Empty hours",
  noShows: "No-shows",
  perHour: "Revenue / hour worked",
  appointments: "Appointments",
  booked: "Booked (h)",
  scheduled: "Scheduled (h)",
  worked: "Worked (h)",
  date: "Day",
  practitioner: "Practitioner",
  byDay: "By day",
  byPractitioner: "By practitioner",
  unrated: (h: string) => `${h} h worked by people without an hourly rate: labour cost is understated. Add rates in Employees.`,
  notLinked: "not linked to an employee",
  // import
  file: "File (CSV or Excel)",
  columns: "Columns",
  colNames: { date: "Date", start: "Start time", end: "End time", duration: "Duration (min)", provider: "Practitioner", amount: "Amount", status: "Status" } as Record<string, string>,
  none: "—",
  preview: (rows: number, days: number) => `${rows} line(s) over ${days} day(s). Days in this file replace what was imported for them.`,
  skipped: (n: number) => `${n} line(s) without a date were skipped.`,
  employee: "Employee",
  doImport: "Import",
  imported: (rows: number, days: number) => `Imported: ${rows} line(s), ${days} day(s).`,
  cancel: "Cancel",
  needDate: "Choose the date column.",
};
const fr: typeof en = {
  title: "Rendement des cliniques",
  hint: "Depuis votre agenda patients (Medesync) : exportez la liste des rendez-vous (une ligne par rendez-vous) en CSV ou Excel, puis importez-la ici. Le coût de main-d'œuvre vient des heures pointées × taux horaire.",
  clinic: "Clinique",
  allClinics: "Toutes mes cliniques",
  period: "Période",
  periods: { lastWeek: "Semaine dernière", thisWeek: "Cette semaine", thisMonth: "Ce mois-ci", lastMonth: "Mois dernier", last30: "30 derniers jours" },
  importBtn: "Importer les rendez-vous",
  lastImport: (d) => `Rendez-vous importés jusqu'au ${d}.`,
  noImport: "Aucun rendez-vous importé pour ces cliniques.",
  revenue: "Revenus",
  labour: "Coût de main-d'œuvre",
  labourPct: "% main-d'œuvre",
  fill: "Horaires remplis",
  empty: "Heures vides",
  noShows: "Absences",
  perHour: "Revenus / heure travaillée",
  appointments: "Rendez-vous",
  booked: "Réservé (h)",
  scheduled: "À l'horaire (h)",
  worked: "Travaillé (h)",
  date: "Jour",
  practitioner: "Praticien",
  byDay: "Par jour",
  byPractitioner: "Par praticien",
  unrated: (h) => `${h} h travaillées par des personnes sans taux horaire : le coût est sous-estimé. Ajoutez les taux dans Employés.`,
  notLinked: "non lié à un employé",
  file: "Fichier (CSV ou Excel)",
  columns: "Colonnes",
  colNames: { date: "Date", start: "Heure de début", end: "Heure de fin", duration: "Durée (min)", provider: "Praticien", amount: "Montant", status: "Statut" },
  none: "—",
  preview: (rows, days) => `${rows} ligne(s) sur ${days} jour(s). Les jours de ce fichier remplacent ce qui avait été importé pour eux.`,
  skipped: (n) => `${n} ligne(s) sans date ignorée(s).`,
  employee: "Employé",
  doImport: "Importer",
  imported: (rows, days) => `Importé : ${rows} ligne(s), ${days} jour(s).`,
  cancel: "Annuler",
  needDate: "Choisissez la colonne de la date.",
};

interface Day {
  location_id: string;
  date: string;
  revenue_cents: number;
  appointments: number;
  booked_minutes: number;
  no_shows: number;
  cancellations: number;
  provider_scheduled_minutes: number;
  worked_minutes: number;
  labour_cost_cents: number;
  unrated_minutes: number;
}
interface Provider {
  location_id: string;
  person_id: string | null;
  name: string;
  appointments: number;
  booked_minutes: number;
  no_shows: number;
  revenue_cents: number;
  scheduled_minutes: number;
}

const ALL = "__all__";
const h1 = (m: number) => (m / 60).toFixed(1);
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((100 * a) / b)} %` : "—");

function range(kind: string, today: string): [string, string] {
  const d = new Date(`${today}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  const monday = addDays(today, -dow);
  const first = `${today.slice(0, 7)}-01`;
  if (kind === "thisWeek") return [monday, today];
  if (kind === "thisMonth") return [first, today];
  if (kind === "lastMonth") {
    const prev = addDays(first, -1);
    return [`${prev.slice(0, 7)}-01`, prev];
  }
  if (kind === "last30") return [addDays(today, -29), today];
  return [addDays(monday, -7), addDays(monday, -1)];
}

export function Performance() {
  const { t: base, lang, data, locationsWith } = useSession();
  const t = lang === "fr" ? fr : en;
  const clinics = locationsWith("reports");
  const [clinicId, setClinicId] = useState(ALL);
  const [periodKind, setPeriodKind] = useState("lastWeek");
  const today = new Date().toLocaleDateString("en-CA");
  const [from, to] = range(periodKind, today);
  const [days, setDays] = useState<Day[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [lastImport, setLastImport] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [importing, setImporting] = useState(false);
  const scope = clinicId === ALL ? clinics.map((c) => c.id) : [clinicId];

  const load = useCallback(async () => {
    if (!scope.length) return;
    setError("");
    const { data: res, error: err } = await supabase.rpc("clinic_performance", { p_location_ids: scope, p_from: from, p_to: to });
    if (err) return setError(friendly(err, base));
    setDays((res?.days as Day[]) ?? []);
    setProviders((res?.providers as Provider[]) ?? []);
    setLastImport(res?.last_import ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clinicId, from, to, clinics.length]);
  useEffect(() => {
    load();
  }, [load]);

  if (!data) return null;
  const nameOf = (id: string) => data.locations.find((l) => l.id === id)?.name ?? "";
  const byClinic = scope.map((id) => {
    const d = days.filter((x) => x.location_id === id);
    const sum = (k: keyof Day) => d.reduce((a, x) => a + (x[k] as number), 0);
    return {
      id,
      revenue: sum("revenue_cents"),
      labour: sum("labour_cost_cents"),
      booked: sum("booked_minutes"),
      scheduled: sum("provider_scheduled_minutes"),
      worked: sum("worked_minutes"),
      appointments: sum("appointments"),
      noShows: sum("no_shows"),
      unrated: sum("unrated_minutes"),
    };
  });
  const money = (cents: number) => new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA", { style: "currency", currency: "CAD", maximumFractionDigits: 0 }).format(cents / 100);

  return (
    <div className="stack-lg">
      <section className="controls card">
        {clinics.length > 1 && (
          <label className="field" htmlFor="perf-clinic">
            <span>{t.clinic}</span>
            <select id="perf-clinic" value={clinicId} onChange={(e) => setClinicId(e.target.value)}>
              <option value={ALL}>{t.allClinics}</option>
              {clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field" htmlFor="perf-period">
          <span>{t.period}</span>
          <select id="perf-period" value={periodKind} onChange={(e) => setPeriodKind(e.target.value)}>
            {Object.entries(t.periods).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <span className="muted small">
          {formatDate(from, lang, { day: "numeric", month: "short" })} – {formatDate(to, lang, { day: "numeric", month: "short", year: "numeric" })}
        </span>
        <div className="actions">
          <button type="button" className="primary" onClick={() => setImporting(true)}>
            {t.importBtn}
          </button>
        </div>
      </section>
      <p className="muted small">{t.hint}</p>
      {(error || notice) && <p className={error ? "error" : "notice"}>{error || notice}</p>}
      <p className="muted small">{lastImport ? t.lastImport(formatDate(lastImport, lang, { day: "numeric", month: "long", year: "numeric" })) : t.noImport}</p>

      <div className="kpi-grid">
        {byClinic.map((c) => (
          <section key={c.id} className="card stack">
            <h2>{nameOf(c.id)}</h2>
            <dl className="kpis">
              <div>
                <dt>{t.revenue}</dt>
                <dd>{money(c.revenue)}</dd>
              </div>
              <div>
                <dt>{t.labour}</dt>
                <dd>{money(c.labour)}</dd>
              </div>
              <div>
                <dt>{t.labourPct}</dt>
                <dd className={c.revenue > 0 && c.labour / c.revenue > 0.35 ? "warn-text" : ""}>{pct(c.labour, c.revenue)}</dd>
              </div>
              <div>
                <dt>{t.fill}</dt>
                <dd className={c.scheduled > 0 && c.booked / c.scheduled < 0.8 ? "warn-text" : ""}>{pct(c.booked, c.scheduled)}</dd>
              </div>
              <div>
                <dt>{t.empty}</dt>
                <dd>{h1(Math.max(0, c.scheduled - c.booked))} h</dd>
              </div>
              <div>
                <dt>{t.noShows}</dt>
                <dd>
                  {c.noShows} ({pct(c.noShows, c.appointments)})
                </dd>
              </div>
              <div>
                <dt>{t.perHour}</dt>
                <dd>{c.worked > 0 ? money((c.revenue * 60) / c.worked) : "—"}</dd>
              </div>
            </dl>
            {c.unrated > 0 && <p className="warn-text small">{t.unrated(h1(c.unrated))}</p>}
          </section>
        ))}
      </div>

      <section className="card table-wrap">
        <h2 className="pad">{t.byPractitioner}</h2>
        <table className="table">
          <thead>
            <tr>
              <th>{t.practitioner}</th>
              {scope.length > 1 && <th>{t.clinic}</th>}
              <th className="num">{t.scheduled}</th>
              <th className="num">{t.booked}</th>
              <th>{t.fill}</th>
              <th className="num">{t.empty}</th>
              <th className="num">{t.appointments}</th>
              <th className="num">{t.noShows}</th>
              <th className="num">{t.revenue}</th>
            </tr>
          </thead>
          <tbody>
            {providers.map((p) => {
              const fill = p.scheduled_minutes > 0 ? Math.min(100, Math.round((100 * p.booked_minutes) / p.scheduled_minutes)) : null;
              return (
                <tr key={`${p.location_id}|${p.person_id ?? p.name}`}>
                  <td>
                    {p.name}
                    {!p.person_id && <span className="muted small"> · {t.notLinked}</span>}
                  </td>
                  {scope.length > 1 && <td className="small">{nameOf(p.location_id)}</td>}
                  <td className="num mono">{h1(p.scheduled_minutes)}</td>
                  <td className="num mono">{h1(p.booked_minutes)}</td>
                  <td>
                    {fill === null ? (
                      "—"
                    ) : (
                      <span className="bar" title={`${fill} %`}>
                        <span className={fill < 80 ? "bar-fill warn" : "bar-fill"} style={{ width: `${fill}%` }} />
                        <span className="bar-label">{fill} %</span>
                      </span>
                    )}
                  </td>
                  <td className="num mono">{p.scheduled_minutes > 0 ? h1(Math.max(0, p.scheduled_minutes - p.booked_minutes)) : "—"}</td>
                  <td className="num mono">{p.appointments}</td>
                  <td className="num mono">{p.no_shows}</td>
                  <td className="num mono">{money(p.revenue_cents)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className="card table-wrap">
        <h2 className="pad">{t.byDay}</h2>
        <table className="table">
          <thead>
            <tr>
              <th>{t.date}</th>
              {scope.length > 1 && <th>{t.clinic}</th>}
              <th className="num">{t.revenue}</th>
              <th className="num">{t.labour}</th>
              <th className="num">{t.labourPct}</th>
              <th className="num">{t.worked}</th>
              <th className="num">{t.scheduled}</th>
              <th className="num">{t.booked}</th>
              <th className="num">{t.fill}</th>
              <th className="num">{t.noShows}</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={`${d.location_id}|${d.date}`}>
                <td>{formatDate(d.date, lang, { weekday: "short", day: "numeric", month: "short" })}</td>
                {scope.length > 1 && <td className="small">{nameOf(d.location_id)}</td>}
                <td className="num mono">{money(d.revenue_cents)}</td>
                <td className="num mono">{money(d.labour_cost_cents)}</td>
                <td className="num mono">{pct(d.labour_cost_cents, d.revenue_cents)}</td>
                <td className="num mono">{h1(d.worked_minutes)}</td>
                <td className="num mono">{h1(d.provider_scheduled_minutes)}</td>
                <td className="num mono">{h1(d.booked_minutes)}</td>
                <td className="num mono">{pct(d.booked_minutes, d.provider_scheduled_minutes)}</td>
                <td className="num mono">{d.no_shows}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {importing && (
        <ImportActivity
          clinics={clinics.map((c) => ({ id: c.id, name: c.name }))}
          initialClinic={clinicId === ALL ? clinics[0]?.id : clinicId}
          t={t}
          onClose={() => setImporting(false)}
          onDone={async (text) => {
            setImporting(false);
            setNotice(text);
            await load();
          }}
        />
      )}
    </div>
  );
}

type T = typeof en;

function ImportActivity({ clinics, initialClinic, t, onClose, onDone }: { clinics: { id: string; name: string }[]; initialClinic?: string; t: T; onClose: () => void; onDone: (text: string) => Promise<void> }) {
  useEscape(onClose);
  const { t: base, data } = useSession();
  const [clinic, setClinic] = useState(initialClinic ?? clinics[0]?.id ?? "");
  const [table, setTable] = useState<unknown[][] | null>(null);
  const [col, setCol] = useState<ActivityColumns | null>(null);
  const [links, setLinks] = useState<Record<string, string>>({});
  const [aliases, setAliases] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    supabase
      .from("provider_aliases")
      .select("alias, person_id")
      .then(({ data: rows }) => setAliases(Object.fromEntries(((rows as { alias: string; person_id: string }[]) ?? []).map((r) => [r.alias, r.person_id]))));
  }, []);

  const result = useMemo(() => (table && col && col.date >= 0 ? aggregateAppointments(table.slice(1), col) : null), [table, col]);
  const staff = useMemo(() => {
    if (!data) return [];
    const ids = new Set(data.employments.filter((e) => e.employment_locations.some((x) => x.location_id === clinic)).map((e) => e.person_id));
    return data.persons.filter((p) => ids.has(p.id)).sort((a, b) => personName(a).localeCompare(personName(b)));
  }, [data, clinic]);
  const providers = useMemo(() => [...new Set((result?.rows ?? []).map((r) => r.provider))], [result]);

  // Practitioners matched by name ("First Last", "Last First", "Last, First", with or without "Dr")
  useEffect(() => {
    const next: Record<string, string> = {};
    for (const name of providers) {
      const known = aliases[name.trim().toLowerCase()];
      if (known && staff.some((x) => x.id === known)) {
        next[name] = known;
        continue;
      }
      const n = normText(name).replace(/^(dr|dre|mme|m)\.?\s+/, "").replace(/,/g, "");
      const p = staff.find((x) => [normText(`${x.first_name} ${x.last_name}`), normText(`${x.last_name} ${x.first_name}`)].includes(n));
      if (p) next[name] = p.id;
    }
    setLinks(next);
  }, [providers, staff, aliases]);

  async function read(file: File) {
    setError("");
    try {
      let rows: unknown[][];
      if (/\.csv$|\.txt$/i.test(file.name)) rows = parseCsv(await file.text());
      else {
        const wb = new (await exceljs()).Workbook();
        await wb.xlsx.load(await file.arrayBuffer());
        rows = [];
        wb.worksheets[0].eachRow((r) => {
          rows.push((r.values as unknown[]).slice(1).map((v) => (v && typeof v === "object" && "result" in (v as object) ? (v as { result: unknown }).result : v)));
        });
      }
      setTable(rows);
      setCol(guessActivityColumns(rows[0] ?? []));
    } catch (e) {
      setError(friendly(e, base));
    }
  }

  async function save() {
    if (!result) return setError(t.needDate);
    setBusy(true);
    const rows = result.rows.map((r: ActivityRow) => ({ ...r, person_id: links[r.provider] ?? null }));
    const { data: res, error: err } = await supabase.rpc("import_clinic_activity", { p_location_id: clinic, p_rows: rows });
    setBusy(false);
    if (err) return setError(friendly(err, base));
    if (!res?.ok) return setError(String(res?.reason));
    await onDone(t.imported(res.rows, res.days));
  }

  const header = (table?.[0] ?? []).map((x) => String(x ?? ""));
  const dayCount = new Set((result?.rows ?? []).map((r) => r.date)).size;
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog wide-dialog" role="dialog" aria-modal="true" aria-label={t.importBtn} onClick={(e) => e.stopPropagation()}>
        <h2>{t.importBtn}</h2>
        <div className="grid2">
          <label className="field" htmlFor="act-clinic">
            <span>{t.clinic}</span>
            <select id="act-clinic" value={clinic} onChange={(e) => setClinic(e.target.value)}>
              {clinics.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field" htmlFor="act-file">
            <span>{t.file}</span>
            <input id="act-file" type="file" accept=".csv,.txt,.xlsx" onChange={(e) => e.target.files?.[0] && read(e.target.files[0])} />
          </label>
        </div>
        {col && (
          <>
            <strong className="small">{t.columns}</strong>
            <div className="grid2">
              {(Object.keys(t.colNames) as (keyof ActivityColumns)[]).map((k) => (
                <label key={k} className="field" htmlFor={`act-col-${k}`}>
                  <span>{t.colNames[k]}</span>
                  <select id={`act-col-${k}`} value={col[k]} onChange={(e) => setCol({ ...col, [k]: Number(e.target.value) })}>
                    <option value={-1}>{t.none}</option>
                    {header.map((h, i) => (
                      <option key={i} value={i}>
                        {h || `#${i + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          </>
        )}
        {result && (
          <>
            <p className="muted small">
              {t.preview(result.rows.length, dayCount)} {result.skipped.length > 0 && t.skipped(result.skipped.length)}
            </p>
            <div className="table-wrap" style={{ maxHeight: 320 }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>{t.practitioner}</th>
                    <th>{t.employee}</th>
                    <th className="num">{t.appointments}</th>
                    <th className="num">{t.booked}</th>
                    <th className="num">{t.noShows}</th>
                    <th className="num">{t.revenue}</th>
                  </tr>
                </thead>
                <tbody>
                  {providers.map((name) => {
                    const mine = result.rows.filter((r) => r.provider === name);
                    const s = (k: keyof ActivityRow) => mine.reduce((a, r) => a + (r[k] as number), 0);
                    return (
                      <tr key={name}>
                        <td>{name}</td>
                        <td>
                          <select aria-label={`${t.employee} : ${name}`} value={links[name] ?? ""} onChange={(e) => setLinks({ ...links, [name]: e.target.value })}>
                            <option value="">{t.notLinked}</option>
                            {staff.map((p) => (
                              <option key={p.id} value={p.id}>
                                {personName(p)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="num mono">{s("appointments")}</td>
                        <td className="num mono">{h1(s("booked_minutes"))}</td>
                        <td className="num mono">{s("no_shows")}</td>
                        <td className="num mono">{(s("revenue_cents") / 100).toFixed(2)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
        {error && <p className="error">{error}</p>}
        <div className="row">
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="button" className="primary" onClick={save} disabled={busy || !result || result.rows.length === 0}>
            {t.doImport}
          </button>
        </div>
      </div>
    </div>
  );
}
