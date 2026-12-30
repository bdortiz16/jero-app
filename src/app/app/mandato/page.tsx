import Link from "next/link";
import { asc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { requireUser } from "@/lib/session";
import type { CommissionModelConfig } from "@/lib/batch/commission";
import { money } from "@/lib/format";
import { Alert, PageHeader } from "@/components/ui";
import { ImportMandateForm } from "./import-form";
import { ActionButton } from "@/components/forms";
import { fillMandateNames } from "../actions";
import { MandateNamesForm } from "./names-form";

export const metadata = { title: "Facturación por mandato" };

/**
 * Facturación por mandato: se carga el archivo de retiros y cada uno sale en su propia factura a nombre
 * del mandante (un mandante del exterior), con el beneficiario como tercero de la línea de ingresos para terceros.
 */
export default async function MandatoPage() {
  const user = await requireUser();
  const db = await getDb();
  const models = (await db.select().from(schema.businessModels).where(eq(schema.businessModels.type, "mandato")).orderBy(asc(schema.businessModels.id)))
    .map((m) => ({ ...m, cfg: m.config as Partial<CommissionModelConfig> }))
    .filter((m) => m.cfg.mandante?.identification);
  const M = schema.movements;
  const stats = await db
    .select({ modelId: M.modelId, status: M.status, n: sql<number>`count(*)::int`, total: sql<number>`coalesce(sum(${M.amount}), 0)::float8` })
    .from(M)
    .where(sql`${M.modelId} is not null`)
    .groupBy(M.modelId, M.status);
  const noName = new Map(
    (
      await db
        .select({ modelId: M.modelId, n: sql<number>`count(*)::int` })
        .from(M)
        .where(sql`${M.modelId} is not null and ${M.customerName} = '' and ${M.status} in ('pendiente', 'error')`)
        .groupBy(M.modelId)
    ).map((x) => [x.modelId, x.n]),
  );
  const noNameRows = await db
    .select({ modelId: M.modelId, identification: M.identification, personType: M.personType, n: sql<number>`count(*)::int`, total: sql<number>`coalesce(sum(${M.amount}), 0)::float8` })
    .from(M)
    .where(sql`${M.modelId} is not null and ${M.customerName} = '' and ${M.status} in ('pendiente', 'error')`)
    .groupBy(M.modelId, M.identification, M.personType)
    .orderBy(sql`count(*) desc`, M.identification);
  const canEdit = user.role !== "USUARIO";
  const st = (id: number, s: string) => stats.find((x) => x.modelId === id && x.status === s);

  return (
    <>
      <PageHeader
        title="Facturación por mandato"
        description="Cada retiro del archivo sale en su propia factura a nombre del mandante, con el documento de quien recibió la plata como tercero de la línea."
        actions={canEdit && <Link href="/app/modelos?nuevo=mandato" className="btn-secondary">+ Modelo de mandato</Link>}
      />
      {models.length === 0 ? (
        <Alert kind="warning">
          Primero crea un modelo de mandato (mandante, % de comisión y productos). <Link href="/app/modelos?nuevo=mandato" className="underline">Crear modelo de mandato</Link>
        </Alert>
      ) : (
        <>
          <div className={`mb-6 grid gap-4 ${models.length > 1 ? "lg:grid-cols-2" : ""}`}>
            {models.map((m) => {
              const pend = st(m.id, "pendiente"), err = st(m.id, "error"), ok = st(m.id, "facturado");
              const company = m.cfg.mandante!.shortName;
              return (
                <div key={m.id} className="card">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2 className="font-semibold">{m.name}</h2>
                      <p className="text-sm text-slate-500">
                        Factura a {m.cfg.mandante!.name} ({m.cfg.mandante!.identification}) · comisión {m.cfg.defaultPct}% {m.cfg.ivaIncluded ? "IVA incluido" : "+ IVA"}
                      </p>
                    </div>
                    <Link href={`/app/modelos?editar=${m.id}`} className="text-sm text-brand-700 hover:underline">Ver modelo</Link>
                  </div>
                  <div className="mt-4 grid grid-cols-3 gap-3 text-sm">
                    <div><div className="text-slate-500">Por facturar</div><div className="text-xl font-semibold">{pend?.n ?? 0}</div><div className="text-xs text-slate-400">{money(pend?.total ?? 0)}</div></div>
                    <div><div className="text-slate-500">Facturados</div><div className="text-xl font-semibold">{ok?.n ?? 0}</div><div className="text-xs text-slate-400">{money(ok?.total ?? 0)}</div></div>
                    <div><div className="text-slate-500">Con error</div><div className="text-xl font-semibold">{err?.n ?? 0}</div><div className="text-xs text-slate-400">{money(err?.total ?? 0)}</div></div>
                  </div>
                  {(noName.get(m.id) ?? 0) > 0 && (
                    <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
                      {noName.get(m.id)} retiros sin nombre del beneficiario: sin nombre no se puede crear el tercero en Siigo.
                    </p>
                  )}
                  <div className="mt-4 flex flex-wrap items-start gap-3">
                    <Link href={`/app/movimientos?empresa=${encodeURIComponent(company)}`} className="btn-primary">Ver y emitir en Movimientos ({company})</Link>
                    {canEdit && (noName.get(m.id) ?? 0) > 0 && (
                      <ActionButton action={fillMandateNames.bind(null, m.id)}>Buscar nombres faltantes</ActionButton>
                    )}
                  </div>
                  {canEdit && (noName.get(m.id) ?? 0) > 0 && (
                    <details className="mt-4">
                      <summary className="cursor-pointer text-sm font-medium text-brand-700">Escribir los nombres que faltan ({noNameRows.filter((r) => r.modelId === m.id).length} documentos)</summary>
                      <MandateNamesForm modelId={m.id} rows={noNameRows.filter((r) => r.modelId === m.id).map(({ identification, personType, n, total }) => ({ identification, personType: personType ?? "Person", n, total }))} />
                    </details>
                  )}
                </div>
              );
            })}
          </div>
          {canEdit && (
            <div className="card">
              <h2 className="mb-3 font-semibold">Cargar archivo de retiros</h2>
              <ImportMandateForm models={models.map((m) => ({ id: m.id, name: m.name, shortName: m.cfg.mandante!.shortName }))} />
              <p className="mt-3 text-xs text-slate-500">
                Hoja con Cuenta, Fecha, Beneficiario, Tipo doc., Documento, Valor pagado COP, Fila y Tipo. Cada fila es un movimiento independiente
                (no se juntan personas). Los vinculados y los retiros sin documento no se cargan. Volver a subir el archivo no duplica.
              </p>
              <p className="mt-2 text-xs text-slate-500">
                En Siigo: el comprobante de factura debe tener activo <b>«Manejar terceros por ítem»</b> y el mandante debe existir como cliente. Los
                terceros que no existan se crean al emitir (si el archivo trae su nombre).
              </p>
            </div>
          )}
        </>
      )}
    </>
  );
}
