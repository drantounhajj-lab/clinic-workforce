import { downloadBlob } from "./excel";

async function exceljs() {
  const mod = (await import("exceljs")) as unknown as { default?: typeof import("exceljs") } & typeof import("exceljs");
  return mod.default ?? mod;
}

export async function saveWorkbook(sheets: { name: string; header: string[]; rows: (string | number | null)[][] }[], file: string) {
  const wb = new (await exceljs()).Workbook();
  for (const sh of sheets) {
    const ws = wb.addWorksheet(sh.name.slice(0, 31).replace(/[\\/*?:[\]]/g, " "));
    ws.addRow(sh.header).font = { bold: true };
    sh.rows.forEach((r) => ws.addRow(r));
    ws.columns.forEach((c) => (c.width = 22));
  }
  downloadBlob(new Blob([await wb.xlsx.writeBuffer()], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), file);
}
