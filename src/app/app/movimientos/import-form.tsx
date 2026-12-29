"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { parseFile } from "@/lib/batch/parse";
import { parseMovementRows } from "@/lib/movements";
import { ProgressPanel, type ProgressState } from "@/components/progress";
import { parseMandateSheets } from "@/lib/mandate-import";
import { importMandateChunk, importMovementsChunk, type MovementDTO } from "../actions";

const CHUNK = 250;

/** Un archivo de retiros de mandato (original u organizado) se carga aquí mismo con el modelo de mandato. */
async function tryMandate(
  file: File,
  data: ArrayBuffer,
  models: { id: number; name: string; shortName: string }[],
  setState: (s: ProgressState) => void,
): Promise<boolean> {
  if (!file.name.toLowerCase().endsWith(".xlsx")) return false;
  const { default: readXlsxFile } = await import("read-excel-file/universal");
  const parsed = parseMandateSheets((await readXlsxFile(data)) as never);
  if (!parsed.rows.length) return false;
  if (!models.length) {
    setState({ kind: "error", title: "Este es un archivo de facturación por mandato", detail: 'Primero crea el modelo de mandato en Modelos de negocio → "+ Modelo de mandato" y vuelve a subirlo.' });
    return true;
  }
  if (models.length > 1) {
    setState({ kind: "error", title: "Este es un archivo de facturación por mandato", detail: 'Hay varios modelos de mandato: súbelo en "Facturación por mandato" para elegir cuál usar.' });
    return true;
  }
  const model = models[0];
  let importId: number | null = null;
  let inserted = 0;
  for (let i = 0; i < parsed.rows.length; i += CHUNK) {
    setState({ kind: "working", title: `Retiros de mandato (${model.shortName}): ${i.toLocaleString("es-CO")} de ${parsed.rows.length.toLocaleString("es-CO")}`, detail: file.name, percent: (i / parsed.rows.length) * 100 });
    const res = await importMandateChunk({ modelId: model.id, importId, fileName: file.name, total: parsed.rows.length, rows: parsed.rows.slice(i, i + CHUNK) });
    if (res.error) throw new Error(res.error);
    importId = res.importId ?? importId;
    inserted += res.inserted ?? 0;
  }
  const repeated = parsed.rows.length - inserted;
  setState({
    kind: "done",
    percent: 100,
    title: `Listo: ${inserted.toLocaleString("es-CO")} retiros de mandato cargados (una factura por cada uno, a nombre de ${model.shortName})`,
    detail: [
      repeated ? `${repeated.toLocaleString("es-CO")} ya estaban cargados` : "",
      parsed.withoutDocument ? `${parsed.withoutDocument} sin documento no se cargaron` : "",
      parsed.related.length ? `${parsed.related.length} vinculados no se cargaron` : "",
      `Filtra la lista por la empresa ${model.shortName} para emitirlos`,
    ].filter(Boolean).join(" · "),
  });
  return true;
}

export function ImportMovementsForm({ mandateModels = [] }: { mandateModels?: { id: number; name: string; shortName: string }[] }) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<ProgressState | null>(null);
  const busy = state?.kind === "working";

  async function run(e: React.FormEvent) {
    e.preventDefault();
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    try {
      setState({ kind: "working", title: "Leyendo el archivo…", detail: file.name });
      const data = await file.arrayBuffer();
      if (await tryMandate(file, data, mandateModels, setState)) {
        if (fileRef.current) fileRef.current.value = "";
        router.refresh();
        return;
      }
      const rows = await parseFile(file.name, data, { headerKey: "identificacion" });
      const { movements, errors } = parseMovementRows(rows);
      if (!movements.length) {
        setState({ kind: "error", title: "No se encontraron movimientos", detail: errors.slice(0, 3).map((x) => `Fila ${x.row}: ${x.message}`).join(" · ") });
        return;
      }
      const dto: MovementDTO[] = movements.map((m) => ({
        ...m,
        dateFrom: m.dateFrom ? m.dateFrom.toISOString() : null,
        dateTo: m.dateTo ? m.dateTo.toISOString() : null,
      }));
      let importId: number | null = null;
      let inserted = 0;
      for (let i = 0; i < dto.length; i += CHUNK) {
        const done = Math.min(i + CHUNK, dto.length);
        setState({
          kind: "working",
          title: `Subiendo movimientos: ${i.toLocaleString("es-CO")} de ${dto.length.toLocaleString("es-CO")}`,
          detail: `${file.name} · ${movements.length.toLocaleString("es-CO")} movimientos encontrados`,
          percent: (i / dto.length) * 100,
        });
        const res = await importMovementsChunk({ importId, fileName: file.name, total: dto.length, movements: dto.slice(i, done) });
        if (res.error) throw new Error(res.error);
        importId = res.importId ?? importId;
        inserted += res.inserted ?? 0;
      }
      const skipped = dto.length - inserted;
      setState({
        kind: "done",
        percent: 100,
        title: `Listo: ${inserted.toLocaleString("es-CO")} movimientos cargados`,
        detail: [skipped ? `${skipped.toLocaleString("es-CO")} ya existían` : "", errors.length ? `${errors.length} filas con error` : ""].filter(Boolean).join(" · ") || undefined,
      });
      if (fileRef.current) fileRef.current.value = "";
      router.refresh();
    } catch (err) {
      setState({ kind: "error", title: "No se pudo cargar el archivo", detail: (err as Error).message });
    }
  }

  return (
    <form onSubmit={run} className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[280px] flex-1">
          <input ref={fileRef} name="file" type="file" accept=".xlsx,.csv" required disabled={busy} className="input file:mr-3 file:rounded file:border-0 file:bg-brand-50 file:px-3 file:py-1 file:text-brand-700" />
        </div>
        <button type="submit" disabled={busy} className="btn-primary">{busy ? "Cargando…" : "Cargar movimientos"}</button>
      </div>
      {state && <ProgressPanel state={state} />}
    </form>
  );
}
