"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { and, asc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { requireAdmin, requireEditor } from "@/lib/session";
import { audit } from "@/lib/audit";
import { parseFile } from "@/lib/batch/parse";
import { buildInvoices, parseNumber, type RawRow, type RowError } from "@/lib/batch/build";
import { DEFAULT_COMMISSION_CONFIG, expandCommissionRows, type CommissionModelConfig } from "@/lib/batch/commission";
import { effectiveDefaults, getCatalogs, getSiigo, refreshCatalogs, testSiigoCredentials } from "@/lib/siigo";
import { getSiigoDefaults, saveSiigoCredentials, setSetting, type SiigoDefaults } from "@/lib/settings";
import { todayBogota } from "@/lib/format";

export type ActionState = { ok?: string; error?: string } | null;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ---------- Facturación masiva ----------

export async function uploadBatch(_: ActionState, fd: FormData): Promise<ActionState> {
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Seleccione un archivo .csv o .xlsx" };
  if (file.size > 8 * 1024 * 1024) return { error: "El archivo supera 8 MB" };
  let rows: RawRow[];
  try {
    rows = await parseFile(file.name, await file.arrayBuffer());
  } catch (e) {
    return { error: errMsg(e) };
  }
  return uploadBatchRows({
    fileName: file.name,
    name: String(fd.get("name") ?? ""),
    modelId: Number(fd.get("modelId")) || null,
    pct: String(fd.get("pct") ?? ""),
    rows,
  });
}

/** Crea el lote a partir de las filas ya leídas (el navegador lee el archivo y envía solo los datos). */
export async function uploadBatchRows(input: {
  fileName: string;
  name: string;
  modelId: number | null;
  pct: string;
  rows: RawRow[];
}): Promise<ActionState> {
  const user = await requireEditor();
  const file = { name: input.fileName };
  if (!Array.isArray(input.rows) || input.rows.length === 0) return { error: "El archivo no tiene filas de datos" };
  if (input.rows.length > 5000) return { error: "Máximo 5000 filas por archivo" };

  let batchId: number;
  try {
    let rows = input.rows;
    const db = await getDb();
    const [defaults, catalogs, products, customers] = await Promise.all([
      getSiigoDefaults(),
      getCatalogs(),
      db.select({ code: schema.products.code, taxIds: schema.products.taxIds }).from(schema.products),
      db
        .select({
          id: schema.customers.identification,
          name: schema.customers.name,
          personType: schema.customers.personType,
          idType: schema.customers.idType,
          siigoId: schema.customers.siigoId,
        })
        .from(schema.customers),
    ]);

    // Modelo de negocio: convierte el archivo propio (ej. dispersiones) en ítems estándar.
    const modelId = input.modelId || null;
    let params: Record<string, unknown> | null = null;
    const modelErrors: RowError[] = [];
    if (modelId) {
      const model = await db.query.businessModels.findFirst({ where: eq(schema.businessModels.id, modelId) });
      if (!model || !model.active) return { error: "El modelo de negocio no existe o está inactivo" };
      const cfg = { ...DEFAULT_COMMISSION_CONFIG, ...(model.config as Partial<CommissionModelConfig>) };
      const iva = catalogs?.taxes.find((t) => t.id === cfg.ivaTaxId);
      if (!iva) return { error: `El modelo "${model.name}" no tiene un IVA válido. Revísalo en Modelos de negocio.` };
      const pctRaw = String(input.pct ?? "").trim();
      const pct = pctRaw ? parseNumber(pctRaw.replace("%", "")) : cfg.defaultPct;
      if (pct === null || pct < 0 || pct > 100) return { error: "% de comisión inválido" };
      const companies = new Set(customers.filter((c) => c.personType === "Company" && c.idType === "31").map((c) => c.id));
      const exp = expandCommissionRows(rows, cfg, { pct, ivaPct: iva.percentage, today: todayBogota(), isColombianCompany: (n) => companies.has(n) });
      rows = exp.rows;
      modelErrors.push(...exp.errors);
      params = { modelo: model.name, comision_pct: pct, iva_incluido: cfg.ivaIncluded };
    }

    if (!modelId && !rows.some((r) => "referencia" in r || "producto_codigo" in r)) {
      const looksLikeMovements = rows.slice(0, 10).some(
        (r) =>
          Object.keys(r).some((k) => /identificacion|facturas_por_emitir|valor_a_facturar/.test(k)) ||
          Object.values(r).some((v) => typeof v === "string" && /identificaci[oó]n|facturas por emitir/i.test(v)),
      );
      return {
        error: looksLikeMovements
          ? "Este archivo es de movimientos (Facturas por emitir): súbelo en el menú Movimientos."
          : "El archivo no tiene las columnas del formato estándar (referencia, cliente_nit, producto_codigo…). Descarga la plantilla o elige un modelo.",
      };
    }

    const { invoices, errors: buildErrors } = buildInvoices(rows, {
      defaults: effectiveDefaults(defaults, catalogs),
      taxes: catalogs?.taxes ?? [],
      paymentTypes: catalogs?.paymentTypes ?? [],
      productTaxes: new Map(products.map((p) => [p.code, p.taxIds])),
      // Solo los clientes que existen en Siigo (los cargados desde movimientos aún pueden no estar)
      customers: new Map(customers.filter((c) => c.siigoId).map((c) => [c.id, c.name])),
      today: todayBogota(),
    });
    const errors = [...modelErrors, ...buildErrors].sort((a, b) => a.row - b.row);
    // Evita facturar dos veces: una referencia ya emitida o en curso en otro lote se rechaza.
    const refs = invoices.map((i) => i.reference);
    const dupes = refs.length
      ? await db
          .select({ reference: schema.invoices.reference, batchId: schema.invoices.batchId })
          .from(schema.invoices)
          .where(and(inArray(schema.invoices.reference, refs), inArray(schema.invoices.status, ["pending", "processing", "sent"])))
      : [];
    if (dupes.length) {
      const seen = new Map(dupes.map((d) => [d.reference, d.batchId]));
      for (let i = invoices.length - 1; i >= 0; i--) {
        const inv = invoices[i];
        if (seen.has(inv.reference)) {
          errors.push({ row: inv.rows[0], reference: inv.reference, message: `La referencia ya existe en el lote #${seen.get(inv.reference)}` });
          invoices.splice(i, 1);
        }
      }
      errors.sort((a, b) => a.row - b.row);
    }
    if (invoices.length === 0) {
      const first = errors.slice(0, 5).map((e) => (e.row ? `Fila ${e.row}: ${e.message}` : e.message));
      return { error: `No hay facturas válidas en el archivo. ${first.join(" · ")}` };
    }

    const name = String(input.name || "").trim() || `${file.name} (${todayBogota()})`;
    const totalAmount = invoices.reduce((s, i) => s + i.total, 0).toFixed(2);
    batchId = await db.transaction(async (tx) => {
      const [batch] = await tx
        .insert(schema.invoiceBatches)
        .values({ name, fileName: file.name, totalCount: invoices.length, totalAmount, rowErrors: errors, modelId, params, createdBy: user.id })
        .returning({ id: schema.invoiceBatches.id });
      for (let i = 0; i < invoices.length; i += 200) {
        await tx.insert(schema.invoices).values(
          invoices.slice(i, i + 200).map((inv) => ({
            batchId: batch.id,
            reference: inv.reference,
            date: inv.payload.date,
            customerIdentification: inv.payload.customer.identification,
            customerName: inv.customerName,
            payload: inv.payload,
            subtotal: inv.subtotal.toFixed(2),
            taxTotal: inv.taxTotal.toFixed(2),
            retentionTotal: inv.retentionTotal.toFixed(2),
            total: inv.total.toFixed(2),
            createdBy: user.id,
          })),
        );
      }
      return batch.id;
    });
    await audit(user, "batch.upload", { batchId, file: file.name, invoices: invoices.length, rejectedRows: errors.length });
  } catch (e) {
    return { error: errMsg(e) };
  }
  redirect(`/app/masiva/${batchId}`);
}

