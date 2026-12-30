import "server-only";
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { getDb, schema } from "@/db";
import type { Movement } from "@/db/schema";
import { effectiveDefaults, getCatalogs, getSiigo, type SiigoApi } from "./siigo";
import { companyAllowed, getSiigoDefaults, noteForCompany, type SiigoDefaults } from "./settings";
import { buildInvoices, toSiigoRequest } from "./batch/build";
import { DEFAULT_COMMISSION_CONFIG, expandCommissionRows, type CommissionModelConfig } from "./batch/commission";
import { siigoName } from "./movements";
import { todayBogota } from "./format";

export const THIRD_PARTY_TEXT = "Operación recibida para terceros";

const day = (d: Date | null) => (d ? d.toLocaleDateString("en-CA", { timeZone: "America/Bogota" }) : "?");

/** Modelo de negocio activo con el que se facturan los movimientos (el primero activo). */
export async function activeModel() {
  const db = await getDb();
  const model = await db.query.businessModels.findFirst({
    where: eq(schema.businessModels.active, true),
    orderBy: asc(schema.businessModels.id),
  });
  if (!model) return null;
  return { ...model, cfg: { ...DEFAULT_COMMISSION_CONFIG, ...(model.config as Partial<CommissionModelConfig>) } };
}

/** Un modelo por id (para movimientos de mandato, que se facturan con su propio modelo). */
export async function modelById(id: number) {
  const db = await getDb();
  const model = await db.query.businessModels.findFirst({ where: eq(schema.businessModels.id, id) });
  if (!model) return null;
  return { ...model, cfg: { ...DEFAULT_COMMISSION_CONFIG, ...(model.config as Partial<CommissionModelConfig>) } };
}

export const MANDATE_OBSERVATIONS =
  "Factura en desarrollo del contrato de mandato con {mandante}. Ítem 1: ingresos recibidos para terceros por cuenta del mandante; no constituyen ingreso propio (art. 29 ET). Ítem 2: comisión por intermediación en recaudo y dispersión de pagos, gravada con IVA. · Pago a {beneficiario} ({documento}) del {fecha} · {cuenta}";

/** Las observaciones de una factura de mandato, con los marcadores reemplazados. */
export function mandateObservations(template: string | undefined, v: Record<string, string>) {
  return (template?.trim() || MANDATE_OBSERVATIONS)
    .replace(/\{(\w+)\}/g, (_, k: string) => v[k] ?? "")
    .replace(/\s+·\s*$/, "")
    .slice(0, 4000);
}

/** Busca el cliente en Siigo y, si no existe, lo crea con los datos del movimiento. */
async function ensureCustomer(siigo: SiigoApi, m: Movement, defaults: SiigoDefaults) {
  const db = await getDb();
  let customer = await siigo.findCustomer(m.identification);
  if (!customer) {
    const names = siigoName(m.customerName, m.personType as "Person" | "Company");
    customer = await siigo.createCustomer({
      type: "Customer",
      person_type: m.personType as "Person" | "Company",
      id_type: m.personType === "Company" ? "31" : "13",
      identification: m.identification,
      ...(m.checkDigit ? { check_digit: m.checkDigit } : {}),
      name: names,
      branch_office: 0,
      active: true,
      vat_responsible: false,
      fiscal_responsibilities: [{ code: "R-99-PN" }],
      address: {
        address: defaults.newCustomerAddress,
        city: { country_code: "Co", state_code: defaults.newCustomerStateCode, city_code: defaults.newCustomerCityCode },
      },
      ...(defaults.newCustomerEmail
        ? {
            // Siigo limita el nombre completo del contacto a 101 caracteres.
            contacts: [{ first_name: names[0].slice(0, 49).trim(), last_name: (names[1] ?? names[0]).slice(0, 49).trim(), email: defaults.newCustomerEmail }],
          }
        : {}),
    });
  }
  const values = {
    siigoId: customer.id,
    identification: customer.identification,
    branchOffice: customer.branch_office ?? 0,
    name: (customer.commercial_name || customer.name.join(" ")).trim() || m.customerName,
    personType: customer.person_type ?? m.personType,
    idType: customer.id_type?.code ?? (m.personType === "Company" ? "31" : "13"),
    active: customer.active,
    syncedAt: new Date(),
  };
  await db
    .insert(schema.customers)
    .values(values)
    .onConflictDoUpdate({ target: [schema.customers.identification, schema.customers.branchOffice], set: values });
  return values;
}

