"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { parseMandateSheets, type MandateParse } from "@/lib/mandate-import";
import { ProgressPanel, type ProgressState } from "@/components/progress";
import { importMandateChunk } from "../actions";

const CHUNK = 250;
const money = (n: number) => n.toLocaleString("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 0 });

/** Carga del archivo de retiros de un mandato: una fila = un movimiento = una factura. */
export function ImportMandateForm({ models }: { models: { id: number; name: string; shortName: string }[] }) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [modelId, setModelId] = useState(models[0]?.id ?? 0);
  const [state, setState] = useState<ProgressState | null>(null);
  const [left, setLeft] = useState<Pick<MandateParse, "withoutDocument" | "related"> | null>(null);
  const busy = state?.kind === "working";

  async function run(e: React.FormEvent) {
    e.preventDefault();
    const file = fileRef.current?.files?.[0];
    if (!file || !modelId) return;
    setLeft(null);
    try {
      setState({ kind: "working", title: "Leyendo el archivo…", detail: file.name });
      const { default: readXlsxFile } = await import("read-excel-file/universal");
      const parsed = parseMandateSheets((await readXlsxFile(await file.arrayBuffer())) as never);
      if (!parsed.rows.length) {
        setState({ kind: "error", title: "No se encontraron retiros", detail: 'El archivo debe tener una hoja con las columnas "Fecha", "Beneficiario", "Tipo doc.", "Documento" y "Valor pagado COP".' });
        return;
      }
      let importId: number | null = null;
      let inserted = 0;
      for (let i = 0; i < parsed.rows.length; i += CHUNK) {
        setState({
          kind: "working",
          title: `Cargando retiros: ${i.toLocaleString("es-CO")} de ${parsed.rows.length.toLocaleString("es-CO")}`,
          detail: `Hoja ${parsed.sheet}`,
          percent: (i / parsed.rows.length) * 100,
        });
        const res = await importMandateChunk({ modelId, importId, fileName: file.name, total: parsed.rows.length, rows: parsed.rows.slice(i, i + CHUNK) });
        if (res.error) throw new Error(res.error);
        importId = res.importId ?? importId;
        inserted += res.inserted ?? 0;
      }
      const repeated = parsed.rows.length - inserted;
      setState({
        kind: "done",
        percent: 100,
        title: `Listo: ${inserted.toLocaleString("es-CO")} retiros cargados (una factura por cada uno)`,
        detail: [
          repeated ? `${repeated.toLocaleString("es-CO")} ya estaban cargados` : "",
          parsed.withoutDocument ? `${parsed.withoutDocument} sin documento no se cargaron` : "",
          parsed.related.length ? `${parsed.related.length} vinculados no se cargaron` : "",
        ].filter(Boolean).join(" · ") || undefined,
      });
      setLeft({ withoutDocument: parsed.withoutDocument, related: parsed.related });
      if (fileRef.current) fileRef.current.value = "";
      router.refresh();
    } catch (err) {
      setState({ kind: "error", title: "No se pudo cargar el archivo", detail: (err as Error).message });
    }
  }

  return (
    <form onSubmit={run} className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label className="label">Modelo de mandato</label>
          <select value={modelId} onChange={(e) => setModelId(Number(e.target.value))} className="input" disabled={busy}>
            {models.map((m) => <option key={m.id} value={m.id}>{m.name} · factura a {m.shortName}</option>)}
          </select>
        </div>
        <div className="min-w-[260px] flex-1">
          <label className="label">Archivo de retiros (.xlsx)</label>
          <input ref={fileRef} type="file" accept=".xlsx" required disabled={busy} className="input file:mr-3 file:rounded file:border-0 file:bg-brand-50 file:px-3 file:py-1 file:text-brand-700" />
        </div>
        <button type="submit" disabled={busy} className="btn-primary">{busy ? "Cargando…" : "Cargar retiros"}</button>
      </div>
      {state && <ProgressPanel state={state} />}
      {left && (left.related.length > 0 || left.withoutDocument > 0) && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <b>No se cargaron (revísalos aparte):</b>
          <ul className="mt-1 list-disc pl-5">
            {left.withoutDocument > 0 && <li>{left.withoutDocument} retiros sin documento del beneficiario: sin tercero no hay factura.</li>}
            {left.related.map((r, i) => (
              <li key={i}>{r.beneficiary || r.document} ({r.document}) · {money(r.amount)} · {r.tipo}</li>
            ))}
          </ul>
        </div>
      )}
    </form>
  );
}