export async function startBatch(batchId: number) {
  const user = await requireEditor();
  const db = await getDb();
  await db
    .update(schema.invoiceBatches)
    .set({ status: "processing" })
    .where(and(eq(schema.invoiceBatches.id, batchId), eq(schema.invoiceBatches.status, "draft")));
  await audit(user, "batch.start", { batchId });
  revalidatePath(`/app/masiva/${batchId}`);
}

export async function retryBatchErrors(batchId: number) {
  const user = await requireEditor();
  const db = await getDb();
  const updated = await db
    .update(schema.invoices)
    .set({ status: "pending", error: null })
    .where(and(eq(schema.invoices.batchId, batchId), eq(schema.invoices.status, "error")))
    .returning({ id: schema.invoices.id });
  await db
    .update(schema.invoiceBatches)
    .set({ status: "processing", finishedAt: null })
    .where(eq(schema.invoiceBatches.id, batchId));
  await audit(user, "batch.retry", { batchId, invoices: updated.length });
  revalidatePath(`/app/masiva/${batchId}`);
}

export async function cancelBatch(batchId: number) {
  const user = await requireEditor();
  const db = await getDb();
  const [b] = await db
    .update(schema.invoiceBatches)
    .set({ status: "cancelled", finishedAt: new Date() })
    .where(and(eq(schema.invoiceBatches.id, batchId), inArray(schema.invoiceBatches.status, ["draft", "processing"])))
    .returning();
  if (b) {
    // Solo se descartan las que no se han enviado.
    await db
      .delete(schema.invoices)
      .where(and(eq(schema.invoices.batchId, batchId), eq(schema.invoices.status, "pending")));
    await audit(user, "batch.cancel", { batchId });
  }
  revalidatePath("/app/masiva");
  revalidatePath(`/app/masiva/${batchId}`);
}

// ---------- Sincronización con Siigo ----------