/**
 * Emite en Siigo la factura de un movimiento con el modelo activo (terceros + comisión).
 * Devuelve el número de factura de Siigo. El movimiento queda "facturado" o con el error de Siigo.
 */
export async function emitMovement(movementId: number, userId: string): Promise<string> {
  const db = await getDb();
  // El error del intento anterior (se borra al reclamar): decide si hay que buscar en Siigo antes de crear.
  const previousError = (await db.query.movements.findFirst({ where: eq(schema.movements.id, movementId), columns: { error: true } }))?.error ?? "";
  // Reclamo atómico: evita doble emisión por doble clic o dos usuarios a la vez.
  const [m] = await db
    .update(schema.movements)
    .set({ status: "emitiendo", error: null })
    .where(and(eq(schema.movements.id, movementId), inArray(schema.movements.status, ["pendiente", "error"])))
    .returning();
  if (!m) throw new Error("Este movimiento ya está facturado o se está emitiendo.");

  const fail = async (message: string) => {
    await db.update(schema.movements).set({ status: "error", error: message.slice(0, 2000) }).where(eq(schema.movements.id, m.id));
    return new Error(message);
  };

  try {
    const defaults = await getSiigoDefaults();
    // Un movimiento de mandato se factura con su propio modelo (no con el activo) y siempre a nombre del
    // mandante: la lista de empresas habilitadas de Movimientos no aplica.
    const model = m.modelId ? await modelById(m.modelId) : await activeModel();
    if (!model) throw await fail(m.modelId ? "El modelo de mandato de este movimiento ya no existe." : "No hay un modelo de negocio activo. Créalo en Modelos de negocio.");
    const mandante = model.cfg.mandante?.identification ? model.cfg.mandante : null;
    if (!mandante && !companyAllowed(m.company, defaults.issuerCompanies)) {
      throw await fail(`Los movimientos de "${m.company}" no están habilitados para esta conexión de Siigo (Conexión Siigo → Movimientos).`);
    }
    const catalogs = await getCatalogs();
    const iva = catalogs?.taxes.find((t) => t.id === model.cfg.ivaTaxId);
    if (!iva) throw await fail(`El modelo "${model.name}" no tiene un IVA válido.`);

    const siigo = await getSiigo();
    let customer;
    if (mandante) {
      // MANDATO: el cliente de la factura es el mandante (debe existir en Siigo) y el beneficiario va como
      // tercero de la línea de ingresos para terceros (también debe existir en Siigo: si no está, se crea).
      const mc = await siigo.findCustomer(mandante.identification).catch(() => null);
      if (!mc) throw await fail(`El mandante ${mandante.name} (${mandante.identification}) no existe como cliente en Siigo. Créalo en Siigo Nube y vuelve a emitir.`);
      try {
        const existing = await siigo.findCustomer(m.identification);
        if (!existing && !m.customerName.trim()) {
          // Sin nombre en el archivo: se busca en lo que Jero ya conoce de ese documento.
          const known = await findKnownName(m.identification);
          if (known) {
            m.customerName = known;
            await db.update(schema.movements).set({ customerName: known }).where(eq(schema.movements.id, m.id));
          }
        }
        if (!existing && !m.customerName.trim()) {
          throw new Error(`Falta el nombre del beneficiario ${m.identification}: no existe en Siigo y sin nombre no se puede crear. Complétalo en el archivo y vuelve a cargarlo (se actualiza el nombre), o créalo en Siigo.`);
        }
        await ensureCustomer(siigo, m, defaults);
      } catch (e) {
        throw await fail(`Tercero ${m.identification}: ${(e as Error).message}`);
      }
      customer = {
        name: (mc.commercial_name || mc.name.join(" ")).trim() || mandante.name,
        identification: mc.identification,
        personType: mc.person_type ?? "Company",
        idType: mc.id_type?.code ?? "",
      };
    } else {
      try {
        customer = await ensureCustomer(siigo, m, defaults);
      } catch (e) {
        throw await fail(`No se pudo crear el cliente en Siigo: ${(e as Error).message}`);
      }
    }
    const invoiceCustomerId = mandante ? customer.identification : m.identification;

    const today = todayBogota();
    const exp = expandCommissionRows(
      [{ cliente_nit: invoiceCustomerId, valor_dispersado: Number(m.amount), fecha: today, id_operacion: `MOV-${m.id}` }],
      model.cfg,
      {
        pct: model.cfg.defaultPct,
        ivaPct: iva.percentage,
        today,
        // El mandante del exterior (NIT extranjero) no lleva retención.
        isColombianCompany: () => customer.personType === "Company" && customer.idType === "31" && /^\d{9}$/.test(customer.identification),
      },
    );
    const { invoices, errors } = buildInvoices(exp.rows, {
      defaults: effectiveDefaults(defaults, catalogs),
      taxes: catalogs?.taxes ?? [],
      paymentTypes: catalogs?.paymentTypes ?? [],
      productTaxes: new Map(),
      customers: new Map([[invoiceCustomerId, customer.name]]),
      today,
    });
    const built = invoices[0];
    if (!built) throw await fail([...exp.errors, ...errors].map((e) => e.message).join(" · ") || "No se pudo armar la factura");
    const third = built.payload.items.find((i) => i.code === model.cfg.thirdPartyCode) ?? built.payload.items[0];
    if (mandante) {
      // Ítem de terceros a nombre de quien recibió la plata (Id. Tercero en la factura).
      third.description = model.cfg.thirdPartyDescription;
      third.thirdParty = { identification: m.identification, branchOffice: 0 };
      // La comisión con su nombre tal cual (como en la factura de ejemplo del mandato).
      const fee = built.payload.items.find((i) => i !== third);
      if (fee) fee.description = model.cfg.commissionDescription;
    } else {
      // Descripción del ítem de terceros: "Operación recibida para terceros - NOMBRE DEL CLIENTE".
      third.description = `${THIRD_PARTY_TEXT} - ${m.customerName}`.slice(0, 250);
    }
    // Observaciones: la leyenda de la empresa (ej. contrato de mandato KAUPALOKI–JERO) y el detalle de los retiros.
    if (mandante) {
      const when = m.dateFrom ? m.dateFrom.toLocaleString("es-CO", { timeZone: "America/Bogota", dateStyle: "short", timeStyle: "short" }) : "";
      built.payload.observations = mandateObservations(model.cfg.observationsTemplate, {
        mandante: mandante.name,
        beneficiario: m.customerName || m.identificationRaw,
        documento: m.identificationRaw,
        fecha: when,
        valor: Number(m.amount).toLocaleString("es-CO"),
        cuenta: m.notes ?? "",
        fila: String(m.rowNumber ?? m.id),
      });
    } else {
      const note = noteForCompany(m.company, defaults.companyNotes);
      built.payload.observations =
        (note ? `${note} ` : "") +
        `${m.company} · Retiros del ${day(m.dateFrom)} al ${day(m.dateTo)}` +
        (m.withdrawals ? ` (${m.withdrawals} retiros)` : "") +
        ` · Movimiento ${m.rowNumber ?? m.id}`;
    }

    const [inv] = await db
      .insert(schema.invoices)
      .values({
        reference: built.reference,
        date: built.payload.date,
        customerIdentification: invoiceCustomerId,
        customerName: customer.name,
        payload: built.payload,
        subtotal: built.subtotal.toFixed(2),
        taxTotal: built.taxTotal.toFixed(2),
        retentionTotal: built.retentionTotal.toFixed(2),
        total: built.total.toFixed(2),
        status: "processing",
        attempts: 1,
        sentAt: new Date(),
        createdBy: userId,
      })
      .returning();
    await db.update(schema.movements).set({ invoiceId: inv.id }).where(eq(schema.movements.id, m.id));

    try {
      const request = toSiigoRequest(built.payload);
      const findIt = () => findExistingInvoice(siigo, invoiceCustomerId, built.payload.date, built.payload.observations ?? "", built.total);
      // Un reintento después de una respuesta dudosa de Siigo (duplicado, límite, caída): la factura pudo haber
      // quedado creada; se busca antes de crear otra para no facturar dos veces el mismo retiro.
      let res = DOUBTFUL.test(previousError) ? await findIt().catch(() => null) : null;
      if (!res) {
        try {
          res = await siigo.createInvoice(request, `jero-invoice-${inv.id}`);
        } catch (e) {
          // "duplicated_document ... duplicate requests simultaneously": Siigo choca con dos facturas al mismo
          // tiempo (en mandato todas van al mismo cliente) o la factura ya quedó creada. Primero se busca; si
          // no está, se espera y se intenta una vez más.
          if (!/duplicated_document/i.test((e as Error).message)) throw e;
          await sleep(4000);
          res = await findIt();
          if (!res) {
            await sleep(4000);
            res = (await findIt()) ?? (await siigo.createInvoice(request, `jero-invoice-${inv.id}-r1`));
          }
        }
      }
      await db
        .update(schema.invoices)
        .set({
          status: "sent",
          error: res.stamp?.errors || res.stamp?.observations || null,
          siigoId: res.id,
          siigoNumber: res.name,
          stampStatus: res.stamp?.status ?? null,
          cufe: res.stamp?.cufe ?? null,
          sentAt: new Date(),
        })
        .where(eq(schema.invoices.id, inv.id));
      await db.update(schema.movements).set({ status: "facturado", error: null }).where(eq(schema.movements.id, m.id));
      return res.name;
    } catch (e) {
      const msg = (e as Error).message;
      await db.update(schema.invoices).set({ status: "error", error: msg.slice(0, 2000) }).where(eq(schema.invoices.id, inv.id));
      // Siigo responde "document_settings · stamp.send" (que parece otro problema) cuando el comprobante no
      // tiene «Manejar terceros por ítem» y la factura trae tercero en una línea (visto en Lincoin).
      if (mandante && /document_settings|stamp\.send/i.test(msg)) {
        throw await fail(`El comprobante de factura de Siigo no tiene activo «Manejar terceros por ítem», que la factura de mandato necesita para poner el tercero en la línea. Actívalo en Siigo Nube (Configuración → Comprobantes → factura electrónica) y vuelve a emitir. Detalle: ${msg}`);
      }
      if (/duplicated_document/i.test(msg)) {
        throw await fail(`Siigo respondió que la factura ya existe (duplicated_document) y no se encontró en Siigo. Revisa en Siigo si quedó creada antes de reintentar. Detalle: ${msg}`);
      }
      throw await fail(`Siigo rechazó la factura: ${msg}`);
    }
  } catch (e) {
    // Errores no previstos: el movimiento no debe quedar trabado en "emitiendo".
    const current = await db.query.movements.findFirst({ where: eq(schema.movements.id, m.id) });
    if (current?.status === "emitiendo") await fail((e as Error).message);
    throw e;
  }
}

