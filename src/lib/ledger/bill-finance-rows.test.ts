import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveFinanceBillRows, resolvePurchaseInvoiceItemIds, type FinanceBillRow } from "./bill-finance-rows";

// 2026-12-08 — the one rule that decides which rows are ONE vendor invoice is
// pinned here, because four call sites now depend on it: send-to-finance,
// change-company, group-shares and remove-from-all-companies. A party that
// really does have invoices "76" and "176" (and "76/A", and last year's "76")
// must never have them mixed up, and an undated invoice must touch only its
// own row instead of guessing which year it belongs to.

type PurchaseBill = {
  id: string;
  vendor_party_id: string | null;
  vendor_invoice_no: string | null;
  vendor_invoice_date: string | null;
};

type Filter = { column: string; value: unknown };

/**
 * Just enough of the Supabase query builder for these two functions: select /
 * eq / in / limit / maybeSingle, and the builder itself is awaitable (like the
 * real one). Every filter narrows the in-memory table.
 */
function fakeClient(tables: {
  purchase_bills: Record<string, unknown>[];
  bill_pass_register: Record<string, unknown>[];
  parties?: Record<string, unknown>[];
}) {
  const inFilter = (rowValue: unknown, filterValue: unknown) =>
    Array.isArray(filterValue) ? filterValue.includes(rowValue) : rowValue === filterValue;

  function builder(table: keyof typeof tables) {
    const filters: Filter[] = [];
    const rows = () =>
      (tables[table] ?? []).filter((row) =>
        filters.every((f) => inFilter((row as Record<string, unknown>)[f.column], f.value))
      );

    const b = {
      select: () => b,
      limit: () => b,
      eq: (column: string, value: unknown) => {
        filters.push({ column, value });
        return b;
      },
      in: (column: string, value: unknown[]) => {
        filters.push({ column, value });
        return b;
      },
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (resolve: (v: { data: unknown[]; error: null }) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve({ data: rows(), error: null }).then(resolve, reject),
    };
    return b;
  }

  return { from: (table: keyof typeof tables) => builder(table) } as never;
}

const PARTY = "party-fedex";
const OTHER_PARTY = "party-other";
const DATE = "2026-11-06";

const purchaseBills: PurchaseBill[] = [
  // One invoice, two item rows (the multi-item case).
  { id: "pb-76-1", vendor_party_id: PARTY, vendor_invoice_no: "76", vendor_invoice_date: DATE },
  { id: "pb-76-2", vendor_party_id: PARTY, vendor_invoice_no: "76", vendor_invoice_date: DATE },
  // The near-miss numbers that an ilike/patter match would drag in.
  { id: "pb-176", vendor_party_id: PARTY, vendor_invoice_no: "176", vendor_invoice_date: DATE },
  { id: "pb-76a", vendor_party_id: PARTY, vendor_invoice_no: "76/A", vendor_invoice_date: DATE },
  // Same number, last financial year — a different document.
  { id: "pb-76-old", vendor_party_id: PARTY, vendor_invoice_no: "76", vendor_invoice_date: "2025-11-06" },
  // Same number + date, another party — never this document.
  { id: "pb-76-other", vendor_party_id: OTHER_PARTY, vendor_invoice_no: "76", vendor_invoice_date: DATE },
  // Undated invoice.
  { id: "pb-76-undated", vendor_party_id: PARTY, vendor_invoice_no: "76", vendor_invoice_date: null },
];

function mirror(id: string, source: string, sourceId: string, invoiceNo: string, date: string | null, paid = 0): FinanceBillRow {
  return {
    id,
    company_id: "company-casa-arra",
    source,
    source_id: sourceId,
    party_id: PARTY,
    vendor_invoice_no: invoiceNo,
    invoice_date: date,
    total_paid: paid,
  };
}

const financeRows: Record<string, unknown>[] = [
  mirror("bpr-76-1", "purchase_bill", "pb-76-1", "76", DATE) as unknown as Record<string, unknown>,
  mirror("bpr-76-2", "purchase_bill", "pb-76-2", "76", DATE) as unknown as Record<string, unknown>,
  mirror("bpr-176", "purchase_bill", "pb-176", "176", DATE) as unknown as Record<string, unknown>,
  mirror("bpr-76a", "purchase_bill", "pb-76a", "76/A", DATE) as unknown as Record<string, unknown>,
  mirror("bpr-76-old", "purchase_bill", "pb-76-old", "76", "2025-11-06") as unknown as Record<string, unknown>,
  mirror("bpr-76-undated", "purchase_bill", "pb-76-undated", "76", null) as unknown as Record<string, unknown>,
  mirror("bpr-duty", "duty_tax_bill", "duty-1", "276444982", "2026-11-06") as unknown as Record<string, unknown>,
];

const client = fakeClient({ purchase_bills: purchaseBills as unknown as Record<string, unknown>[], bill_pass_register: financeRows });

test("only the exact invoice number, on the same date and party, is a sibling", async () => {
  const ids = await resolvePurchaseInvoiceItemIds(client, {
    id: "pb-76-1",
    vendor_party_id: PARTY,
    vendor_invoice_no: "76",
    vendor_invoice_date: DATE,
  });
  assert.deepEqual(ids, ["pb-76-1", "pb-76-2"], "\"76\" must not pull in 176, 76/A, last year's 76 or another party's 76");
});

test("the seed number is trimmed before matching", async () => {
  const ids = await resolvePurchaseInvoiceItemIds(client, {
    id: "pb-76-2",
    vendor_party_id: PARTY,
    vendor_invoice_no: "  76 ",
    vendor_invoice_date: DATE,
  });
  assert.deepEqual(ids, ["pb-76-2", "pb-76-1"], "a padded stored/seed number still resolves the same document");
});

test("an undated invoice resolves to its own row only", async () => {
  const ids = await resolvePurchaseInvoiceItemIds(client, {
    id: "pb-76-undated",
    vendor_party_id: PARTY,
    vendor_invoice_no: "76",
    vendor_invoice_date: null,
  });
  assert.deepEqual(ids, ["pb-76-undated"], "no date means no year — never guess sibling rows");
});

test("a missing party or number resolves to its own row only", async () => {
  assert.deepEqual(
    await resolvePurchaseInvoiceItemIds(client, { id: "pb-76-1", vendor_party_id: null, vendor_invoice_no: "76", vendor_invoice_date: DATE }),
    ["pb-76-1"]
  );
  assert.deepEqual(
    await resolvePurchaseInvoiceItemIds(client, { id: "pb-76-1", vendor_party_id: PARTY, vendor_invoice_no: "   ", vendor_invoice_date: DATE }),
    ["pb-76-1"]
  );
});

test("remove-from-all-companies resolves only the 76 mirrors of a purchase invoice", async () => {
  const rows = await resolveFinanceBillRows(client, mirror("bpr-76-1", "purchase_bill", "pb-76-1", "76", DATE));
  assert.deepEqual(
    rows.map((r) => r.id).sort(),
    ["bpr-76-1", "bpr-76-2"],
    "the whole document is removed, and 176 / 76/A / last year's 76 are left alone"
  );
});

test("an undated purchase invoice unlinks only its own mirror", async () => {
  const rows = await resolveFinanceBillRows(client, mirror("bpr-76-undated", "purchase_bill", "pb-76-undated", "76", null));
  assert.deepEqual(rows.map((r) => r.id), ["bpr-76-undated"]);
});

test("a courier/duty mirror resolves its own row and nothing from purchase invoices", async () => {
  const rows = await resolveFinanceBillRows(client, mirror("bpr-duty", "duty_tax_bill", "duty-1", "276444982", "2026-11-06"));
  assert.deepEqual(rows.map((r) => r.id), ["bpr-duty"]);
});

test("an invoice split across companies resolves every item row", async () => {
  const split = fakeClient({
    purchase_bills: [
      { id: "pb-x1", vendor_party_id: PARTY, vendor_invoice_no: "76", vendor_invoice_date: DATE },
      { id: "pb-x2", vendor_party_id: PARTY, vendor_invoice_no: "76", vendor_invoice_date: DATE },
    ],
    bill_pass_register: [
      { ...mirror("m-x1", "purchase_bill", "pb-x1", "76", DATE) } as unknown as Record<string, unknown>,
      { ...mirror("m-x2", "purchase_bill", "pb-x2", "76", DATE), company_id: "company-rugara" } as unknown as Record<string, unknown>,
    ],
  });
  const rows = await resolveFinanceBillRows(split, mirror("m-x1", "purchase_bill", "pb-x1", "76", DATE));
  assert.deepEqual(rows.map((r) => r.id).sort(), ["m-x1", "m-x2"], "both halves of the invoice are unlinked together");
});

test("the same supplier filed under another company's party row is still one invoice", async () => {
  const split = fakeClient({
    purchase_bills: [
      { id: "pb-n1", vendor_party_id: "party-nyko", vendor_invoice_no: "88", vendor_invoice_date: DATE },
      { id: "pb-r1", vendor_party_id: "party-rugara", vendor_invoice_no: "88", vendor_invoice_date: DATE },
      { id: "pb-x", vendor_party_id: "party-other", vendor_invoice_no: "88", vendor_invoice_date: DATE },
    ],
    bill_pass_register: [],
    parties: [
      { id: "party-nyko", name: "Sharda International Rugs" },
      { id: "party-rugara", name: "  sharda international   rugs " },
      { id: "party-other", name: "Another Vendor" },
    ],
  });
  const ids = await resolvePurchaseInvoiceItemIds(split, {
    id: "pb-n1",
    vendor_party_id: "party-nyko",
    vendor_invoice_no: "88",
    vendor_invoice_date: DATE,
  });
  assert.deepEqual(ids.sort(), ["pb-n1", "pb-r1"], "the other company's copy of the same invoice is a sibling");
});

test("a manual entry resolves to itself", async () => {
  const rows = await resolveFinanceBillRows(client, {
    id: "bpr-manual",
    company_id: "company-casa-arra",
    source: null,
    source_id: null,
    party_id: PARTY,
    vendor_invoice_no: "76",
    invoice_date: DATE,
  });
  assert.deepEqual(rows.map((r) => r.id), ["bpr-manual"]);
});