export async function syncCustomers(): Promise<ActionState> {
  const user = await requireEditor();
  try {
    const siigo = await getSiigo();
    const db = await getDb();
    let page = 1;
    let count = 0;
    for (;;) {
      const r = await siigo.customers(page, 100);
      for (const c of r.results) {
        const values = {
          siigoId: c.id,
          identification: c.identification,
          branchOffice: c.branch_office ?? 0,
          name: (c.commercial_name || c.name.join(" ")).trim(),
          email: c.contacts?.find((x) => x.email)?.email ?? null,
          phone: c.phones?.[0]?.number ?? null,
          city: c.address?.city?.city_name ?? null,
          personType: c.person_type ?? null,
          idType: c.id_type?.code ?? null,
          active: c.active,
          syncedAt: new Date(),
        };
        await db
          .insert(schema.customers)
          .values(values)
          .onConflictDoUpdate({ target: [schema.customers.identification, schema.customers.branchOffice], set: values });
        count++;
      }
      if (r.results.length === 0 || page * r.pagination.page_size >= r.pagination.total_results) break;
      page++;
    }
    await audit(user, "siigo.sync_customers", { count });
    revalidatePath("/app/clientes");
    return { ok: `${count} clientes sincronizados` };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

export async function syncProducts(): Promise<ActionState> {
  const user = await requireEditor();
  try {
    const { syncProductsFromSiigo } = await import("@/lib/sync");
    const count = await syncProductsFromSiigo();
    await audit(user, "siigo.sync_products", { count });
    revalidatePath("/app/productos");
    revalidatePath("/app/modelos");
    return { ok: `${count} productos sincronizados` };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

/** Trae de Siigo productos y catálogos (medios de pago, impuestos, vendedores, comprobantes) de una vez. */
export async function syncAllFromSiigo(): Promise<ActionState> {
  const user = await requireEditor();
  try {
    const catalogs = await refreshCatalogs();
    const { syncProductsFromSiigo } = await import("@/lib/sync");
    const products = await syncProductsFromSiigo();
    await audit(user, "siigo.sync_all", { products, payments: catalogs.paymentTypes.length, taxes: catalogs.taxes.length });
    revalidatePath("/app/modelos");
    revalidatePath("/app/admin/siigo");
    revalidatePath("/app/productos");
    return {
      ok: `Actualizado: ${products} productos, ${catalogs.paymentTypes.length} medios de pago, ${catalogs.taxes.length} impuestos, ${catalogs.sellers.length} vendedores`,
    };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

// ---------- Administración ----------

export async function saveSiigoConnection(_: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const username = String(fd.get("username") ?? "").trim();
  const accessKey = String(fd.get("accessKey") ?? "").trim();
  const partnerId = String(fd.get("partnerId") ?? "").trim();
  if (!username || !accessKey || !partnerId) return { error: "Complete usuario, access key y Partner-Id" };
  if (!/^[A-Za-z0-9]{3,100}$/.test(partnerId)) return { error: "El Partner-Id debe ser alfanumérico (3 a 100 caracteres)" };
  // Primero se prueban: si fallan, se conservan las credenciales anteriores (la emisión sigue funcionando).
  try {
    await testSiigoCredentials({ username, accessKey, partnerId });
  } catch (e) {
    const msg = errMsg(e);
    return {
      error: /unauthorized|401|invalid/i.test(msg)
        ? `Siigo rechazó el usuario o la access key (${msg}). No se guardó nada: siguen las credenciales anteriores. Revisa que el usuario sea el correo con el que generaste la credencial en Siigo (Configuración → Alianzas → Mi credencial API) y copia la access key completa, sin espacios.`
        : `No se pudo conectar con Siigo: ${msg}. No se guardó nada: siguen las credenciales anteriores.`,
    };
  }
  try {
    await saveSiigoCredentials({ username, accessKey, partnerId });
  } catch (e) {
    return { error: `No se pudieron guardar las credenciales: ${errMsg(e)}` };
  }
  try {
    await refreshCatalogs();
    await audit(user, "siigo.credentials_saved", { username, partnerId });
    revalidatePath("/app/admin/siigo");
    return { ok: "Conexión exitosa. Catálogos actualizados." };
  } catch (e) {
    return { error: `Credenciales guardadas, pero no se pudieron actualizar los catálogos: ${errMsg(e)}` };
  }
}

export async function reloadCatalogs(): Promise<ActionState> {
  await requireAdmin();
  try {
    await refreshCatalogs();
    revalidatePath("/app/admin/siigo");
    return { ok: "Catálogos actualizados" };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

export async function saveDefaults(_: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const num = (k: string) => (fd.get(k) ? Number(fd.get(k)) : null);
  const defaults: SiigoDefaults = {
    documentId: num("documentId"),
    sellerId: num("sellerId"),
    paymentId: num("paymentId"),
    costCenterId: num("costCenterId"),
    dueDays: Math.max(0, Number(fd.get("dueDays") ?? 30) || 0),
    sendStamp: fd.get("sendStamp") === "on",
    sendMail: fd.get("sendMail") === "on",
    issuerCompanies: String(fd.get("issuerCompanies") ?? "").trim() || "*",
    newCustomerAddress: String(fd.get("newCustomerAddress") ?? "").trim() || "Sin dirección",
    newCustomerStateCode: String(fd.get("newCustomerStateCode") ?? "").trim() || "11",
    newCustomerCityCode: String(fd.get("newCustomerCityCode") ?? "").trim() || "11001",
    newCustomerEmail: String(fd.get("newCustomerEmail") ?? "").trim(),
    companyNotes: String(fd.get("companyNotes") ?? "").trim(),
  };
  await setSetting("siigo:defaults", defaults);
  await audit(user, "siigo.defaults_saved", defaults);
  revalidatePath("/app/admin/siigo");
  return { ok: "Valores predeterminados guardados" };
}

export async function updateUser(userId: string, patch: { role?: string; status?: string }) {
  const admin = await requireAdmin();
  if (userId === admin.id && (patch.status && patch.status !== "active" || patch.role && patch.role !== "ADMIN")) {
    throw new Error("No puedes quitarte el acceso de administrador a ti mismo");
  }
  const set: Partial<typeof schema.users.$inferInsert> = {};
  if (patch.role && ["ADMIN", "CONTADOR", "USUARIO"].includes(patch.role)) set.role = patch.role;
  if (patch.status && ["pending", "active", "disabled"].includes(patch.status)) set.status = patch.status;
  if (!Object.keys(set).length) return;
  const db = await getDb();
  await db.update(schema.users).set(set).where(eq(schema.users.id, userId));
  await audit(admin, "user.update", { userId, ...set });
  revalidatePath("/app/admin/usuarios");
}

// ---------- Modelos de negocio ----------

export async function saveCommissionModel(_: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const id = Number(fd.get("id")) || null;
  const name = String(fd.get("name") ?? "").trim();
  const text = (k: string) => String(fd.get(k) ?? "").trim();
  const num = (k: string) => (text(k) ? parseNumber(text(k)) : null);
  const config: CommissionModelConfig = {
    thirdPartyCode: text("thirdPartyCode"),
    thirdPartyDescription: text("thirdPartyDescription") || DEFAULT_COMMISSION_CONFIG.thirdPartyDescription,
    commissionCode: text("commissionCode"),
    commissionDescription: text("commissionDescription") || DEFAULT_COMMISSION_CONFIG.commissionDescription,
    ivaTaxId: num("ivaTaxId") ?? 0,
    ivaIncluded: fd.get("ivaIncluded") === "on",
    retentionTaxId: num("retentionTaxId"),
    defaultPct: num("defaultPct") ?? DEFAULT_COMMISSION_CONFIG.defaultPct,
    paymentId: num("paymentId"),
    roundToPeso: fd.get("roundToPeso") === "on",
  };
  // Modelo de mandato: factura a nombre del mandante, con el beneficiario como tercero de la línea.
  const mandanteId = text("mandanteId").replace(/[^\dA-Za-z]/g, "");
  const mandanteName = text("mandanteName");
  if (mandanteId || mandanteName) {
    if (!mandanteId || !mandanteName) return { error: "Escribe la identificación y el nombre del mandante (los dos)" };
    config.mandante = {
      identification: mandanteId,
      name: mandanteName.slice(0, 160),
      shortName: (text("mandanteShort") || mandanteName.split(/\s+/)[0]).toUpperCase().slice(0, 30),
    };
    config.observationsTemplate = text("observationsTemplate").slice(0, 2000);
  } else {
    config.mandante = null;
  }
  if (!name) return { error: "Escribe un nombre para el modelo" };
  if (!config.thirdPartyCode || !config.commissionCode) return { error: "Indica los códigos de producto de terceros y de comisión" };
  if (!config.ivaTaxId) return { error: "Selecciona el IVA de la comisión" };
  if (config.defaultPct < 0 || config.defaultPct > 100) return { error: "% de comisión inválido" };
  const db = await getDb();
  const type = config.mandante ? "mandato" : "commission";
  if (id) {
    // Un modelo de mandato nunca queda como el activo (se usa solo con sus propias importaciones).
    await db.update(schema.businessModels).set({ name, config, type, ...(config.mandante ? { active: false } : {}) }).where(eq(schema.businessModels.id, id));
  } else if (config.mandante) {
    await db.insert(schema.businessModels).values({ name, type, config, active: false });
  } else {
    // Si ya hay un modelo activo, el nuevo queda inactivo (solo uno puede estar activo).
    const activeExists = await db.query.businessModels.findFirst({ where: eq(schema.businessModels.active, true) });
    await db.insert(schema.businessModels).values({ name, type: "commission", config, active: !activeExists });
  }
  await audit(user, id ? "model.update" : "model.create", { id, name, config });
  revalidatePath("/app/modelos");
  revalidatePath("/app/masiva");
  if (!id) redirect("/app/modelos");
  return { ok: "Modelo guardado" };
}

/** Solo puede haber un modelo activo (el que se usa al emitir): activar uno desactiva los demás. */
export async function toggleModel(id: number, active: boolean): Promise<ActionState> {
  const user = await requireAdmin();
  const db = await getDb();
  const target = await db.query.businessModels.findFirst({ where: eq(schema.businessModels.id, id) });
  if (active && target?.type === "mandato") {
    return { error: "Los modelos de mandato no se activan: se usan con los movimientos que importas en Facturación por mandato." };
  }
  await db.transaction(async (tx) => {
    if (active) await tx.update(schema.businessModels).set({ active: false }).where(ne(schema.businessModels.id, id));
    await tx.update(schema.businessModels).set({ active }).where(eq(schema.businessModels.id, id));
  });
  await audit(user, "model.toggle", { id, active });
  revalidatePath("/app/modelos");
  revalidatePath("/app/movimientos");
  return { ok: active ? "Modelo activado: se usará al emitir" : "Modelo desactivado" };
}

/** Elimina un modelo que no se haya usado en ningún lote. */
export async function deleteModel(id: number): Promise<ActionState> {
  const user = await requireAdmin();
  const db = await getDb();
  const used = await db.query.invoiceBatches.findFirst({ where: eq(schema.invoiceBatches.modelId, id) });
  if (used) return { error: "No se puede eliminar: ya se usó en lotes de facturación. Desactívalo." };
  const usedByMovement = await db.query.movements.findFirst({ where: eq(schema.movements.modelId, id) });
  if (usedByMovement) return { error: "No se puede eliminar: tiene movimientos de mandato importados." };
  await db.delete(schema.businessModels).where(eq(schema.businessModels.id, id));
  await audit(user, "model.delete", { id });
  revalidatePath("/app/modelos");
  return { ok: "Modelo eliminado" };
}

// ---------- Movimientos ----------

export async function importMovements(_: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireEditor();
  const file = fd.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Seleccione el archivo .xlsx o .csv" };
  if (file.size > 15 * 1024 * 1024) return { error: "El archivo supera 15 MB" };
  try {
    const { parseMovementRows } = await import("@/lib/movements");
    const rows = await parseFile(file.name, await file.arrayBuffer(), { headerKey: "identificacion" });
    const { movements, errors } = parseMovementRows(rows);
    if (movements.length === 0) {
      return { error: `No se encontraron movimientos. ${errors.slice(0, 3).map((e) => `Fila ${e.row}: ${e.message}`).join(" · ")}` };
    }
    const db = await getDb();
    const [imp] = await db
      .insert(schema.movementImports)
      .values({ fileName: file.name, rowCount: movements.length, createdBy: user.id })
      .returning();
    let inserted = 0;
    for (let i = 0; i < movements.length; i += 500) {
      const res = await db
        .insert(schema.movements)
        .values(movements.slice(i, i + 500).map((m) => ({ ...m, importId: imp.id, amount: m.amount.toFixed(2) })))
        .onConflictDoNothing()
        .returning({ id: schema.movements.id });
      inserted += res.length;
    }
    await db.update(schema.movementImports).set({ newCount: inserted }).where(eq(schema.movementImports.id, imp.id));
    // Los clientes del archivo quedan registrados en Jero; en Siigo se crean al emitir si no existen.
    const seen = new Set<string>();
    const customerRows = movements.filter((m) => !seen.has(m.identification) && seen.add(m.identification));
    for (let i = 0; i < customerRows.length; i += 500) {
      await db
        .insert(schema.customers)
        .values(
          customerRows.slice(i, i + 500).map((m) => ({
            identification: m.identification,
            branchOffice: 0,
            name: m.customerName,
            personType: m.personType,
            idType: m.personType === "Company" ? "31" : "13",
          })),
        )
        .onConflictDoNothing();
    }
    await audit(user, "movements.import", { file: file.name, rows: movements.length, inserted, errors: errors.length });
    revalidatePath("/app/movimientos");
    const skipped = movements.length - inserted;
    return {
      ok: `${inserted} movimientos cargados${skipped ? ` (${skipped} ya existían)` : ""}${errors.length ? ` · ${errors.length} filas con error` : ""}. ${seen.size} clientes.`,
    };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

export type MovementDTO = Omit<import("@/lib/movements").ParsedMovement, "dateFrom" | "dateTo"> & {
  dateFrom: string | null;
  dateTo: string | null;
};

/** Guarda un bloque de movimientos ya leídos en el navegador. El primer bloque crea el registro de la carga. */
export async function importMovementsChunk(input: {
  importId: number | null;
  fileName: string;
  total: number;
  movements: MovementDTO[];
}): Promise<{ importId?: number; inserted?: number; error?: string }> {
  const user = await requireEditor();
  if (!Array.isArray(input.movements) || input.movements.length > 1000) return { error: "Bloque inválido" };
  try {
    const db = await getDb();
    let importId = input.importId;
    if (!importId) {
      const [imp] = await db
        .insert(schema.movementImports)
        .values({ fileName: input.fileName.slice(0, 200), rowCount: input.total, createdBy: user.id })
        .returning({ id: schema.movementImports.id });
      importId = imp.id;
      await audit(user, "movements.import", { file: input.fileName, rows: input.total });
    }
    const values = input.movements.map((m) => ({
      ...m,
      importId: importId!,
      amount: Number(m.amount).toFixed(2),
      dateFrom: m.dateFrom ? new Date(m.dateFrom) : null,
      dateTo: m.dateTo ? new Date(m.dateTo) : null,
    }));
    const inserted = values.length
      ? (await db.insert(schema.movements).values(values).onConflictDoNothing().returning({ id: schema.movements.id })).length
      : 0;
    if (inserted) {
      await db
        .update(schema.movementImports)
        .set({ newCount: sql`${schema.movementImports.newCount} + ${inserted}` })
        .where(eq(schema.movementImports.id, importId));
    }
    // Los clientes del archivo quedan registrados en Jero; en Siigo se crean al emitir si no existen.
    const seen = new Set<string>();
    const customers = input.movements.filter((m) => !seen.has(m.identification) && seen.add(m.identification));
    if (customers.length) {
      await db
        .insert(schema.customers)
        .values(customers.map((m) => ({
          identification: m.identification,
          branchOffice: 0,
          name: m.customerName,
          personType: m.personType,
          idType: m.personType === "Company" ? "31" : "13",
        })))
        .onConflictDoNothing();
    }
    revalidatePath("/app/movimientos");
    return { importId, inserted };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

export async function emitMovementAction(movementId: number, opts: { quiet?: boolean } = {}): Promise<ActionState & { number?: string }> {
  const user = await requireEditor();
  try {
    const { emitMovement } = await import("@/lib/movements-emit");
    const number = await emitMovement(movementId, user.id);
    await audit(user, "movement.emit", { movementId, invoice: number });
    // En la emisión masiva la página se refresca una sola vez al final.
    if (!opts.quiet) {
      revalidatePath("/app/movimientos");
      revalidatePath(`/app/movimientos/${movementId}`);
    }
    return { ok: `Factura ${number} emitida`, number };
  } catch (e) {
    if (!opts.quiet) revalidatePath("/app/movimientos");
    return { error: errMsg(e) };
  }
}

/** Movimientos pendientes (según filtros) que se pueden emitir con esta conexión, para la emisión masiva. */
export async function listPendingMovements(filters: {
  q?: string;
  empresa?: string;
  min?: string;
  max?: string;
  orden?: string;
  incluirErrores?: boolean;
}) {
  await requireEditor();
  const { companyAllowed } = await import("@/lib/settings");
  const { movementOrder, movementWhere } = await import("@/lib/movement-filters");
  const db = await getDb();
  const defaults = await getSiigoDefaults();
  const where = [
    inArray(schema.movements.status, filters.incluirErrores ? ["pendiente", "error"] : ["pendiente"]),
    ...movementWhere({ q: filters.q, empresa: filters.empresa, min: filters.min, max: filters.max }),
  ];
  const rows = await db
    .select({ id: schema.movements.id, name: schema.movements.customerName, company: schema.movements.company, amount: schema.movements.amount, rowNumber: schema.movements.rowNumber })
    .from(schema.movements)
    .where(and(...where))
    .orderBy(...movementOrder(filters.orden))
    .limit(5000);
  return rows.filter((r) => companyAllowed(r.company, defaults.issuerCompanies)).map((r) => ({ ...r, amount: Number(r.amount) }));
}

// ---------- Emisión masiva en segundo plano ----------

async function requestOrigin() {
  const { headers } = await import("next/headers");
  const h = await headers();
  return `${h.get("x-forwarded-proto") ?? "https"}://${h.get("host")}`;
}

/** Crea el trabajo con los movimientos pendientes del filtro y lanza la primera tanda en el servidor. */
export async function startEmissionJob(filters: {
  q?: string;
  empresa?: string;
  min?: string;
  max?: string;
  orden?: string;
  incluirErrores?: boolean;
}): Promise<{ jobId?: number; total?: number; error?: string }> {
  const user = await requireEditor();
  const { latestJob, isStalled, kickJob } = await import("@/lib/emission-jobs");
  const running = await latestJob();
  if (running?.status === "running" && !isStalled(running)) {
    return { error: "Ya hay una emisión masiva en curso. Espera a que termine o deténla." };
  }
  const items = await listPendingMovements(filters);
  if (!items.length) return { error: "No hay movimientos pendientes para emitir con estos filtros." };
  const db = await getDb();
  const origin = await requestOrigin();
  const [job] = await db
    .insert(schema.emissionJobs)
    .values({
      filters,
      itemIds: items.map((i) => i.id),
      total: items.length,
      origin,
      createdBy: user.id,
      heartbeatAt: new Date(),
    })
    .returning({ id: schema.emissionJobs.id });
  await audit(user, "emission_job.start", { jobId: job.id, total: items.length, filters });
  const { after } = await import("next/server");
  after(() => kickJob(job.id, origin));
  return { jobId: job.id, total: items.length };
}

export async function cancelEmissionJob(jobId: number): Promise<ActionState> {
  const user = await requireEditor();
  const db = await getDb();
  await db
    .update(schema.emissionJobs)
    .set({ status: "cancelled", finishedAt: new Date(), current: [] })
    .where(and(eq(schema.emissionJobs.id, jobId), eq(schema.emissionJobs.status, "running")));
  await audit(user, "emission_job.cancel", { jobId });
  revalidatePath("/app/movimientos");
  return { ok: "Emisión detenida" };
}

export async function resumeEmissionJob(jobId: number): Promise<ActionState> {
  await requireEditor();
  const { kickJob } = await import("@/lib/emission-jobs");
  const db = await getDb();
  await db.update(schema.emissionJobs).set({ lockedUntil: null, heartbeatAt: new Date() }).where(and(eq(schema.emissionJobs.id, jobId), eq(schema.emissionJobs.status, "running")));
  await kickJob(jobId, await requestOrigin());
  return { ok: "Reanudada" };
}

/** Carga un bloque de retiros (detalle de pagos) del archivo de cruce. Si ya existe, actualiza su estado y factura. */
export async function importWithdrawalsChunk(input: { fileName: string; first: boolean; total: number; rows: import("@/lib/withdrawals").WithdrawalDTO[] }): Promise<{ saved?: number; error?: string }> {
  const user = await requireEditor();
  if (!Array.isArray(input.rows) || input.rows.length > 1000) return { error: "Bloque inválido" };
  try {
    const db = await getDb();
    if (input.first) await audit(user, "withdrawals.import", { file: input.fileName, rows: input.total });
    if (!input.rows.length) return { saved: 0 };
    const values = input.rows.map((r) => ({
      ...r,
      paidAt: new Date(r.paidAt),
      amount: Number(r.amount).toFixed(2),
      netAmount: Number(r.netAmount).toFixed(2),
      invoicedAmount: r.invoicedAmount === null || r.invoicedAmount === undefined ? null : Number(r.invoicedAmount).toFixed(2),
      pendingAmount: r.pendingAmount === null || r.pendingAmount === undefined ? null : Number(r.pendingAmount).toFixed(2),
      accountLast4: r.accountLast4 && /^\d{4}$/.test(r.accountLast4) ? r.accountLast4 : null,
    }));
    const t = schema.withdrawals;
    const saved = await db
      .insert(t)
      .values(values)
      .onConflictDoUpdate({
        target: [t.company, t.paidAt, t.idKey, t.netAmount],
        set: {
          beneficiary: sql`excluded.beneficiary`,
          bank: sql`excluded.bank`,
          accountLast4: sql`excluded.account_last4`,
          status: sql`excluded.status`,
          invoiceRef: sql`excluded.invoice_ref`,
          invoicedAmount: sql`excluded.invoiced_amount`,
          pendingAmount: sql`excluded.pending_amount`,
          updatedAt: sql`now()`,
        },
      })
      .returning({ id: t.id });
    revalidatePath("/app/pagos");
    return { saved: saved.length };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

/**
 * Gestiona una solicitud de nota crédito: estado, nota interna, respuesta para el cliente y la nota
 * crédito emitida (número y PDF). Al adjuntar el PDF la solicitud queda como emitida y el cliente la
 * ve al volver a consultar sus pagos.
 */
export async function updateCreditNoteRequest(_: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireEditor();
  const id = Number(fd.get("id"));
  let status = String(fd.get("status") ?? "");
  if (!Number.isInteger(id) || !["pendiente", "en_revision", "aprobada", "rechazada"].includes(status)) return { error: "Datos inválidos" };
  const text = (k: string, max: number) => String(fd.get(k) ?? "").trim().slice(0, max) || null;
  const set: Partial<typeof schema.creditNoteRequests.$inferInsert> = {
    adminNote: text("adminNote", 2000),
    clientMessage: text("clientMessage", 2000),
    creditNoteNumber: text("creditNoteNumber", 40),
    updatedAt: new Date(),
    updatedBy: user.id,
  };
  const file = fd.get("file");
  if (file instanceof File && file.size > 0) {
    if (file.size > 8 * 1024 * 1024) return { error: "El PDF pesa más de 8 MB" };
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.subarray(0, 5).toString() !== "%PDF-") return { error: "El archivo debe ser un PDF" };
    set.creditNoteFile = bytes;
    set.creditNoteFileName = file.name.slice(0, 120) || "nota-credito.pdf";
    set.creditNoteAt = new Date();
    status = "aprobada";
  }
  if (status === "aprobada" && !set.creditNoteNumber) return { error: "Escribe el número de la nota crédito (ej. NC-1-25)" };
  set.status = status;
  const db = await getDb();
  await db.update(schema.creditNoteRequests).set(set).where(eq(schema.creditNoteRequests.id, id));
  await audit(user, "credit_note.update", { id, status, file: Boolean(set.creditNoteFile) });
  revalidatePath("/app/notas-credito");
  return { ok: status === "aprobada" ? "Guardado: el cliente ya ve la nota crédito al consultar" : "Guardado" };
}

/**
 * Carga un bloque de retiros de mandato: cada fila queda como un movimiento independiente, ligado al
 * modelo de mandato (que pone al mandante como cliente y al beneficiario como tercero de la línea).
 */
export async function importMandateChunk(input: {
  modelId: number;
  importId: number | null;
  fileName: string;
  total: number;
  rows: import("@/lib/mandate-import").MandateRowDTO[];
}): Promise<{ importId?: number; inserted?: number; error?: string }> {
  const user = await requireEditor();
  if (!Array.isArray(input.rows) || input.rows.length > 1000) return { error: "Bloque inválido" };
  try {
    const db = await getDb();
    const model = await db.query.businessModels.findFirst({ where: eq(schema.businessModels.id, Number(input.modelId)) });
    const mandante = (model?.config as Partial<CommissionModelConfig> | undefined)?.mandante;
    if (!model || !mandante?.identification) return { error: "Elige un modelo de mandato válido" };
    let importId = input.importId;
    if (!importId) {
      const [imp] = await db
        .insert(schema.movementImports)
        .values({ fileName: input.fileName.slice(0, 200), rowCount: input.total, createdBy: user.id })
        .returning({ id: schema.movementImports.id });
      importId = imp.id;
      await audit(user, "mandate.import", { file: input.fileName, rows: input.total, modelId: model.id });
    }
    const values = input.rows.map((r) => ({
      importId: importId!,
      rowNumber: r.fila,
      company: mandante.shortName || "MANDATO",
      customerName: r.beneficiary.slice(0, 250),
      identificationRaw: r.identificationRaw,
      identification: r.identification,
      checkDigit: r.checkDigit,
      personType: r.personType,
      withdrawals: 1,
      dateFrom: new Date(r.paidAt),
      dateTo: new Date(r.paidAt),
      amount: Number(r.amount).toFixed(2),
      modelId: model.id,
      notes: [r.account && `Cuenta ${r.account}`, r.fila && `Fila ${r.fila}`].filter(Boolean).join(" · ") || null,
    }));
    // El mismo retiro puede venir del archivo original (NIT a veces con DV pegado, a veces sin él) o del
    // organizado (NIT y DV aparte): se reconoce por la identificación sin DV, la fecha y el valor, no por
    // cómo venía escrito el documento (así se colaban 7 retiros dos veces).
    const M = schema.movements;
    const key = (identification: string, at: Date, amount: string | number) => `${identification}|${at.getTime()}|${Number(amount).toFixed(2)}`;
    const existing = values.length
      ? await db
          .select({ id: M.id, identification: M.identification, at: M.dateFrom, amount: M.amount, name: M.customerName, status: M.status })
          .from(M)
          .where(and(eq(M.company, values[0].company), inArray(M.identification, [...new Set(values.map((v) => v.identification))])))
      : [];
    const byKey = new Map(existing.map((e) => [key(e.identification, e.at!, e.amount), e]));
    const fresh = values.filter((v) => !byKey.has(key(v.identification, v.dateFrom, v.amount)));
    const inserted = fresh.length
      ? (await db.insert(M).values(fresh).onConflictDoNothing().returning({ id: M.id })).length
      : 0;
    // Si el retiro ya estaba cargado sin nombre y ahora el archivo lo trae, se completa (para poder crear
    // al tercero en Siigo); lo demás de un retiro ya cargado no se toca.
    for (const v of values) {
      const e = byKey.get(key(v.identification, v.dateFrom, v.amount));
      if (e && !e.name && v.customerName && e.status !== "facturado") {
        await db.update(M).set({ customerName: v.customerName }).where(eq(M.id, e.id));
      }
    }
    if (inserted) {
      await db
        .update(schema.movementImports)
        .set({ newCount: sql`${schema.movementImports.newCount} + ${inserted}` })
        .where(eq(schema.movementImports.id, importId));
    }
    revalidatePath("/app/mandato");
    revalidatePath("/app/movimientos");
    return { importId, inserted };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

/**
 * Busca un cliente para usarlo como mandante: en los clientes de Jero (por nombre o documento) y, si se
 * escribió un número, también directo en Siigo por identificación (el mandante debe existir allí).
 */
export async function searchMandante(q: string): Promise<{ results: { identification: string; name: string; inSiigo: boolean }[]; error?: string }> {
  await requireAdmin();
  const query = String(q ?? "").trim().slice(0, 80);
  if (query.length < 2) return { results: [] };
  const { nameMatches, idMatches } = await import("@/lib/search");
  const db = await getDb();
  const C = schema.customers;
  const cond = or(nameMatches(C.name, query), idMatches(C.identification, query));
  const local = cond
    ? await db.select({ identification: C.identification, name: C.name, siigoId: C.siigoId }).from(C).where(cond).limit(10)
    : [];
  const results = local.map((c) => ({ identification: c.identification, name: c.name, inSiigo: Boolean(c.siigoId) }));
  const digits = query.replace(/[^\dA-Za-z]/g, "");
  if (/^\d{5,}$/.test(digits) && !results.some((r) => r.identification === digits)) {
    try {
      const sc = await (await getSiigo()).findCustomer(digits);
      if (sc) results.unshift({ identification: sc.identification, name: (sc.commercial_name || sc.name.join(" ")).trim(), inSiigo: true });
    } catch (e) {
      return { results, error: `No se pudo consultar Siigo: ${errMsg(e)}` };
    }
  }
  return { results };
}

/**
 * Completa el nombre de los retiros de mandato que llegaron sin él, con lo que Jero ya conoce de ese
 * documento (clientes, otros movimientos, pagos a clientes) y, si no, con el tercero en Siigo.
 */
export async function fillMandateNames(modelId: number): Promise<ActionState> {
  const user = await requireEditor();
  try {
    const db = await getDb();
    const M = schema.movements;
    const { findKnownName } = await import("@/lib/movements-emit");
    const rows = await db
      .select({ id: M.id, identification: M.identification })
      .from(M)
      .where(and(eq(M.modelId, modelId), eq(M.customerName, ""), inArray(M.status, ["pendiente", "error"])));
    if (!rows.length) return { ok: "No hay retiros sin nombre." };
    const siigo = await getSiigo();
    let jero = 0, inSiigo = 0;
    const missing: string[] = [];
    for (const r of rows) {
      let name = await findKnownName(r.identification);
      if (name) jero++;
      else {
        const sc = await siigo.findCustomer(r.identification).catch(() => null);
        name = sc ? (sc.commercial_name || sc.name.join(" ")).replace(/\s+/g, " ").trim() || null : null;
        if (name) inSiigo++;
      }
      if (name) {
        // Si el error era la falta de nombre, el retiro vuelve a quedar listo para emitir.
        await db
          .update(M)
          .set({ customerName: name, status: sql`case when ${M.error} like 'Tercero %Falta el nombre%' then 'pendiente' else ${M.status} end`, error: sql`case when ${M.error} like 'Tercero %Falta el nombre%' then null else ${M.error} end` })
          .where(eq(M.id, r.id));
      } else missing.push(r.identification);
    }
    await audit(user, "movements.fill_names", { modelId, total: rows.length, jero, siigo: inSiigo });
    revalidatePath("/app/mandato");
    revalidatePath("/app/movimientos");
    const found = jero + inSiigo;
    return {
      ok:
        `Se completaron ${found} de ${rows.length} nombres (${jero} con datos de Jero, ${inSiigo} de Siigo).` +
        (missing.length ? ` Siguen sin nombre ${missing.length}: ${[...new Set(missing)].slice(0, 15).join(", ")}${missing.length > 15 ? "…" : ""}.` : ""),
    };
  } catch (e) {
    return { error: errMsg(e) };
  }
}

/** Guarda a mano el nombre de los beneficiarios sin nombre (por documento) en los retiros de un mandato. */
export async function saveMandateNames(modelId: number, names: { identification: string; name: string }[]): Promise<ActionState> {
  const user = await requireEditor();
  try {
    const db = await getDb();
    const M = schema.movements;
    let rows = 0;
    for (const { identification, name } of names.slice(0, 500)) {
      const clean = String(name ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
      const id = String(identification ?? "").replace(/\D/g, "");
      if (!clean || !id) continue;
      const r = await db
        .update(M)
        .set({
          customerName: clean,
          status: sql`case when ${M.error} like 'Tercero %Falta el nombre%' then 'pendiente' else ${M.status} end`,
          error: sql`case when ${M.error} like 'Tercero %Falta el nombre%' then null else ${M.error} end`,
        })
        .where(and(eq(M.modelId, modelId), eq(M.identification, id), eq(M.customerName, ""), inArray(M.status, ["pendiente", "error"])))
        .returning({ id: M.id });
      rows += r.length;
    }
    await audit(user, "movements.save_names", { modelId, documents: names.filter((n) => n.name?.trim()).length, rows });
    revalidatePath("/app/mandato");
    revalidatePath("/app/movimientos");
    return { ok: `Nombres guardados: ${rows} retiros quedaron con nombre y listos para emitir.` };
  } catch (e) {
    return { error: errMsg(e) };
  }
}
