import { describe, expect, it } from "vitest";
import { previewCommissionInvoice } from "@/lib/batch/commission";
import { toSiigoRequest } from "@/lib/batch/build";
import { parseMandateSheets, thirdPartyId } from "@/lib/mandate-import";

describe("facturación por mandato", () => {
  it("cuadra con la factura de ejemplo: 15.000.000 + comisión 0,6 % con IVA incluido", () => {
    const pv = previewCommissionInvoice(15_000_000, { defaultPct: 0.6, roundToPeso: true, ivaIncluded: true }, 19, null);
    expect(pv.commission).toBe(90_000);
    expect(pv.base).toBe(75_630.25);
    expect(pv.iva).toBe(14_369.75);
    expect(pv.total).toBe(15_090_000);
  });

  it("manda a Siigo el tercero de la línea de ingresos para terceros", () => {
    const req = toSiigoRequest({
      documentId: 1, date: "2026-12-29", customer: { identification: "99887766000155", branchOffice: 0 }, sellerId: 1,
      items: [
        { code: "02", description: "Ingresos de Terceros", quantity: 1, price: 15_000_000, discount: 0, taxIds: [], thirdParty: { identification: "1000000099", branchOffice: 0 } },
        { code: "01", description: "Comisión por Operaciones", quantity: 1, price: 75_630.25, discount: 0, taxIds: [1] },
      ],
      payments: [{ id: 5, value: 15_090_000 }], sendStamp: true, sendMail: false,
    });
    expect(req.customer.identification).toBe("99887766000155");
    expect(req.items[0].customer).toEqual({ identification: "1000000099", branch_office: 0 });
    expect("customer" in req.items[1]).toBe(false);
  });

  it("documento del tercero: NIT con o sin DV y cédula", () => {
    expect(thirdPartyId("9001234568", "nit")).toEqual({ identification: "900123456", checkDigit: "8", personType: "Company" });
    expect(thirdPartyId("900123457", "nit").personType).toBe("Company");
    expect(thirdPartyId("1000000099", "cedula ciudadania")).toEqual({ identification: "1000000099", checkDigit: null, personType: "Person" });
  });

  it("una fila = un movimiento; deja fuera vinculados y retiros sin documento", () => {
    const header = ["Cuenta", "Fecha", "Beneficiario", "Tipo doc.", "Documento", "Valor pagado COP", "Costo COP", "Banco", "Cuenta destino", "Fila en archivo de retiros", "Tipo"];
    const d = new Date(Date.UTC(2026, 10, 3, 9, 29, 39));
    const r = parseMandateSheets([{ sheet: "Retiros", data: [header,
      ["C3", d, "PERSONA UNO", "cedula ciudadania", "1000000001", 1_000_000, 1000, null, null, 1, "Tercero"],
      ["C3", d, "PERSONA UNO", "cedula ciudadania", "1000000001", 2_000_000, 1000, null, null, 2, "Tercero"],
      ["C4", d, "(falta nombre)", "cedula ciudadania", "1000000002", 500_000, 2000, null, null, 3, "Falta el nombre"],
      ["C4", d, "(sin datos)", null, null, 9_000, 0, null, null, 4, "Sin identificar"],
      ["C3", d, "LA MISMA EMPRESA", "nit", "9000000001", 5_000_000, 1000, null, null, 5, "Vinculado: La misma"],
    ] }]);
    expect(r.rows).toHaveLength(3);
    expect(r.rows[2].beneficiary).toBe("");
    expect(r.withoutDocument).toBe(1);
    expect(r.related).toHaveLength(1);
    expect(r.rows[0].paidAt).toBe("2026-11-03T14:29:39.000Z");
  });

  it("acepta el Excel organizado (hoja Para facturar, NIT y DV aparte) y lo reconoce como el mismo retiro", () => {
    const d = new Date(Date.UTC(2026, 10, 3, 9, 29, 39));
    const r = parseMandateSheets([
      { sheet: "Resumen", data: [["Resumen"], ["Concepto", "# retiros"]] },
      { sheet: "Para facturar", data: [["Para facturar"], [], [],
        ["#", "Cuenta", "Fecha retiro", "Beneficiario (tercero)", "Tipo doc.", "Identificación", "DV", "Persona", "Ingresos de terceros (ítem 1)", "Comisión", "Base", "IVA", "Total", "Banco", "Fila archivo", "Estado", "Nº factura"],
        [1, "C3", d, "EMPRESA DE PRUEBA SAS", "nit", "900123456", "8", "Jurídica", 1_000_000, 6000, 5042.02, 957.98, 1_006_000, "", 7, "Lista para facturar", null],
        [2, "C4", d, null, "cedula ciudadania", "1000000002", null, "Natural", 500_000, 3000, 2521.01, 478.99, 503_000, "", 8, "Falta el nombre", null],
        ["", "", "", "Total (2 facturas)", "", "", "", "", 1_500_000],
      ] },
    ]);
    expect(r.sheet).toBe("Para facturar");
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0]).toMatchObject({ identificationRaw: "9001234568", identification: "900123456", checkDigit: "8", personType: "Company", amount: 1_000_000, fila: 7 });
    expect(r.rows[1].beneficiary).toBe("");
  });

  it("completa el nombre de un retiro con el de otro retiro del mismo titular", () => {
    const d = new Date(Date.UTC(2026, 10, 3, 9, 0, 0));
    const r = parseMandateSheets([{ sheet: "Retiros", data: [
      ["Cuenta", "Fecha", "Beneficiario", "Tipo doc.", "Documento", "Valor pagado COP", "Fila en archivo de retiros", "Tipo"],
      ["C3", d, "(falta nombre)", "cedula ciudadania", "1000000003", 100, 1, "Falta el nombre"],
      ["C3", d, "PERSONA DE PRUEBA", "cedula ciudadania", "1000000003", 200, 2, "Tercero"],
    ] }]);
    expect(r.rows.map((x) => x.beneficiary)).toEqual(["PERSONA DE PRUEBA", "PERSONA DE PRUEBA"]);
  });
});
