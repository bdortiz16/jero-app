"use client";
import { useEffect, useRef, useState } from "react";
import { searchMandante, syncCustomers } from "../actions";

type Hit = { identification: string; name: string; inSiigo: boolean };

/** Elegir el mandante buscándolo en Siigo (y en los clientes de Jero) por nombre o NIT. */
export function MandantePicker({ initial }: { initial: { identification: string; name: string; shortName: string } | null }) {
  const [id, setId] = useState(initial?.identification ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [short, setShort] = useState(initial?.shortName ?? "");
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<Hit[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const [syncing, setSyncing] = useState(false);
  const [tick, setTick] = useState(0);
  // Con nombre solo se busca entre los clientes ya traídos de Siigo: si no aparece, se traen y se busca de nuevo.
  const syncAndSearch = async () => {
    setSyncing(true);
    const r = await syncCustomers().catch((e: Error) => ({ error: e.message }));
    setSyncing(false);
    if (r && "error" in r && r.error) setError(r.error);
    setTick((t) => t + 1);
  };

  useEffect(() => {
    if (q.trim().length < 2) {
      setHits([]);
      setError(null);
      return;
    }
    const n = ++seq.current;
    const t = setTimeout(async () => {
      setBusy(true);
      const r = await searchMandante(q).catch(() => ({ results: [], error: "No se pudo buscar" }));
      if (n !== seq.current) return;
      setBusy(false);
      setHits(r.results);
      setError(r.error ?? null);
    }, 350);
    return () => clearTimeout(t);
  }, [q, tick]);

  const pick = (h: Hit) => {
    setId(h.identification);
    setName(h.name);
    setShort(h.name.split(/\s+/)[0].toUpperCase().slice(0, 30));
    setQ("");
    setHits([]);
  };

  return (
    <>
      <div className="relative sm:col-span-2">
        <label className="label" htmlFor="buscarMandante">Buscar el mandante en Siigo</label>
        <input id="buscarMandante" value={q} onChange={(e) => setQ(e.target.value)} className="input" placeholder="Escribe el nombre o el NIT…" autoComplete="off" />
        {(busy || hits.length > 0 || error || q.trim().length >= 2) && (
          <div className="absolute z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-slate-200 bg-white shadow-lg">
            {busy && <p className="px-3 py-2 text-sm text-slate-500">Buscando…</p>}
            {!busy && hits.map((h) => (
              <button type="button" key={h.identification} onClick={() => pick(h)} className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-slate-50">
                <span>
                  <span className="block font-medium">{h.name}</span>
                  <span className="block text-xs text-slate-500">{h.identification}</span>
                </span>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs ${h.inSiigo ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-800"}`}>
                  {h.inSiigo ? "En Siigo" : "Solo en Jero"}
                </span>
              </button>
            ))}
            {!busy && !hits.length && !error && <p className="px-3 py-2 text-sm text-slate-500">Sin resultados. Con el NIT completo se busca directo en Siigo.</p>}
            {!busy && (
              <button type="button" onClick={syncAndSearch} disabled={syncing} className="w-full border-t border-slate-100 px-3 py-2 text-left text-xs font-medium text-brand-700 hover:bg-slate-50">
                {syncing ? "Trayendo clientes de Siigo…" : "¿No aparece? Traer los clientes de Siigo y buscar de nuevo"}
              </button>
            )}
            {error && <p className="px-3 py-2 text-sm text-red-700">{error}</p>}
          </div>
        )}
      </div>
      <div>
        <label className="label" htmlFor="mandanteId">Identificación del mandante</label>
        <input id="mandanteId" name="mandanteId" value={id} onChange={(e) => setId(e.target.value)} className="input" placeholder="Se llena al elegirlo" />
      </div>
      <div>
        <label className="label" htmlFor="mandanteShort">Nombre corto (para filtrar)</label>
        <input id="mandanteShort" name="mandanteShort" value={short} onChange={(e) => setShort(e.target.value)} className="input" placeholder="Ej. MANDANTE" />
      </div>
      <div className="sm:col-span-2">
        <label className="label" htmlFor="mandanteName">Razón social del mandante</label>
        <input id="mandanteName" name="mandanteName" value={name} onChange={(e) => setName(e.target.value)} className="input" placeholder="Se llena al elegirlo" />
      </div>
    </>
  );
}
