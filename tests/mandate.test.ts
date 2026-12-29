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
});
