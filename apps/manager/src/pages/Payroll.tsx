import { DEFAULT_EXPORT, DEFAULT_PAY_CODES, PAY_CODE_KEYS } from "@clinic-workforce/timesheet";
import { useCallback, useEffect, useState } from "react";
import { formatDate, friendly } from "../i18n";
import { usePayrollText } from "../payrollI18n";
import { useSession } from "../session";
import { type HolidayRow, must, type Province, supabase } from "../supabase";
import { useEscape } from "../useEscape";

interface BalancePerson {
  person_id: string;
  name: string;
  vacation: number;
  sick: number;
  personal: number;
  vacation_pct: number;
}

interface BalanceEntry {
  id: string;
  hours: number;
  source: string;
  effective_on: string;
  note: string | null;
}

interface Balance {
  company_id: string;
  company_name: string;
  kind: "vacation" | "sick" | "personal";
  hours: number;
  entries: BalanceEntry[];
}

const fmtH = (h: number) => (Math.round(h * 100) / 100).toFixed(2);

/** Vacation, sick and personal hours of everyone at one employer, with adjustments. */
export function Balances({ companyId }: { companyId: string }) {
  const { t, lang } = useSession();
  const p = usePayrollText();
  const [people, setPeople] = useState<BalancePerson[]>([]);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<BalancePerson | null>(null);
  const [detail, setDetail] = useState<Balance[]>([]);
  const [form, setForm] = useState({ kind: "vacation", source: "opening", hours: "", note: "" });
  useEscape(open ? () => setOpen(null) : null);

  const load = useCallback(async () => {
    setError("");
    const { data, error: err } = await supabase.rpc("company_balances", { p_company_id: companyId });
    if (err) setError(friendly(err, t));
    else if (!data?.ok) setError(p.lockErrors[data?.reason] ?? String(data?.reason));
    else setPeople(data.people as BalancePerson[]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);
  useEffect(() => {
    load();
  }, [load]);

  async function openPerson(x: BalancePerson) {
    setOpen(x);
    setForm({ kind: "vacation", source: "opening", hours: "", note: "" });
    const { data } = await supabase.rpc("person_balances", { p_person_id: x.person_id });
    setDetail(((data?.balances as Balance[]) ?? []).filter((b) => b.company_id === companyId));
  }

  async function save() {
    if (!open) return;
    const hours = Number(form.hours.replace(",", "."));
    if (!Number.isFinite(hours) || hours === 0) return;
    const { data, error: err } = await supabase.rpc("adjust_balance", {
      p_person_id: open.person_id,
      p_company_id: companyId,
      p_kind: form.kind,
      p_hours: hours,
      p_source: form.source,
      p_note: form.note,
    });
    if (err) setError(friendly(err, t));
    else if (!data?.ok) setError(p.lockErrors[data?.reason] ?? String(data?.reason));
    else {
      setDetail(((data.balances as Balance[]) ?? []).filter((b) => b.company_id === companyId));
      setForm({ ...form, hours: "", note: "" });
      await load();
    }
  }

  return (
    <section className="card stack">
      <p className="muted small">{p.balancesHint}</p>
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{t.employee}</th>
              <th className="num">{p.vacation}</th>
              <th className="num">{p.sick}</th>
              <th className="num">{p.personal}</th>
              <th className="num">{p.rate}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {people.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  {p.noPeople}
                </td>
              </tr>
            )}
            {people.map((x) => (
              <tr key={x.person_id}>
                <td>{x.name}</td>
                <td className={`num mono ${x.vacation < 0 ? "warn-text" : ""}`}>{fmtH(x.vacation)}</td>
                <td className={`num mono ${x.sick < 0 ? "warn-text" : ""}`}>{fmtH(x.sick)}</td>
                <td className="num mono">{fmtH(x.personal)}</td>
                <td className="num mono">{x.vacation_pct} %</td>
                <td>
                  <button type="button" className="link" onClick={() => openPerson(x)}>
                    {p.adjust}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {open && (
        <div className="overlay" onClick={() => setOpen(null)}>
          <form
            className="dialog wide-dialog"
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              save();
            }}
          >
            <h2>{p.adjustTitle(open.name)}</h2>
            <div className="grid2">
              <label className="field" htmlFor="bal-kind">
                <span>{p.kind}</span>
                <select id="bal-kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                  <option value="vacation">{p.vacation}</option>
                  <option value="sick">{p.sick}</option>
                  <option value="personal">{p.personal}</option>
                </select>
              </label>
              <label className="field" htmlFor="bal-source">
                <span>{p.source}</span>
                <select id="bal-source" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>
                  {["opening", "adjustment", "payout"].map((s) => (
                    <option key={s} value={s}>
                      {p.sources[s]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field" htmlFor="bal-hours">
                <span>{p.hoursToAdd}</span>
                <input id="bal-hours" inputMode="decimal" value={form.hours} onChange={(e) => setForm({ ...form, hours: e.target.value })} required />
              </label>
              <label className="field" htmlFor="bal-note">
                <span>{p.note}</span>
                <input id="bal-note" value={form.note} maxLength={300} onChange={(e) => setForm({ ...form, note: e.target.value })} />
              </label>
            </div>
            <div className="row">
              <span className="spacer" />
              <button type="button" onClick={() => setOpen(null)}>
                {t.close}
              </button>
              <button type="submit" className="primary">
                {p.save}
              </button>
            </div>
            <h3>{p.history}</h3>
            {detail.map((b) => (
              <div key={b.kind} className="stack">
                <strong>
                  {p[b.kind]} : {fmtH(b.hours)} {p.hoursShort}
                </strong>
                <table className="table inner">
                  <tbody>
                    {b.entries.map((e) => (
                      <tr key={e.id}>
                        <td className="small">{formatDate(e.effective_on, lang, { day: "numeric", month: "short", year: "numeric" })}</td>
                        <td className="small">{p.sources[e.source] ?? e.source}</td>
                        <td className="num mono">{e.hours > 0 ? "+" : ""}{fmtH(e.hours)}</td>
                        <td className="small muted">{e.note}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          </form>
        </div>
      )}
    </section>
  );
}

/** Statutory holidays by province, per year. */
export function Holidays() {
  const { t, lang, data, managesCompany } = useSession();
  const p = usePayrollText();
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [rows, setRows] = useState<HolidayRow[]>([]);
  const [msg, setMsg] = useState("");
  const provinces = [...new Set((data?.locations ?? []).map((l) => l.province))].sort() as Province[];
  const [form, setForm] = useState({ province: provinces[0] ?? "QC", date: "", name_fr: "", name_en: "" });
  const editable = (data?.companies ?? []).some((c) => managesCompany(c.id));

  const load = useCallback(async () => {
    const res = await supabase.from("holidays").select("*").gte("date", `${year}-01-01`).lte("date", `${year}-12-31`).order("date");
    setRows((res.data as HolidayRow[]) ?? []);
  }, [year]);
  useEffect(() => {
    load();
  }, [load]);

  async function run(f: () => Promise<void>) {
    setMsg("");
    try {
      await f();
      await load();
    } catch (e) {
      setMsg(friendly(e, t));
    }
  }

  return (
    <section className="card stack">
      <p className="muted small">{p.holidaysHint}</p>
      <div className="row wrap">
        <label className="field" htmlFor="hol-year">
          <span>{p.year}</span>
          <select id="hol-year" value={year} onChange={(e) => setYear(Number(e.target.value))}>
            {[-1, 0, 1, 2].map((d) => {
              const y = new Date().getFullYear() + d;
              return (
                <option key={y} value={y}>
                  {y}
                </option>
              );
            })}
          </select>
        </label>
        {editable && (
          <button
            type="button"
            onClick={() =>
              run(async () => {
                const { data: res, error } = await supabase.rpc("add_default_holidays", { p_year: year });
                if (error) throw error;
                setMsg(res?.ok ? p.added(res.added) : p.lockErrors.not_allowed);
              })
            }
          >
            {p.addDefaults}
          </button>
        )}
        {msg && <span className="muted">{msg}</span>}
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{p.province}</th>
              <th>{p.date}</th>
              <th>{lang === "fr" ? p.nameFr : p.nameEn}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((h) => (
              <tr key={h.id}>
                <td>{h.province}</td>
                <td>
                  {editable ? (
                    <input
                      type="date"
                      aria-label={p.date}
                      defaultValue={h.date}
                      onBlur={(e) => e.target.value && e.target.value !== h.date && run(async () => void must(await supabase.from("holidays").update({ date: e.target.value }).eq("id", h.id)))}
                    />
                  ) : (
                    formatDate(h.date, lang, { weekday: "short", day: "numeric", month: "long" })
                  )}
                </td>
                <td>{lang === "fr" ? h.name_fr : h.name_en}</td>
                <td>
                  {editable && (
                    <button type="button" className="link" onClick={() => run(async () => void must(await supabase.from("holidays").delete().eq("id", h.id)))}>
                      {p.remove}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editable && (
        <form
          className="row wrap"
          onSubmit={(e) => {
            e.preventDefault();
            run(async () => {
              must(await supabase.from("holidays").insert({ ...form, name_en: form.name_en || form.name_fr }));
              setForm({ ...form, date: "", name_fr: "", name_en: "" });
            });
          }}
        >
          <label className="field" htmlFor="hol-prov">
            <span>{p.province}</span>
            <select id="hol-prov" value={form.province} onChange={(e) => setForm({ ...form, province: e.target.value as Province })}>
              {(provinces.length ? provinces : (["QC", "ON"] as Province[])).map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </label>
          <label className="field" htmlFor="hol-date">
            <span>{p.date}</span>
            <input id="hol-date" type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} required />
          </label>
          <label className="field" htmlFor="hol-fr">
            <span>{p.nameFr}</span>
            <input id="hol-fr" value={form.name_fr} onChange={(e) => setForm({ ...form, name_fr: e.target.value })} required maxLength={80} />
          </label>
          <label className="field" htmlFor="hol-en">
            <span>{p.nameEn}</span>
            <input id="hol-en" value={form.name_en} onChange={(e) => setForm({ ...form, name_en: e.target.value })} maxLength={80} />
          </label>
          <button type="submit">{p.add}</button>
        </form>
      )}
    </section>
  );
}

/** Pay codes, the payroll file and leave policy of one company. */
export function PayrollSettings({ companyId }: { companyId: string }) {
  const { t, data, reload, managesCompany } = useSession();
  const p = usePayrollText();
  const company = data?.companies.find((c) => c.id === companyId);
  const [codes, setCodes] = useState<Record<string, string>>(company?.pay_codes ?? {});
  const [exp, setExp] = useState({ ...DEFAULT_EXPORT, ...(company?.payroll_export ?? {}) });
  const [policy, setPolicy] = useState({
    vacation_pct: company?.vacation_pct?.toString() ?? "",
    sick_days_per_year: company?.sick_days_per_year?.toString() ?? "",
    sick_reset_yearly: company?.sick_reset_yearly ?? true,
    hours_per_day: company?.hours_per_day?.toString() ?? "8",
  });
  const [msg, setMsg] = useState("");
  if (!company) return null;
  const editable = managesCompany(companyId);
  const num = (v: string) => (v.trim() === "" ? null : Number(v.replace(",", ".")));

  async function save() {
    const { error } = await supabase
      .from("companies")
      .update({
        pay_codes: Object.fromEntries(Object.entries(codes).filter(([, v]) => v.trim())),
        payroll_export: exp,
        vacation_pct: num(policy.vacation_pct),
        sick_days_per_year: num(policy.sick_days_per_year),
        sick_reset_yearly: policy.sick_reset_yearly,
        hours_per_day: num(policy.hours_per_day) ?? 8,
      })
      .eq("id", companyId);
    setMsg(error ? friendly(error, t) : p.saved);
    if (!error) await reload();
  }

  return (
    <details className="stack">
      <summary>
        <strong>{p.payrollSettings}</strong>
      </summary>
      <fieldset disabled={!editable} className="stack">
        <strong className="small">{p.payCodes}</strong>
        <div className="grid2">
          {PAY_CODE_KEYS.map((k) => (
            <label key={k} className="field" htmlFor={`pc-${companyId}-${k}`}>
              <span>{p.codeNames[k]}</span>
              <input id={`pc-${companyId}-${k}`} value={codes[k] ?? ""} placeholder={DEFAULT_PAY_CODES[k]} maxLength={20} onChange={(e) => setCodes({ ...codes, [k]: e.target.value })} />
            </label>
          ))}
        </div>
        <div className="row wrap">
          <label className="field" htmlFor={`pl-${companyId}`}>
            <span>{p.layout}</span>
            <select id={`pl-${companyId}`} value={exp.layout} onChange={(e) => setExp({ ...exp, layout: e.target.value as "lines" | "columns" })}>
              <option value="lines">{p.layouts.lines}</option>
              <option value="columns">{p.layouts.columns}</option>
            </select>
          </label>
          <label className="field" htmlFor={`pd-${companyId}`}>
            <span>{p.delimiter}</span>
            <select id={`pd-${companyId}`} value={exp.delimiter} onChange={(e) => setExp({ ...exp, delimiter: e.target.value as "," | ";" | "tab" })}>
              <option value=",">,</option>
              <option value=";">;</option>
              <option value="tab">Tab</option>
            </select>
          </label>
          <label className="field" htmlFor={`pdec-${companyId}`}>
            <span>{p.decimal}</span>
            <select id={`pdec-${companyId}`} value={exp.decimal} onChange={(e) => setExp({ ...exp, decimal: e.target.value as "." | "," })}>
              <option value=".">12.50</option>
              <option value=",">12,50</option>
            </select>
          </label>
          <label className="check">
            <input type="checkbox" checked={exp.header} onChange={(e) => setExp({ ...exp, header: e.target.checked })} /> {p.header}
          </label>
        </div>
        <div className="row wrap">
          <label className="field" htmlFor={`vp-${companyId}`}>
            <span>{p.vacationPct}</span>
            <input id={`vp-${companyId}`} inputMode="decimal" value={policy.vacation_pct} onChange={(e) => setPolicy({ ...policy, vacation_pct: e.target.value })} />
          </label>
          <label className="field" htmlFor={`sd-${companyId}`}>
            <span>{p.sickDays}</span>
            <input id={`sd-${companyId}`} inputMode="decimal" value={policy.sick_days_per_year} onChange={(e) => setPolicy({ ...policy, sick_days_per_year: e.target.value })} />
          </label>
          <label className="field" htmlFor={`hd-${companyId}`}>
            <span>{p.hoursPerDay}</span>
            <input id={`hd-${companyId}`} inputMode="decimal" value={policy.hours_per_day} onChange={(e) => setPolicy({ ...policy, hours_per_day: e.target.value })} />
          </label>
          <label className="check">
            <input type="checkbox" checked={policy.sick_reset_yearly} onChange={(e) => setPolicy({ ...policy, sick_reset_yearly: e.target.checked })} /> {p.sickReset}
          </label>
        </div>
        {editable && (
          <div className="row">
            <button type="button" onClick={save}>
              {p.save}
            </button>
            {msg && <span className="muted">{msg}</span>}
          </div>
        )}
      </fieldset>
    </details>
  );
}
