/**
 * Appointments exported from the patient schedule (Medesync or any other), one line per appointment,
 * totalled per day and practitioner. Pure functions, no I/O.
 */

export interface ActivityColumns {
  date: number;
  start: number;
  end: number;
  duration: number;
  provider: number;
  amount: number;
  status: number;
}

export interface ActivityRow {
  date: string;
  provider: string;
  appointments: number;
  booked_minutes: number;
  no_shows: number;
  cancellations: number;
  revenue_cents: number;
}

export const normText = (v: unknown) =>
  String(v ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Which column holds what, from the header row (French or English). -1 = not found. */
export function guessActivityColumns(header: unknown[]): ActivityColumns {
  // Words of each header, matched by their beginning ("rendez-vous" holds no "end")
  const h = header.map((x) => normText(x).split(/[^a-z0-9]+/).filter(Boolean));
  const has = (words: string[], list: string[]) => words.some((w) => list.some((x) => w.startsWith(x)));
  const find = (words: string[], not: string[] = []) => h.findIndex((x) => has(x, words) && !has(x, not));
  return {
    date: find(["date", "jour", "day"], ["naissance", "birth", "creat"]),
    start: find(["heure", "debut", "start", "time"], ["fin", "end"]),
    end: find(["fin", "end"]),
    duration: find(["duree", "duration", "minutes"]),
    provider: find(["praticien", "professionnel", "intervenant", "therapeute", "podiatre", "infirmi", "provider", "practitioner", "clinicien", "ressource", "medecin", "doctor", "employe", "staff"]),
    amount: find(["montant", "prix", "total", "revenu", "honoraire", "amount", "fee", "price", "factur", "paid", "paye"]),
    status: find(["statut", "etat", "status", "presence"]),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-11-02", "02/11/2026" (day first), "2026-11-02 09:30", an Excel date or a Date. */
export function parseDay(v: unknown): string | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  if (typeof v === "number" && v > 20000 && v < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86_400_000);
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  }
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m) return `${m[3]}-${pad(+m[2])}-${pad(+m[1])}`;
  return null;
}

/** Minutes after midnight: "09:30", "9h30", "9:30 PM", "2026-11-02 09:30", an Excel time or a Date. */
export function parseClock(v: unknown): number | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.getUTCHours() * 60 + v.getUTCMinutes();
  if (typeof v === "number") return v >= 0 && v < 80000 ? Math.round((v % 1) * 1440) : null;
  const s = normText(v);
  const m = s.match(/(\d{1,2})\s*(?:[:h]\s*(\d{2})?)?\s*(am|pm)?$/);
  if (!m) return null;
  let h = +m[1];
  const min = m[2] ? +m[2] : 0;
  if (m[3] === "pm" && h < 12) h += 12;
  if (m[3] === "am" && h === 12) h = 0;
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/** "45", "1:30", "1h30", "90 min" → minutes. */
export function parseMinutes(v: unknown): number | null {
  if (typeof v === "number") return v >= 0 && v < 1 ? Math.round(v * 1440) : Math.round(v);
  const s = normText(v);
  let m = s.match(/^(\d+)\s*[:h]\s*(\d{1,2})?/);
  if (m) return +m[1] * 60 + (m[2] ? +m[2] : 0);
  m = s.match(/^(\d+(?:[.,]\d+)?)/);
  return m ? Math.round(Number(m[1].replace(",", "."))) : null;
}

/** "1 234,56 $", "$1,234.56", "85" → cents. */
export function parseMoney(v: unknown): number | null {
  if (typeof v === "number") return Math.round(v * 100);
  let s = String(v ?? "").replace(/[\s $€]|CAD/gi, "");
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || s.startsWith("-");
  s = s.replace(/[()-]/g, "");
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    s = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    s = /,\d{1,2}$/.test(s) ? s.replace(/,(?=\d{3}(\D|$))/g, "").replace(",", ".") : s.replace(/,/g, "");
  }
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) * (neg ? -1 : 1) : null;
}

export const isNoShow = (status: string) => /absent|no.?show|non.?present|manque|pas venu|lapin/.test(normText(status));
export const isCancelled = (status: string) => /annul|cancel/.test(normText(status));

/** Totals per day and practitioner, plus the lines that couldn't be read. */
export function aggregateAppointments(table: unknown[][], col: ActivityColumns, defaultMinutes = 30): { rows: ActivityRow[]; skipped: number[] } {
  const map = new Map<string, ActivityRow>();
  const skipped: number[] = [];
  table.forEach((r, i) => {
    const date = col.date >= 0 ? parseDay(r[col.date]) : null;
    if (!date) {
      if (r.some((x) => String(x ?? "").trim())) skipped.push(i);
      return;
    }
    const provider = col.provider >= 0 ? String(r[col.provider] ?? "").trim().replace(/\s+/g, " ") || "—" : "—";
    const status = col.status >= 0 ? String(r[col.status] ?? "") : "";
    const key = `${date}|${provider.toLowerCase()}`;
    const row = map.get(key) ?? { date, provider, appointments: 0, booked_minutes: 0, no_shows: 0, cancellations: 0, revenue_cents: 0 };
    map.set(key, row);
    if (isCancelled(status)) {
      row.cancellations += 1;
      return;
    }
    let minutes = col.duration >= 0 ? parseMinutes(r[col.duration]) : null;
    if (minutes === null && col.start >= 0 && col.end >= 0) {
      const a = parseClock(r[col.start]);
      const b = parseClock(r[col.end]);
      if (a !== null && b !== null && b > a) minutes = b - a;
    }
    row.appointments += 1;
    row.booked_minutes += Math.max(0, Math.min(480, minutes ?? defaultMinutes));
    if (isNoShow(status)) row.no_shows += 1;
    row.revenue_cents += col.amount >= 0 ? (parseMoney(r[col.amount]) ?? 0) : 0;
  });
  return { rows: [...map.values()].sort((a, b) => a.date.localeCompare(b.date) || a.provider.localeCompare(b.provider)), skipped };
}
