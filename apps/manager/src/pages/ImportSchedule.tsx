import { useEscape } from "../useEscape";
import { useState } from "react";
import { downloadBlob } from "../excel";
import { friendly } from "../i18n";
import { personName, useSession } from "../session";
import { supabase } from "../supabase";

/** One spreadsheet row, matched to the clinic's people and positions. */
interface Row {
  line: number;
  who: string;
  employmentId: string | null;
  date: string | null;
  start: string | null;
  end: string | null;
  breakMinutes: number;
  jobRoleId: string | null;
  problems: string[];
}

export const norm = (v: unknown) =>
  String(v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Which column holds what, from the header row (French or English). */
function columns(header: unknown[]) {
  const find = (...words: string[]) => header.findIndex((h) => words.some((w) => norm(h).startsWith(w)));
  return {
    who: find("employe", "employee", "nom", "name", "courriel", "email", "personne", "person"),
    date: find("date", "jour", "day"),
    start: find("debut", "start", "de", "from", "arrivee"),
    end: find("fin", "end", "a", "to", "depart"),
    break: find("pause", "break", "diner", "lunch"),
    position: find("poste", "position", "role"),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

export async function exceljs() {
  const mod = (await import("exceljs")) as unknown as { default?: typeof import("exceljs") } & typeof import("exceljs");
  return mod.default ?? mod;
}

export function parseDate(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  if (typeof v === "number" && v > 20000 && v < 80000) {
    // Excel serial date
    const d = new Date(Date.UTC(1899, 11, 30) + v * 86_400_000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/); // day/month/year (Canada, French)
  if (m) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  return null;
}

export function parseTime(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return `${pad(v.getUTCHours())}:${pad(v.getUTCMinutes())}`;
  if (typeof v === "number" && v >= 0 && v < 1) {
    const mins = Math.round(v * 1440);
    return `${pad(Math.floor(mins / 60) % 24)}:${pad(mins % 60)}`;
  }
  const s = norm(v).replace(/\s/g, "");
  const m = s.match(/^(\d{1,2})(?:[:h](\d{2})?)?(am|pm)?$/);
  if (!m) return null;
  let h = +m[1];
  const min = m[2] ? +m[2] : 0;
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${pad(h)}:${pad(min)}`;
}

export function parseCsv(text: string): string[][] {
  const delim = (text.split("\n")[0].match(/;/g)?.length ?? 0) > (text.split("\n")[0].match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows.filter((r) => r.some((x) => x.trim()));
}

export function ImportSchedule({ locationId, onClose, onDone }: { locationId: string; onClose: () => void; onDone: (text: string) => Promise<void> }) {
  useEscape(onClose);
  const { t, lang, data } = useSession();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  if (!data) return null;

  const staff = data.employments.filter((e) => e.employment_locations.some((x) => x.location_id === locationId));
  const findEmployment = (who: string): string | null | undefined => {
    const n = norm(who);
    if (!n) return null;
    for (const e of staff) {
      const p = data.persons.find((x) => x.id === e.person_id);
      if (!p) continue;
      const names = [norm(p.email), norm(`${p.first_name} ${p.last_name}`), norm(`${p.last_name} ${p.first_name}`), norm(`${p.last_name}, ${p.first_name}`)];
      if (names.includes(n)) return e.id;
    }
    return undefined; // not found (empty means an open shift)
  };
  const findPosition = (v: unknown): string | null | undefined => {
    const n = norm(v);
    if (!n) return null;
    return data.jobRoles.find((j) => norm(j.name_fr) === n || norm(j.name_en) === n)?.id;
  };

  async function read(file: File) {
    setError("");
    setRows(null);
    try {
      let table: unknown[][];
      if (/\.csv$|\.txt$/i.test(file.name)) table = parseCsv(await file.text());
      else {
        const wb = new (await exceljs()).Workbook();
        await wb.xlsx.load(await file.arrayBuffer());
        const ws = wb.worksheets[0];
        table = [];
        ws.eachRow((r) => {
          const values = (r.values as unknown[]).slice(1).map((v) => (v && typeof v === "object" && "result" in (v as object) ? (v as { result: unknown }).result : v));
          table.push(values);
        });
      }
      if (table.length < 2) throw new Error(t.importHint);
      const col = columns(table[0]);
      if (col.date < 0 || col.start < 0 || col.end < 0) throw new Error(t.importHint);
      setRows(
        table.slice(1).map((r, i) => {
          const who = col.who >= 0 ? String(r[col.who] ?? "").trim() : "";
          const employmentId = findEmployment(who);
          const date = parseDate(r[col.date]);
          const start = parseTime(r[col.start]);
          const end = parseTime(r[col.end]);
          const pos = col.position >= 0 ? findPosition(r[col.position]) : null;
          const problems: string[] = [];
          if (who && employmentId === undefined) problems.push("person");
          if (!date) problems.push("date");
          if (!start || !end || start === end) problems.push("time");
          if (pos === undefined) problems.push("position");
          return {
            line: i + 2,
            who,
            employmentId: employmentId ?? null,
            date,
            start,
            end,
            breakMinutes: col.break >= 0 ? Math.max(0, Math.min(480, Math.round(Number(r[col.break]) || 0))) : 0,
            jobRoleId: pos ?? null,
            problems,
          };
        }),
      );
    } catch (e) {
      setError(friendly(e, t));
    }
  }

  async function template() {
    const wb = new (await exceljs()).Workbook();
    const ws = wb.addWorksheet(lang === "fr" ? "Horaire" : "Schedule");
    ws.columns = (lang === "fr" ? ["Employé", "Date", "Début", "Fin", "Pause (min)", "Poste"] : ["Employee", "Date", "Start", "End", "Break (min)", "Position"]).map((h) => ({
      header: h,
      width: 24,
    }));
    const sample = staff.slice(0, 2).map((e) => personName(data!.persons.find((p) => p.id === e.person_id)));
    ws.addRow([sample[0] ?? "Marie Tremblay", "2027-01-11", "08:00", "16:00", 30, ""]);
    ws.addRow([sample[1] ?? "", "2027-01-11", "13:00", "17:00", 0, data!.jobRoles[0] ? (lang === "fr" ? data!.jobRoles[0].name_fr : data!.jobRoles[0].name_en) : ""]);
    ws.getRow(1).font = { bold: true };
    downloadBlob(new Blob([await wb.xlsx.writeBuffer()], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), lang === "fr" ? "modele-horaire.xlsx" : "schedule-template.xlsx");
  }

  async function importNow() {
    if (!rows) return;
    const good = rows.filter((r) => r.problems.length === 0);
    setBusy(true);
    const { data: res, error: err } = await supabase.rpc("import_shifts", {
      p_location_id: locationId,
      p_rows: good.map((r) => ({ employment_id: r.employmentId, date: r.date, start: r.start, end: r.end, break_minutes: r.breakMinutes, job_role_id: r.jobRoleId })),
    });
    setBusy(false);
    if (err || !res?.ok) setError(err ? friendly(err, t) : t.error);
    else {
      await onDone(t.importDone(res.added, res.skipped));
      onClose();
    }
  }

  const good = rows?.filter((r) => r.problems.length === 0).length ?? 0;
  const bad = (rows?.length ?? 0) - good;
  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog stack wide-dialog" role="dialog" aria-modal="true" aria-labelledby="imp-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="imp-title">{t.importTitle}</h2>
        <p className="muted small">{t.importHint}</p>
        <div className="row">
          <label className="button-like" htmlFor="imp-file">
            {t.importChoose}
            <input id="imp-file" type="file" accept=".xlsx,.csv" className="visually-hidden" onChange={(e) => e.target.files?.[0] && read(e.target.files[0])} />
          </label>
          <button type="button" className="link" onClick={template}>
            {t.importTemplate}
          </button>
        </div>
        {rows && (
          <>
            <p className="small">{t.importRows(good, bad)}</p>
            <div className="grid-wrap" style={{ maxHeight: 320, overflow: "auto" }}>
              <table className="table small">
                <tbody>
                  {rows.slice(0, 200).map((r) => (
                    <tr key={r.line} className={r.problems.length ? "warn-row" : ""}>
                      <td className="muted">{r.line}</td>
                      <td>{r.who || t.openShiftLabel}</td>
                      <td>{r.date ?? "?"}</td>
                      <td>
                        {r.start ?? "?"}–{r.end ?? "?"}
                      </td>
                      <td>{r.problems.map((p) => t.importProblems[p]).join(", ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {error && <p className="error">{error}</p>}
        <div className="row">
          <button type="button" className="primary" disabled={!good || busy} onClick={importNow}>
            {t.importGo(good)}
          </button>
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
}