/** Respuestas de Siigo tras las que una factura pudo quedar creada aunque se marcara error. */
const DOUBTFUL = /duplicated_document|requests_limit|rate limit|No se pudo conectar|no está disponible/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Busca en Siigo una factura ya creada para este movimiento: mismo cliente, misma fecha, mismas
 * observaciones (llevan el número de fila/movimiento, únicas por movimiento) y mismo total.
 */
export async function findExistingInvoice(siigo: SiigoApi, customerId: string, date: string, observations: string, total: number) {
  const obs = observations.replace(/\s+/g, " ").trim();
  if (!obs) return null;
  for (let page = 1; page <= 10; page++) {
    const r = await siigo.searchInvoices(customerId, date, date, page);
    const hit = r.results.find((i) => (i.observations ?? "").replace(/\s+/g, " ").trim() === obs && Math.abs(Number(i.total) - total) < 1);
    if (hit) return hit;
    if (r.results.length < (r.pagination?.page_size ?? 100)) break;
  }
  return null;
}

/**
 * Nombre que Jero ya conoce de una identificación (sin DV): clientes traídos de Siigo o facturados, otros
 * movimientos (dispersión u otros retiros) y el archivo de pagos a clientes. Sirve para los retiros que
 * llegaron sin nombre y cuyo titular no existe en Siigo.
 */
export async function findKnownName(identification: string): Promise<string | null> {
  const id = identification.replace(/\D/g, "");
  if (!id) return null;
  const db = await getDb();
  const clean = (x?: string | null) => {
    const v = (x ?? "").replace(/\s+/g, " ").trim();
    return v && !/^\(.*\)$/.test(v) ? v : null;
  };
  const c = await db.query.customers.findFirst({ where: eq(schema.customers.identification, id), columns: { name: true } });
  if (clean(c?.name)) return clean(c?.name);
  const mv = await db
    .select({ name: schema.movements.customerName })
    .from(schema.movements)
    .where(and(eq(schema.movements.identification, id), ne(schema.movements.customerName, "")))
    .limit(1);
  if (clean(mv[0]?.name)) return clean(mv[0]?.name);
  const w = await db
    .select({ name: schema.withdrawals.beneficiary })
    .from(schema.withdrawals)
    .where(and(eq(schema.withdrawals.idKey, id), ne(schema.withdrawals.beneficiary, "")))
    .limit(1);
  return clean(w[0]?.name);
}
