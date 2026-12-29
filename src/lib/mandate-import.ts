import { normalizeHeader } from "./batch/build";
import { nitCheckDigit } from "./movements";

/** Un retiro del archivo, listo para guardarse como movimiento de mandato (una factura por fila). */
export type MandateRowDTO = {
  account: string;
  paidAt: string;
  beneficiary: string;
  identificationRaw: string;
  identification: string;
  checkDigit: string | null;
  personType: "Person" | "Company";
  amount: number;
  fila: number | null;
};

export type MandateParse = {
  rows: MandateRowDTO[];
  /** Filas sin documento: no se pueden facturar a un tercero. */
  withoutDocument: number;
  /** Filas marcadas como vinculadas (la misma empresa, socios, gerentes): no se facturan por mandato. */
  related: { beneficiary: string; document: string; amount: number; tipo: string }[];
  sheet: string | null;
};

const PLACEHOLDER = /^\(?\s*(falta nombre|sin datos|sin nombre)\s*\)?$/i;

const num = (v: unknown) => {
  if (typeof v === "number") return v;
  const n = Number(String(v ?? "").replace(/[$\s.]/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : NaN;
};

// Las fechas del Excel llegan como si fueran UTC (read-excel-file); son hora de Colombia (UTC−5).
// Se redondea al segundo: Excel guarda la hora como fracción de día y llega con milésimas de error.
function bogotaDate(v: unknown): Date | null {
  if (v instanceof Date && !Number.isNaN(v.getTime())) return new Date(Math.round((v.getTime() + 5 * 3600_000) / 1000) * 1000);
  if (typeof v === "string" && v.trim()) {
    const d = new Date(`${v.trim().replace(" ", "T")}-05:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * El documento del tercero según el tipo del archivo: con "nit" es empresa (si trae el DV pegado y es
 * válido se separa; si no, se calcula); lo demás es persona con su cédula tal cual.
 */
export function thirdPartyId(raw: string, tipoDoc: string) {
  const d = raw.replace(/\D/g, "");
  if (/nit/i.test(tipoDoc)) {
    if (d.length === 10 && nitCheckDigit(d.slice(0, 9)) === Number(d[9])) return { identification: d.slice(0, 9), checkDigit: d[9], personType: "Company" as const };
    return { identification: d, checkDigit: String(nitCheckDigit(d)), personType: "Company" as const };
  }
  return { identification: d, checkDigit: null, personType: "Person" as const };
}

/**
 * Lee la hoja de retiros ("Cuenta", "Fecha", "Beneficiario", "Tipo doc.", "Documento", "Valor pagado COP",
 * "Fila en archivo de retiros", "Tipo"). Cada fila con documento es un movimiento independiente: nunca
 * se agrupan personas, porque cada retiro va en su propia factura.
 */
export function parseMandateSheets(sheets: { sheet: string; data: unknown[][] }[]): MandateParse {
  const out: MandateParse = { rows: [], withoutDocument: 0, related: [], sheet: null };
  for (const { sheet, data } of sheets) {
    const start = data.slice(0, 20).findIndex((r) => {
      const h = r.map((c) => normalizeHeader(String(c ?? "")));
      // El archivo de retiros original (Documento, Valor pagado COP) o el organizado que se entrega para
      // facturar (hoja "Para facturar": Identificación, DV, Ingresos de terceros).
      return (h.includes("documento") || h.includes("identificacion")) && h.some((x) => x.startsWith("valor_pagado") || x.startsWith("ingresos_de_terceros"));
    });
    if (start < 0) continue;
    out.sheet = sheet;
    const headers = data[start].map((h) => normalizeHeader(String(h ?? "")));
    const col = (pred: (h: string) => boolean) => headers.findIndex(pred);
    const c = {
      cuenta: col((h) => h === "cuenta"),
      fecha: col((h) => h === "fecha" || h === "fecha_retiro"),
      benef: col((h) => h.startsWith("beneficiario")),
      tipoDoc: col((h) => h.startsWith("tipo_doc")),
      doc: col((h) => h === "documento" || h === "identificacion"),
      dv: col((h) => h === "dv"),
      valor: col((h) => h.startsWith("valor_pagado") || h.startsWith("ingresos_de_terceros")),
      fila: col((h) => h.startsWith("fila")),
      tipo: col((h) => h === "tipo" || h === "estado"),
    };
    for (const r of data.slice(start + 1)) {
      const at = (i: number) => (i >= 0 ? r[i] : null);
      const paidAt = bogotaDate(at(c.fecha));
      const amount = num(at(c.valor));
      if (!paidAt || !Number.isFinite(amount) || amount <= 0) continue;
      // En el archivo organizado el NIT viene sin DV y el DV aparte: se vuelve a juntar para que sea el
      // mismo retiro del archivo original (y no se cargue dos veces).
      const dvCell = String(at(c.dv) ?? "").replace(/\D/g, "");
      const docRaw = String(at(c.doc) ?? "").trim() + (dvCell.length === 1 ? dvCell : "");
      const name = String(at(c.benef) ?? "").replace(/\s+/g, " ").trim();
      const tipo = String(at(c.tipo) ?? "").trim();
      if (!docRaw.replace(/\D/g, "")) {
        out.withoutDocument++;
        continue;
      }
      // La misma JERO, sus socios o gerentes no son terceros del mandato: se dejan por fuera para revisarlos.
      if (/^vinculad/i.test(tipo)) {
        out.related.push({ beneficiary: name, document: docRaw, amount, tipo });
        continue;
      }
      const id = thirdPartyId(docRaw, String(at(c.tipoDoc) ?? ""));
      const fila = Number(at(c.fila));
      out.rows.push({
        account: String(at(c.cuenta) ?? "").trim(),
        paidAt: paidAt.toISOString(),
        beneficiary: PLACEHOLDER.test(name) ? "" : name,
        identificationRaw: docRaw.replace(/\D/g, ""),
        ...id,
        amount,
        fila: Number.isFinite(fila) && fila > 0 ? fila : null,
      });
    }
    break;
  }
  // Un retiro sin nombre cuyo titular sí trae el nombre en otro retiro del archivo (mismo documento):
  // se completa con ese nombre para poder crear al tercero en Siigo.
  const known = new Map<string, string>();
  for (const r of out.rows) if (r.beneficiary && !known.has(r.identification)) known.set(r.identification, r.beneficiary);
  for (const r of out.rows) if (!r.beneficiary && known.has(r.identification)) r.beneficiary = known.get(r.identification)!;
  return out;
}
