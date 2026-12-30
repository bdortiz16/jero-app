"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveMandateNames } from "../actions";
import { money } from "@/lib/format";

type Row = { identification: string; personType: string; n: number; total: number };

/** Escribir a mano el nombre de los beneficiarios que no se encontraron en Jero ni en Siigo. */
export function MandateNamesForm({ modelId, rows }: { modelId: number; rows: Row[] }) {
  const router = useRouter();
  const [names, setNames] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ ok?: string; error?: string } | null>(null);
  const [pending, start] = useTransition();
  const filled = Object.values(names).filter((v) => v.trim()).length;
  const save = () =>
    start(async () => {
      const r = await saveMandateNames(modelId, Object.entries(names).map(([identification, name]) => ({ identification, name })));
      setMsg(r);
      if (r?.ok) {
        setNames({});
        router.refresh();
      }
    });
  return (
    <div className="mt-4">
      <p className="mb-2 text-sm text-slate-600">
        Escribe el nombre completo (o la razón social) tal como debe quedar en Siigo. Se aplica a todos los retiros de ese documento.
      </p>
      <div className="max-h-96 overflow-y-auto rounded-lg border border-slate-200">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-slate-50 text-left text-xs uppercase text-slate-500">
            <tr><th className="px-3 py-2">Documento</th><th className="px-3 py-2">Retiros</th><th className="px-3 py-2">Valor</th><th className="px-3 py-2">Nombre del beneficiario</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.identification} className="border-t border-slate-100">
                <td className="px-3 py-1.5 font-mono text-xs">{r.identification}{r.personType === "Company" ? " (NIT)" : ""}</td>
                <td className="px-3 py-1.5">{r.n}</td>
                <td className="px-3 py-1.5 whitespace-nowrap">{money(r.total)}</td>
                <td className="px-3 py-1.5">
                  <input
                    className="input py-1"
                    aria-label={`Nombre de ${r.identification}`}
                    value={names[r.identification] ?? ""}
                    onChange={(e) => setNames((s) => ({ ...s, [r.identification]: e.target.value }))}
                    placeholder={r.personType === "Company" ? "Razón social" : "Nombres y apellidos"}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <button type="button" className="btn-primary" disabled={pending || !filled} onClick={save}>
          {pending ? "Guardando…" : `Guardar ${filled || ""} nombre${filled === 1 ? "" : "s"}`}
        </button>
        {msg?.ok && <span className="text-sm text-emerald-700">{msg.ok}</span>}
        {msg?.error && <span className="text-sm text-red-700">{msg.error}</span>}
      </div>
    </div>
  );
}
