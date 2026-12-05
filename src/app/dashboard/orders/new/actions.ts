"use server";

import { requireCapability, type AuthedEmployee } from "@/lib/auth/require-capability";
import { createServiceRoleClient, createServiceRoleClientUnchecked } from "@/lib/supabase/server";
import { buyerMatchKey } from "@/lib/orders/buyer-match";
import { parseCountryFromAddress } from "@/lib/geo/parse-country";
import { assessAddress } from "@/lib/address";
import { computeCurrencyConversion, type ConversionResult } from "@/lib/orders/currency";
import { closeUpUrlsForOrder, syncOrderAttachments } from "@/lib/orders/closeup-photos";
import { notifyCompanion } from "@/lib/companion/notify";
import { logEntryError } from "@/lib/error-log/log-entry-error";
import { logOrderCreate } from "@/lib/work-report/client";
import { validateDateFields } from "@/lib/fy-date";
import { tolerateMissingColumns } from "@/lib/db/missing-column";
import { orderSkuAvailability, summarizeAvailability } from "@/lib/inventory/order-stock";
import {
  isStairDimensionUnit,
  normalizeCount,
  stairSizeLabel,
  stairTotalPieces,
} from "@/lib/orders/stair-rug";
import type { Database } from "@/types/database";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
// 2026-11-26 — audit 3.7: a created order can arrive already in a trigger
// status (Hold / Cancelled / In Production) — e.g. a marketplace import — and
// the group was never told. The same notification helper the edit path uses is
// called here, with no "from" status (the order did not exist before).
import { notifyOrderStatusChange } from "@/lib/whatsapp/order-status-notify";
import { triggerForStatus } from "@/lib/whatsapp/order-status";
import { todayIST, addDaysToDateStr } from "@/lib/attendance/ist-date";

type OrderInsert = Database["public"]["Tables"]["orders"]["Insert"];

export type OrderFormState = {
  error: string | null;
  success: { refNo: string } | null;
};

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}

function strOrNull(formData: FormData, key: string): string | null {
  const v = str(formData, key);
  return v ? v : null;
}

type ParsedItem = {
  itemCategoryId: string;
  skuLabel: string | null;
  sizeLabel: string | null;
  qty: number;
  colour: string | null;
  photoType: "Dispatch" | "Website" | null;
  photoUrl: string | null;
  // 2026-09-18 — multi-photo links (order me ek se jyada photo link se
  // dalegi): the FULL list behind photo_url. photoUrl stays photo #1;
  // see db/2026-09-18-orders-multi-photo-and-capability-sync.sql.
  photoUrls: string[];
  tasselFringes: boolean;
  orderCurrency: string;
  orderValueOriginal: number;
  // 2026-11-02 — Stair Rug only (db/2026-11-02-stair-rug-set-quantity.sql).
  // `qty` above is always the TOTAL PIECES for a stair order; these five
  // are the set facts stored beside it, NULL for every other product.
  setsCount: number | null;
  piecesPerSet: number | null;
  dimensionLength: number | null;
  dimensionWidth: number | null;
  dimensionUnit: string | null;
};

/** The columns that only exist once db/2026-11-02-stair-rug-set-quantity.sql has been run. */
const STAIR_ORDER_COLUMNS = [
  "sets_count",
  "pieces_per_set",
  "dimension_length",
  "dimension_width",
  "dimension_unit",
] as const;

/**
 * 2026-08-07: "Add More Item" — a buyer ordering more than one distinct
 * item (e.g. jute rug + cotton rug) in one sitting fills ONE buyer/date/
 * store section but N "Item" blocks. order-form.tsx keeps those N blocks
 * as ordinary React state (so Add/Remove is trivial) and serializes them
 * into a single hidden "items_json" field on submit — simpler and more
 * robust than trying to zip N parallel formData.getAll() arrays back
 * together (which breaks the moment a checkbox is unchecked, since
 * unchecked checkboxes don't appear in FormData at all). Each item becomes
 * its own `orders` row (that's the real grain of the table — see
 * schema.sql SECTION 5) sharing ONE base ref_no; the EXISTING buyer-batch
 * suffix mechanism below ("-position/total") is what turns that into
 * "PO-0001-1/2" / "PO-0001-2/2" — single item still gets zero suffix,
 * exactly as before, since suffixing only kicks in when the batch has 2+
 * rows total.
 */
function parseItems(formData: FormData): { items: ParsedItem[] | null; error: string | null } {
  const raw = str(formData, "items_json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "[]");
  } catch {
    return { items: null, error: "Item data is corrupted — please reload the page and try again." };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { items: null, error: "At least one item is required." };
  }

  const items: ParsedItem[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const raw = parsed[i] as Record<string, unknown>;
    const label = parsed.length > 1 ? `Item ${i + 1}: ` : "";
    const itemCategoryId = String(raw.itemCategoryId ?? "").trim();
    if (!itemCategoryId) return { items: null, error: `${label}Item Category is required.` };
    const qty = Number(raw.qty);
    if (!Number.isFinite(qty) || qty <= 0) return { items: null, error: `${label}Quantity must be greater than 0.` };
    const orderValueOriginal = Number(raw.orderValueOriginal);
    if (!Number.isFinite(orderValueOriginal) || orderValueOriginal < 0) {
      return { items: null, error: `${label}Order value must be a valid number.` };
    }
    const skuLabel = String(raw.skuLabel ?? "").trim();
    const sizeLabel = String(raw.sizeLabel ?? "").trim();
    const colour = String(raw.colour ?? "").trim();
    const photoType = String(raw.photoType ?? "").trim();
    const photoUrl = String(raw.photoUrl ?? "").trim();
    // 2026-09-18 — extra photo links from order-form.tsx's ItemBlock; the
    // FIRST photo comes in as photoUrl (same single field as before), the
    // rest as photoUrls. Trim + de-dupe, and photo #1 is merged in below so
    // the two fields can never disagree about which photo is first.
    const extraPhotoUrls = (Array.isArray(raw.photoUrls) ? raw.photoUrls : [])
      .map((u) => String(u ?? "").trim())
      .filter(Boolean);
    const orderCurrency = String(raw.orderCurrency ?? "").trim();

    // 2026-11-02 — Stair Rug set quantity. Sets/pieces are taken as whole
    // numbers, minimum 1, and Total Pieces is recomputed HERE rather than
    // trusted from the client's read-only box; that product is the order's
    // qty. If a block sends no set data (Cotton/Jute/Tufted, bulk CSV, or an
    // older form) every stair field stays null and `qty` is used exactly as
    // submitted — the pre-existing path, byte for byte.
    const setsRaw = Number(raw.setsCount);
    const pcsRaw = Number(raw.piecesPerSet);
    const hasStairQty = Number.isFinite(setsRaw) && setsRaw >= 1 && Number.isFinite(pcsRaw) && pcsRaw >= 1;
    const setsCount = hasStairQty ? normalizeCount(setsRaw) : null;
    const piecesPerSet = hasStairQty ? normalizeCount(pcsRaw) : null;
    const totalPieces = hasStairQty ? stairTotalPieces(setsCount, piecesPerSet) : null;

    const dimLength = Number(raw.dimensionLength);
    const dimWidth = Number(raw.dimensionWidth);
    const hasDims = Number.isFinite(dimLength) && dimLength > 0 && Number.isFinite(dimWidth) && dimWidth > 0;
    const dimensionLength = hasDims ? dimLength : null;
    const dimensionWidth = hasDims ? dimWidth : null;
    const dimensionUnit = hasDims && isStairDimensionUnit(raw.dimensionUnit) ? raw.dimensionUnit : null;

    const stairSize = stairSizeLabel(dimensionLength, dimensionWidth, dimensionUnit);
    // Auto size label ONLY when the employee left Size blank — a size they
    // typed themselves is never overwritten.
    const finalSizeLabel = sizeLabel || stairSize;

    items.push({
      itemCategoryId,
      skuLabel: skuLabel || null,
      sizeLabel: finalSizeLabel,
      qty: totalPieces ?? qty,
      setsCount,
      piecesPerSet,
      dimensionLength,
      dimensionWidth,
      dimensionUnit,
      colour: colour || null,
      photoType: photoType === "Dispatch" || photoType === "Website" ? photoType : null,
      photoUrl: photoUrl || null,
      photoUrls: [photoUrl, ...extraPhotoUrls].filter(Boolean).filter((u, i, a) => a.indexOf(u) === i),
      tasselFringes: raw.tasselFringes === true,
      orderCurrency: orderCurrency || "USD",
    });
  }
  return { items, error: null };
}

type CreateOrderInput = {
  storeId: string;
  orderDate: string;
  /** 2026-11-26 — the status the new row starts in. Omitted by manual entry and
   * CSV bulk upload (the column default, 'Pending', applies). An importer that
   * knows the order is already on Hold / In Production passes it here so the
   * create is recorded with the real status and the group is notified.
   */
  status?: Database["public"]["Enums"]["order_status"];
  marketplaceOrderNo: string | null;
  buyerNameAddress: string | null;
  contactNo: string | null;
  manualRefNo: string | null;
  poDate: string | null;
  deliveryDate: string | null;
  // 2026-09-21 — rough/planned dispatch date, settable at entry time; see
  // order-form.tsx's field comment and order-whatsapp-button.tsx's
  // buildMessage(), which is where it actually reaches the staff/customer.
  estimatedDispatchDate: string | null;
  emailId: string | null;
  taxId: string | null;
  addressType: "Residential" | "Commercial";
  remark: string | null;
  items: ParsedItem[];
  // 2026-09-18 — multi-photo links: the buyer-level photo list shared by
  // every item row of this batch (photos describe the GOODS, and a batch is
  // one buyer's one delivery). Each row stores the same list; see
  // db/2026-09-18-orders-multi-photo-and-capability-sync.sql.
  photoUrls: string[];
  // 2026-08-11 additions — see db/2026-08-11-order-tax-destination-fields.sql
  vatNumber: string | null;
  eoriNumber: string | null;
  iossNumber: string | null;
  destinationCountry: string | null;
  // 2026-09-08 additions — see
  // db/2026-09-08-order-address-fields-and-vendor-assignments.sql. Country
  // is NOT duplicated here — destinationCountry above is reused as this
  // structured address's Country field.
  buyerAddress1: string | null;
  buyerAddress2: string | null;
  buyerAddress3: string | null;
  buyerCity: string | null;
  buyerState: string | null;
  buyerPostalCode: string | null;
  /** 2026-11-22 — address text exactly as pasted, stored untouched. */
  buyerAddressRaw?: string | null;
  // 2026-08-20 — Gap 2 of the 5-gaps plan (see
  // claude/five-gaps-implementation-plan-2026-08-20.md): which vendor
  // Party this order's goods are LIKELY being purchased from, filled in at
  // order-entry time IF already known. Almost always unknown at entry (the
  // real vendor is usually only confirmed once their bill arrives — see
  // Purchase Bill's own required order_id link on the Orders
  // hub), so this stays optional and is more commonly set/edited later via the
  // Orders hub's inline edit — see order-edit-form.tsx. Column already existed
  // in schema.sql (orders.vendor_party_id) but was previously unused anywhere
  // in the app.
  vendorPartyId: string | null;
};

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

/**
 * Order Entry — implements every business rule documented at the top of
 * db/schema.sql that applies to `orders`:
 *  - PO/RF/RG number reservation happens HERE, only on actual save (never
 *    when the form merely renders) — see reserve_next_number() comment.
 *  - Duplicate-dispatched-order reuse: same buyer + same marketplace order
 *    number, already Dispatched -> reuse that order's base ref_no instead
 *    of burning a fresh number.
 *  - Buyer-batch suffix: every order this buyer places today shares one
 *    base ref_no, distinguished by a "-position/total" suffix, recomputed
 *    from scratch across all of that buyer's rows today (see below).
 *  - Currency conversion computed server-side from the Exchange Rate
 *    Master (never trusted from the client).
 *  - Multi-item ("Add More Item") — see parseItems() above.
 *
 * 2026-08-08: extracted out of createOrder() so Bulk Order Entry via CSV
 * (task #62, bulkCreateOrders() below) can run the EXACT same logic once
 * per CSV row, instead of reimplementing any of this delicate
 * ref_no-batching behaviour independently. createOrder() is now a thin
 * FormData -> CreateOrderInput adapter around this.
 *
 * 2026-08-08 (later round): takes an explicit `companyId` param rather than
 * always using `employee.currentCompanyId` — needed so bulkCreateOrders()
 * can auto-detect each CSV row's company from its Store name (a single
 * upload can legitimately mix rows across all 3 companies, e.g. a combined
 * historical order-sheet export) instead of requiring the file be
 * pre-split per company. createOrder() (manual single-order entry) still
 * always passes employee.currentCompanyId — no behavior change there.
 * Callers MUST verify companyId is one the employee actually has access to
 * (employee.companyIds) before calling this — it is trusted, not re-checked
 * here, since createOrder() already gets it from the employee's own
 * session and bulkCreateOrders() checks it explicitly per row.
 */
// 2026-08-10: exported (was module-private) so the marketplace sync cron
// job (src/app/api/cron/sync-orders/route.ts) can reuse this EXACT logic
// for connector-created orders too — ref_no reservation, duplicate-buyer
// detection, and currency conversion must behave identically whether a
// human typed the order or the API fetched it. Do not duplicate this
// logic anywhere else.
export async function createOrderCore(
  employee: AuthedEmployee,
  supabase: ServiceClient,
  companyId: string,
  input: CreateOrderInput
): Promise<{ error: string | null; refNo: string | null; orderId: string | null }> {
  const { storeId, orderDate, marketplaceOrderNo, buyerNameAddress, contactNo, items } = input;
  // 2026-09-18 — batch-level photo list (see CreateOrderInput.photoUrls); the
  // per-item lists in items[i].photoUrls are merged into it at insert time.
  const batchPhotoUrls = input.photoUrls ?? [];

  if (!storeId || !orderDate) {
    return { error: "Store and order date are required.", refNo: null, orderId: null };
  }
  if (!items.length) {
    return { error: "At least one item is required.", refNo: null, orderId: null };
  }

  // 2026-09-17 — FY-window date validation ("pura system FY par depend
  // hoyega"): manual entry AND the marketplace cron both flow through
  // createOrderCore, so this one check guards every order-date path.
  const dateError = validateDateFields([
    { value: orderDate, label: "Order date" },
    { value: input.poDate, label: "PO date" },
    { value: input.deliveryDate, label: "Delivery date" },
    { value: input.estimatedDispatchDate, label: "Estimated dispatch date" },
  ]);
  if (dateError) return { error: dateError, refNo: null, orderId: null };

  const { data: company, error: companyError } = await supabase
    .from("companies")
    .select("id, ref_prefix")
    .eq("id", companyId)
    .single();
  if (companyError || !company) {
    return { error: "Company record not found — please contact Admin.", refNo: null, orderId: null };
  }

  const thisBuyerKey = buyerMatchKey(contactNo, buyerNameAddress);
  let baseRefNo: string | null = input.manualRefNo;

  // 2026-08-07: "po,rf,rg no auto matic update ho lekin pahle data base me
  // chaek kare ki vo no use to nahi aara" — a manually-typed ref_no is
  // real user intent to use THAT exact number, so check it isn't already
  // in use before accepting it (the DB's UNIQUE(company_id, ref_no) would
  // eventually reject a true collision on insert anyway, but that's a raw
  // constraint error — this gives a clear Hindi message up front instead).
  if (baseRefNo) {
    const { data: clash } = await supabase
      .from("orders")
      .select("id")
      .eq("company_id", companyId)
      .eq("ref_no_base", baseRefNo)
      .limit(1)
      .maybeSingle();
    if (clash) {
      return {
        error: `"${baseRefNo}" is already in use — enter a different number, or leave it blank (it will auto-match if this buyer already has an order today).`,
        refNo: null,
      };
    }
  }

  if (!baseRefNo) {
    // 1. Duplicate-dispatched-order reuse (only meaningful when we have a
    // marketplace order number to match on — that's the whole basis of "is
    // this really the same portal order").
    if (marketplaceOrderNo) {
      const { data: candidates } = await supabase
        .from("orders")
        .select("ref_no_base, contact_no, buyer_name_address")
        .eq("company_id", companyId)
        .eq("status", "Dispatched")
        .eq("marketplace_order_no", marketplaceOrderNo);

      const dispatchedMatch = (candidates ?? []).find(
        (row) => buyerMatchKey(row.contact_no, row.buyer_name_address) === thisBuyerKey
      );
      if (dispatchedMatch?.ref_no_base) {
        baseRefNo = dispatchedMatch.ref_no_base;
      }
    }

    // 2. Same buyer already has an order batch today -> reuse ITS base
    // (that's what makes them a "batch" sharing one ref_no with suffixes).
    if (!baseRefNo) {
      const { data: todaysOrders } = await supabase
        .from("orders")
        .select("ref_no_base, contact_no, buyer_name_address")
        .eq("company_id", companyId)
        .eq("order_date", orderDate);

      const sibling = (todaysOrders ?? []).find(
        (row) => buyerMatchKey(row.contact_no, row.buyer_name_address) === thisBuyerKey
      );
      if (sibling?.ref_no_base) {
        baseRefNo = sibling.ref_no_base;
      }
    }

    // 3. Genuinely new — reserve a fresh number now, at actual save time.
    // The atomic counter (reserve_next_number) never hands out the same
    // number twice on its own, but a PREVIOUS manually-typed ref_no (step
    // above) could have used a number the counter hasn't reached yet —
    // when the counter later catches up to it, that would collide. Guard
    // against that here too: re-check the DB and reserve again (up to 5
    // tries) if the freshly-reserved number is somehow already in use,
    // rather than trusting the counter blindly.
    if (!baseRefNo) {
      for (let attempt = 0; attempt < 5 && !baseRefNo; attempt++) {
        const { data: num, error: reserveError } = await supabase.rpc("reserve_next_number", {
          p_company_id: companyId,
          p_scope: "ORDER_REF",
          p_use_fy: false,
          p_as_of_date: orderDate,
        });
        if (reserveError || num == null) {
          return { error: "Could not reserve a PO/RF/RG number — please try again.", refNo: null, orderId: null };
        }
        const candidate = `${company.ref_prefix}-${String(num).padStart(4, "0")}`;
        const { data: clash } = await supabase
          .from("orders")
          .select("id")
          .eq("company_id", companyId)
          .eq("ref_no_base", candidate)
          .limit(1)
          .maybeSingle();
        if (!clash) baseRefNo = candidate;
      }
      if (!baseRefNo) {
        return { error: "Could not reserve a PO/RF/RG number (repeated conflicts) — please notify Admin.", refNo: null, orderId: null };
      }
    }
  }

  // If this base ref_no already has sibling row(s) today (batch reuse from
  // step 2, or a same-day dispatched-duplicate reuse), those siblings' OWN
  // ref_no values are currently still bare (e.g. "PO-0001") until the
  // recompute below runs — inserting a new row with that exact same bare
  // ref_no would collide with the UNIQUE (company_id, ref_no) constraint.
  // Insert each of THIS submission's items with a provisional-but-valid
  // suffix instead (matches the "-pos/total" shape so ref_no_base still
  // resolves to baseRefNo for the recompute query below); the recompute
  // immediately overwrites every row in the whole batch, including these,
  // with the real final suffixes. siblingCount is tracked in JS rather
  // than re-queried per item since this loop is the only writer for this
  // baseRefNo within a single request — any cross-request race is still
  // caught by the final recompute pass regardless.
  const { count: existingSiblingsToday } = await supabase
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("company_id", companyId)
    .eq("order_date", orderDate)
    .eq("ref_no_base", baseRefNo);
  let siblingCount = existingSiblingsToday ?? 0;

  const {
    poDate,
    deliveryDate,
    estimatedDispatchDate,
    emailId,
    taxId,
    addressType,
    remark,
    vatNumber,
    eoriNumber,
    iossNumber,
    destinationCountry,
    vendorPartyId,
    buyerAddress1,
    buyerAddress2,
    buyerAddress3,
    buyerCity,
    buyerState,
    buyerPostalCode,
    buyerAddressRaw,
  } = input;

  // 2026-08-17 performance fix — computeCurrencyConversion() can fall
  // through to an external HTTP call (api.frankfurter.app, 5s timeout) when
  // no Exchange Rate Master entry covers this order's date. Called once per
  // line item below, this could add up to ~5s PER ITEM to a single "Save
  // Order" click on a day with no cached rate — a 5-item order could hang
  // ~25s. The conversion result only depends on (currency, orderDate,
  // originalValue), and orderDate is fixed for this whole order, so cache
  // by (currency, originalValue) for the duration of this one request —
  // multiple line items in the same currency (the common case — most
  // orders are single-currency) now hit the network/RPC at most once each,
  // not once per item. Doesn't touch the sequential ref_no/siblingCount
  // logic below at all — same insert order, same suffixes, just the
  // conversion lookup itself is deduplicated.
  const conversionCache = new Map<string, Promise<ConversionResult>>();
  function cachedConversion(currency: string, originalValue: number): Promise<ConversionResult> {
    const key = `${currency}:${originalValue}`;
    let pending = conversionCache.get(key);
    if (!pending) {
      pending = computeCurrencyConversion(supabase, currency, orderDate, originalValue);
      conversionCache.set(key, pending);
    }
    return pending;
  }

  // 2026-08-22 — "order me address dalte hai vaha se automatic country
  // fatch ho jaye": derived ONCE per order (buyerNameAddress is the same
  // across every item in this loop), from the address text the buyer's
  // name/address field already carries — not a second field to fill in.
  // See src/lib/geo/parse-country.ts. '' (not null) when the parser can't
  // confidently resolve one, so Reports' fallback still reads it as
  // "(unknown)" while the one-time backfill (Admin > Backup Export) can
  // tell "not yet computed" (NULL, old rows) apart from "computed, no
  // match" ('') and never re-attempts the same unresolved row forever.
  const buyerCountry = parseCountryFromAddress(buyerNameAddress) ?? "";

  // 2026-11-22 — Phase 2 address engine. The status is derived HERE, from the
  // structured fields actually being saved, never from a value the browser
  // sent: "Verified" must be impossible to claim from a form. Cheap, offline
  // and deterministic (see src/lib/address/parse.ts).
  const addressCheck = assessAddress({
    country: destinationCountry ?? buyerCountry,
    state: buyerState,
    city: buyerCity,
    postalCode: buyerPostalCode,
    street: buyerAddress1,
  });

  // 2026-11-26 — every row this call inserts, with the status it was created
  // in, so the notification below can be sent after the response (never making
  // the save wait on WhatsApp).
  const createdOrders: { id: string; status: string }[] = [];

  for (const item of items) {
    const conversion = await cachedConversion(item.orderCurrency, item.orderValueOriginal);
    siblingCount += 1;
    const provisionalRefNo = siblingCount > 1 ? `${baseRefNo}-${siblingCount}/${siblingCount}` : baseRefNo;

    const payload: OrderInsert = {
      company_id: companyId,
      store_id: storeId,
      order_date: orderDate,
      ref_no: provisionalRefNo,
      po_date: poDate,
      delivery_date: deliveryDate,
      estimated_dispatch_date: estimatedDispatchDate,
      marketplace_order_no: marketplaceOrderNo,
      photo_url: item.photoUrl,
      // 2026-09-18 — full multi-photo list (per-item links first, then the
      // batch-level list, de-duped); photo_url above stays photo #1 so every
      // pre-existing consumer (thumbnail/print/WhatsApp) is untouched.
      photo_urls:
        item.photoUrls.length > 0 || batchPhotoUrls.length > 0
          ? [...item.photoUrls, ...batchPhotoUrls].filter((u, i, a) => a.indexOf(u) === i)
          : item.photoUrl
            ? [item.photoUrl]
            : [],
      sku_label: item.skuLabel,
      size_label: item.sizeLabel ?? "",
      qty: item.qty,
      item_category_id: item.itemCategoryId,
      buyer_name_address: buyerNameAddress,
      buyer_country: buyerCountry,
      contact_no: contactNo,
      email_id: emailId,
      tax_id: taxId,
      address_type: addressType,
      vat_number: vatNumber,
      eori_number: eoriNumber,
      ioss_number: iossNumber,
      destination_country: destinationCountry,
      buyer_address1: buyerAddress1,
      buyer_address2: buyerAddress2,
      buyer_address3: buyerAddress3,
      buyer_city: buyerCity,
      buyer_state: buyerState,
      buyer_postal_code: buyerPostalCode,
      buyer_address_raw: buyerAddressRaw ?? buyerNameAddress ?? null,
      address_status: addressCheck.status,
      vendor_party_id: vendorPartyId,
      photo_type: item.photoType,
      colour: item.colour,
      remark,
      tassel_fringes: item.tasselFringes,
      entry_by_employee_id: employee.id,
      order_currency: item.orderCurrency,
      order_value_original: item.orderValueOriginal,
      order_value_usd: conversion.usd,
      order_value_inr: conversion.inr,
      exchange_rate_source: conversion.source,
    };
    if (input.status) payload.status = input.status;

    // 2026-11-02 — Stair Rug's set columns ride along only when the item
    // actually has set data (Cotton/Jute/Tufted payloads are byte-identical to
    // before), and the write retries without them while
    // db/2026-11-02-stair-rug-set-quantity.sql is still pending — see
    // src/lib/db/missing-column.ts.
    //
    // 2026-11-22 — the two address-engine columns are ALWAYS optional and are
    // retried without while db/2026-11-22-address-engine.sql is pending, so
    // order entry keeps working on a database that hasn't run it yet.
    const optionalColumns: (keyof OrderInsert & string)[] = ["buyer_address_raw", "address_status"];
    if (item.setsCount != null) {
      Object.assign(payload, {
        sets_count: item.setsCount,
        pieces_per_set: item.piecesPerSet,
        dimension_length: item.dimensionLength,
        dimension_width: item.dimensionWidth,
        dimension_unit: item.dimensionUnit,
      });
      optionalColumns.push(...STAIR_ORDER_COLUMNS);
    }

    // 2026-11-22b — Phase 3: the insert now returns the new id so the
    // close-up photos just saved on this order can be mirrored into
    // order_attachments (the typed close-up photo index). The result
    // shape is preserved by tolerateMissingColumns, so this works exactly as
    // before on a database where an optional column is pending.
    const { data: insertedOrder, error: insertError } = await tolerateMissingColumns(
      payload,
      optionalColumns,
      (p) => supabase.from("orders").insert(p).select("id, status").single()
    );

    if (insertError) {
      return { error: `Save failed: ${insertError.message}`, refNo: null, orderId: null };
    }

    if (insertedOrder?.id) {
      createdOrders.push({ id: insertedOrder.id, status: String(insertedOrder.status ?? "Pending") });
      await syncOrderAttachments(
        insertedOrder.id,
        closeUpUrlsForOrder({ photo_url: item.photoUrl, photo_urls: payload.photo_urls })
      );
    }
  }

  // Recompute the buyer-batch suffix across every one of this buyer's
  // orders today, from scratch (matches the documented rule exactly) — the
  // row(s) we just inserted are included since they share baseRefNo.
  const { data: batch } = await supabase
    .from("orders")
    .select("id, entry_timestamp")
    .eq("company_id", companyId)
    .eq("order_date", orderDate)
    .eq("ref_no_base", baseRefNo)
    .order("entry_timestamp", { ascending: true });

  if (batch && batch.length > 0) {
    const total = batch.length;
    await Promise.all(
      batch.map((row, index) => {
        const newRefNo = total === 1 ? baseRefNo! : `${baseRefNo}-${index + 1}/${total}`;
        return supabase.from("orders").update({ ref_no: newRefNo }).eq("id", row.id);
      })
    );
  }

  const finalRefNo = batch && batch.length > 1 ? `${baseRefNo} (batch of ${batch.length})` : baseRefNo!;

  // 2026-11-26 — audit 3.7. Only trigger statuses produce a message, and the
  // helper itself re-checks that, so an ordinary "Pending" create stays
  // silent. Runs after the response like every other WhatsApp side-effect.
  if (createdOrders.some((row) => triggerForStatus(row.status))) {
    after(async () => {
      for (const row of createdOrders) {
        if (!triggerForStatus(row.status)) continue;
        await notifyOrderStatusChange(supabase, {
          orderId: row.id,
          fromStatus: null,
          toStatus: row.status,
          actorEmployeeId: employee.id,
        });
      }
    });
  }

  // 2026-09-05 — AI Companion: "kisi ne order dala to vo kabhi left se
  // aakr bolegi congratulation order successfully save in OMS" — notifies
  // the employee who just entered the order (never blocks/slows this
  // return either way — see notify.ts's own try/catch).
  await notifyCompanion(supabase, {
    employeeId: employee.id,
    eventType: "order_placed",
    message: `Congratulations! Order ${finalRefNo} successfully saved in OMS 🎉`,
  });

  return { error: null, refNo: finalRefNo, orderId: createdOrders.length > 0 ? createdOrders[0].id : null };
}

export async function createOrder(_prev: OrderFormState, formData: FormData): Promise<OrderFormState> {
  const employee = await requireCapability("order_entry");
  const supabase = createServiceRoleClient();

  const storeId = str(formData, "store_id");
  const orderDate = str(formData, "order_date");
  const marketplaceOrderNo = strOrNull(formData, "marketplace_order_no");
  const buyerNameAddress = strOrNull(formData, "buyer_name_address");
  const contactNo = strOrNull(formData, "contact_no");
  const manualRefNo = strOrNull(formData, "manual_ref_no");

  if (!storeId || !orderDate) {
    const reason = "Store and order date are required.";
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason,
      referenceType: "order",
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { error: reason, success: null };
  }

  const { items, error: itemsError } = parseItems(formData);
  if (itemsError || !items) {
    const reason = itemsError ?? "Item details are invalid.";
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason,
      referenceType: "order",
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { error: reason, success: null };
  }

  const result = await createOrderCore(employee, supabase, employee.currentCompanyId, {
    storeId,
    orderDate,
    marketplaceOrderNo,
    buyerNameAddress,
    contactNo,
    manualRefNo,
    poDate: strOrNull(formData, "po_date"),
    deliveryDate: strOrNull(formData, "delivery_date"),
    estimatedDispatchDate: strOrNull(formData, "estimated_dispatch_date"),
    emailId: strOrNull(formData, "email_id"),
    taxId: strOrNull(formData, "tax_id"),
    addressType: (str(formData, "address_type") || "Residential") as "Residential" | "Commercial",
    remark: strOrNull(formData, "remark"),
    items,
    vatNumber: strOrNull(formData, "vat_number"),
    eoriNumber: strOrNull(formData, "eori_number"),
    iossNumber: strOrNull(formData, "ioss_number"),
    destinationCountry: strOrNull(formData, "destination_country"),
    buyerAddress1: strOrNull(formData, "buyer_address1"),
    buyerAddress2: strOrNull(formData, "buyer_address2"),
    buyerAddress3: strOrNull(formData, "buyer_address3"),
    buyerCity: strOrNull(formData, "buyer_city"),
    buyerState: strOrNull(formData, "buyer_state"),
    buyerPostalCode: strOrNull(formData, "buyer_postal_code"),
    buyerAddressRaw: strOrNull(formData, "buyer_address_raw") ?? buyerNameAddress,
    vendorPartyId: strOrNull(formData, "vendor_party_id"),
    // 2026-09-18 — multi-photo links are entered per item block; the shared
    // batch-level list (CreateOrderInput.photoUrls) stays empty here.
    photoUrls: [],
  });

  if (result.error) {
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason: result.error,
      referenceType: "order",
      referenceLabel: manualRefNo,
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { error: result.error, success: null };
  }

    // 2026-12-04e — after creating the order, auto-create a Daily Work Report draft  try {
    await autoCreateDailyWorkLogForOrder(supabase, employee.id, result.refNo!, orderDate);
  } catch (e) {
    // Never block the order creation; log and continue
    console.error("autoCreateDailyWorkLogForOrder failed", { refNo: result.refNo, error: e });
  }

  // 2026-12-05e — Log Employee Work Report for order create activity
  if (result.orderId) {
    await logOrderCreate(employee.id, employee.name, result.orderId, result.refNo!);
  }

  revalidatePath("/dashboard/orders/new");
  revalidatePath("/dashboard/orders");

  return { error: null, success: { refNo: result.refNo! } };
}

/**
 * 2026-12-04e — after creating an OMS order, auto-create a Daily Work Report draft row.
 * This is a DRAFT report (no submitted_at set) so it remains editable/manual-submittable.
 * The report reflects that the employee worked on order-entry activity.
 * @param supabase Supabase service role client
 * @param employeeId Employee ID
 * @param orderRefNo Order reference number
 * @param orderDate Date of the order
 * \n
 * Note: This function calls the generic autoCreateDailyWorkLog with category "Order Entry"
 * and description "[OMS] Order entered: {refNo}".
 */
export async function autoCreateDailyWorkLogForOrder(
  supabase: ReturnType<typeof createServiceRoleClient>,
  employeeId: string,
  orderRefNo: string,
  orderDate: string
): Promise<void> {
  await autoCreateDailyWorkLog(supabase, employeeId, "Order Entry", `[OMS] Order entered: ${orderRefNo}`, orderDate);
}

/**
 * 2026-12-04e — auto-create a Daily Work Report draft for any OMS work activity.
 * Creates a DRAFT report (no submitted_at set) so it remains editable/manual-submittable.
 * @param supabase Supabase service role client
 * @param employeeId Employee ID
 * @param category Report category (e.g. "Order Entry", "Booking", "Inventory", etc.)
 * @param description Report description (will include [OMS] prefix and relevant info)
 * @param logDate Date for the report (defaults to today IST)
 * \n
 * Note: This function never blocks - errors are caught and logged. Callers should
 * not rely on it for critical business logic. It's meant to provide automatic
 * reporting assistance while keeping reports fully editable/manual-submittable.
 * \n
 * Duplicate prevention: If a draft already exists for that employee+date+description,
 * it updates it instead of creating duplicate.
 * \n
 * Backdate window: Same 7-day rule as all Daily Work Reports.
 */
export async function autoCreateDailyWorkLog(
  supabase: ReturnType<typeof createServiceRoleClient>,
  employeeId: string,
  category: string,
  description: string,
  logDate?: string
): Promise<void> {
  // Use proper IST date helpers from codebase
  const isoToday = todayIST();
  const todayLogDate = logDate || isoToday;

  // Validate date is within backdate window (last 7 days including today)
  const minDate = addDaysToDateStr(isoToday, -6);
  if (todayLogDate > isoToday) {
    // Can't log for future dates - just return silently
    return;
  }
  if (todayLogDate < minDate) {
    // Outside backdate window - just return silently
    return;
  }

  const nowIso = new Date().toISOString();
  const reportDescription = `[OMS] ${description}`;

  // Check if a draft already exists for this employee+date+description
  const { data: existingRow } = await supabase
    .from("daily_work_logs")
    .select("id, submitted_at")
    .eq("employee_id", employeeId)
    .eq("log_date", todayLogDate)
    .eq("description", reportDescription)
    .maybeSingle();

  if (existingRow && existingRow.submitted_at) {
    // Already finalized - don't create another
    return;
  }

  if (existingRow) {
    // Update existing draft
    const { error } = await supabase
      .from("daily_work_logs")
      .update({
        work_status: "In Progress",
        time_spent_seconds: 0,
        updated_at: nowIso,
      })
      .eq("id", existingRow.id)
      .eq("employee_id", employeeId)
      .is("submitted_at", null);
    if (error) throw error;
    return;
  }

  // Insert new draft Daily Work Report
  const { error } = await supabase.from("daily_work_logs").insert({
    employee_id: employeeId,
    company_id: employeeId,
    log_date: todayLogDate,
    category,
    description: reportDescription,
    target_qty: null,
    qty_done: null,
    work_status: "In Progress",
    priority: "Medium",
    estimated_time_minutes: null,
    time_spent_seconds: 0,
    first_started_at: null,
    last_paused_at: null,
    updated_at: nowIso,
  });

  if (error) throw error;
}

/**
 * WhatsApp — item 5. No Business API is used; the order-entry employee
 * shares the order (photo + details) via their OWN WhatsApp using the
 * browser's Web Share API / a wa.me link (see order-whatsapp-button.tsx), or
 * the Whapi/Telegram auto-send routes. This action records that the share was
 * triggered so the "Aaj ki recent entries" list can show a status and the
 * button turn green once sent.
 *
 * 2026-11-27 (audit 3.10) — this used to write the legacy
 * `orders.whatsapp_sent_at` column, while automatic sends were written to
 * `order_whatsapp_messages`. Two sources of truth meant the same order could
 * show "sent" in one place and "not sent" in another. The send log is now the
 * only writer AND the only source the badges read: this action inserts one
 * `order_update` row (delivery_status 'sent') and leaves the legacy column
 * alone (read-only history).
 */
export async function markOrderWhatsAppSent(orderId: string): Promise<{ error: string | null }> {
  const employee = await requireCapability("order_entry");
  const supabase = createServiceRoleClient();

  // Company-scoped like every other order write: a server action can be called
  // directly, so an id from another company must not be writable here.
  const { data: order } = await supabase
    .from("orders")
    .select("id, ref_no, company_id")
    .eq("id", orderId)
    .single();
  if (!order || !employee.companyIds.includes(order.company_id)) {
    return { error: "Order not found or you don't have access to this company." };
  }

  const payload: Database["public"]["Tables"]["order_whatsapp_messages"]["Insert"] = {
    company_id: order.company_id,
    order_id: order.id,
    order_reference: order.ref_no,
    // Reserved in the table's own comment for exactly this: the manual
    // order-details share (it is not a reference-photo or status message).
    message_type: "order_update",
    // Every manual share is its own event — a resend must be logged again, so
    // the unique (order_id, message_type, event_id) guard is never hit.
    event_id: `manual-${crypto.randomUUID()}`,
    delivery_status: "sent",
    sent_at: new Date().toISOString(),
    // `provider` arrived with db/2026-11-25-whatsapp-order-status.sql; while
    // that file is pending the insert retries without it, exactly like every
    // other optional column in this codebase.
    provider: "manual",
    created_by_employee_id: employee.id,
  };
  const { error } = await tolerateMissingColumns(payload, ["provider"], (p) =>
    supabase.from("order_whatsapp_messages").insert(p)
  );

  if (error) return { error: error.message };
  revalidatePath("/dashboard/orders/new");
  revalidatePath("/dashboard/orders");
  return { error: null };
}

// ---------------------------------------------------------------------------
// Bulk Order Entry via CSV/Excel (2026-08-08, pending item 7 — "CSV se ek
// sath bahut sare orders enter kar sake"). Reuses createOrderCore() above
// row-by-row: each spreadsheet row is treated exactly like one manual "New
// Order" submission for a single item, so PO/RF/RG reservation, duplicate-
// dispatched reuse, and buyer-batch suffixing all behave identically to
// entering the same rows one at a time by hand. See bulk-upload/columns.ts
// for the exact column set (also drives the downloadable template).
// ---------------------------------------------------------------------------

export type BulkOrderRowResult = {
  row: number;
  refNo: string | null;
  error: string | null;
};

export type BulkOrderState = {
  error: string | null;
  results: BulkOrderRowResult[] | null;
};

const ADDRESS_TYPES = new Set(["Residential", "Commercial"]);
const PHOTO_TYPES = new Set(["Dispatch", "Website"]);
const MAX_BULK_ROWS = 200;

// 2026-08-08: short-code aliases seen in the real historical "NYKO ALL
// ORDER SHEET" export (Item Category column used old short codes like
// "JUTE"/"TUFTED"/"COTTON" instead of the current item_categories.name
// values) — tried as a fallback ONLY when the typed value doesn't match a
// real category name exactly. "JUTE" is genuinely ambiguous (both HAND
// BRAIDED JUTE RUG and HAND WOVEN JUTE RUG exist, and SKU prefixes don't
// reliably disambiguate which — checked against the real data) — user's
// 2026-08-08 decision: map it to HAND BRAIDED JUTE RUG, correct any
// individual rows that were actually woven by hand afterward.
const CATEGORY_ALIASES: Record<string, string> = {
  cotton: "handmade 100% cotton rug",
  jute: "hand braided jute rug",
  tufted: "hand tufted wool rug",
};

function normalizeHeader(h: string): string {
  return h.replace(/\*/g, "").trim().toLowerCase();
}

function cellStr(row: Record<string, unknown>, byHeader: Map<string, string>, label: string): string {
  const key = byHeader.get(normalizeHeader(label));
  if (!key) return "";
  const v = row[key];
  return v === null || v === undefined ? "" : String(v).trim();
}

export async function bulkCreateOrders(_prev: BulkOrderState, formData: FormData): Promise<BulkOrderState> {
  const employee = await requireCapability("order_entry");
  const supabase = createServiceRoleClient();

  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { error: "Choose a CSV or Excel file first.", results: null };
  }

  let rows: Record<string, unknown>[];
  let headerKeys: string[];
  try {
    const XLSX = await import("xlsx");
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: "array" });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(sheet, { defval: "", raw: false }) as Record<string, unknown>[];
    const headerRow = (XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false }) as string[][])[0];
    headerKeys = headerRow ?? (rows.length ? Object.keys(rows[0]) : []);
  } catch {
    return {
      error: "Could not read that file — make sure it's the CSV/Excel template, unmodified in structure.",
      results: null,
    };
  }

  if (!rows.length) {
    return { error: "No data rows found in the file.", results: null };
  }
  if (rows.length > MAX_BULK_ROWS) {
    return { error: `${rows.length} rows — please upload ${MAX_BULK_ROWS} or fewer at a time.`, results: null };
  }

  const byHeader = new Map<string, string>();
  for (const k of headerKeys) byHeader.set(normalizeHeader(k), k);

  // 2026-08-08: stores fetched across EVERY company the employee has
  // access to (not just the currently-selected one) — a single upload can
  // legitimately mix rows from all 3 companies (e.g. a combined historical
  // order-sheet export with "Amazon Rugara", "Etsy Casa Arra", "Amazon
  // Arts of Jaipur" rows all in one file). Each row's company is
  // auto-detected from its Store name below; createOrderCore is called
  // with THAT row's company, not employee.currentCompanyId.
  const [{ data: stores }, { data: itemCategories }] = await Promise.all([
    supabase.from("stores").select("id, name, company_id").in("company_id", employee.companyIds),
    supabase.from("item_categories").select("id, name"),
  ]);
  const storeByName = new Map((stores ?? []).map((s) => [s.name.trim().toLowerCase(), { id: s.id, companyId: s.company_id }]));
  const categoryIdByName = new Map((itemCategories ?? []).map((c) => [c.name.trim().toLowerCase(), c.id]));

  const results: BulkOrderRowResult[] = [];

  // Sequential, NOT Promise.all/parallel — createOrderCore reads and writes
  // the buyer-batch ref_no state (siblings today for this base ref_no) as
  // it goes, per its own comments above, so rows for the same buyer/date
  // must be processed one at a time, in submitted order, for the
  // "-1/2, -2/2" suffixing (and duplicate-dispatched reuse) to come out
  // right — exactly as if someone had typed them into the form one by one.
  for (let i = 0; i < rows.length; i++) {
    const raw = rows[i];
    const rowNum = i + 2; // header is row 1 in the file

    const storeName = cellStr(raw, byHeader, "Store");
    const orderDate = cellStr(raw, byHeader, "Order Date");
    const itemCategoryName = cellStr(raw, byHeader, "Item Category");
    const qtyStr = cellStr(raw, byHeader, "Qty");
    const valueStr = cellStr(raw, byHeader, "Order Value");
    const currency = cellStr(raw, byHeader, "Currency");

    const store = storeByName.get(storeName.toLowerCase());
    if (!storeName || !store) {
      results.push({ row: rowNum, refNo: null, error: `Store "${storeName || "(blank)"}" not found in any of your companies.` });
      continue;
    }
    const storeId = store.id;
    if (!orderDate) {
      results.push({ row: rowNum, refNo: null, error: "Order Date is required (YYYY-MM-DD)." });
      continue;
    }
    const itemCategoryId =
      categoryIdByName.get(itemCategoryName.toLowerCase()) ??
      categoryIdByName.get(CATEGORY_ALIASES[itemCategoryName.toLowerCase()] ?? "");
    if (!itemCategoryName || !itemCategoryId) {
      results.push({ row: rowNum, refNo: null, error: `Item Category "${itemCategoryName || "(blank)"}" not found.` });
      continue;
    }
    const qty = Number(qtyStr);
    if (!Number.isFinite(qty) || qty <= 0) {
      results.push({ row: rowNum, refNo: null, error: "Qty must be a number greater than 0." });
      continue;
    }
    const orderValueOriginal = Number(valueStr);
    if (!Number.isFinite(orderValueOriginal) || orderValueOriginal < 0) {
      results.push({ row: rowNum, refNo: null, error: "Order Value must be a valid number." });
      continue;
    }
    if (!currency) {
      results.push({ row: rowNum, refNo: null, error: "Currency is required (e.g. USD, INR)." });
      continue;
    }

    const photoTypeRaw = cellStr(raw, byHeader, "Photo Type");
    const addressTypeRaw = cellStr(raw, byHeader, "Address Type");
    const tasselRaw = cellStr(raw, byHeader, "Tassel/Fringes").toLowerCase();

    const item: ParsedItem = {
      itemCategoryId,
      skuLabel: cellStr(raw, byHeader, "SKU") || null,
      sizeLabel: cellStr(raw, byHeader, "Size"),
      qty,
      colour: cellStr(raw, byHeader, "Colour") || null,
      photoType: PHOTO_TYPES.has(photoTypeRaw) ? (photoTypeRaw as "Dispatch" | "Website") : null,
      photoUrl: cellStr(raw, byHeader, "Photo URL") || null,
      // CSV path has one Photo URL column — the list is just that one photo
      // wrapped; extra photos can be added on the order's Edit form later.
      photoUrls: [],
      tasselFringes: tasselRaw === "yes" || tasselRaw === "y" || tasselRaw === "true",
      orderCurrency: currency,
      orderValueOriginal,
      // 2026-11-02 — the CSV template has one Quantity column and no set
      // columns, so a bulk row is always a plain piece count (a Stair Rug
      // entered this way behaves exactly like today's orders: qty = pieces).
      setsCount: null,
      piecesPerSet: null,
      dimensionLength: null,
      dimensionWidth: null,
      dimensionUnit: null,
    };

    const result = await createOrderCore(employee, supabase, store.companyId, {
      storeId,
      orderDate,
      marketplaceOrderNo: cellStr(raw, byHeader, "Marketplace Order No") || null,
      buyerNameAddress: cellStr(raw, byHeader, "Buyer Name & Address") || null,
      contactNo: cellStr(raw, byHeader, "Contact No") || null,
      manualRefNo: cellStr(raw, byHeader, "Manual Ref No") || null,
      poDate: cellStr(raw, byHeader, "PO Date") || null,
      deliveryDate: cellStr(raw, byHeader, "Delivery Date") || null,
      estimatedDispatchDate: cellStr(raw, byHeader, "Estimated Dispatch Date") || null,
      emailId: cellStr(raw, byHeader, "Email") || null,
      taxId: cellStr(raw, byHeader, "Tax ID") || null,
      addressType: ADDRESS_TYPES.has(addressTypeRaw) ? (addressTypeRaw as "Residential" | "Commercial") : "Residential",
      remark: cellStr(raw, byHeader, "Remark") || null,
      vatNumber: cellStr(raw, byHeader, "VAT Number") || null,
      eoriNumber: cellStr(raw, byHeader, "EORI Number") || null,
      iossNumber: cellStr(raw, byHeader, "IOSS Number") || null,
      destinationCountry: cellStr(raw, byHeader, "Destination Country") || null,
      // 2026-09-08 additions — not CSV columns; structured address is filled
      // in later via the Orders hub's inline edit (order-edit-form.tsx) if
      // needed, same treatment as vendorPartyId below.
      buyerAddress1: null,
      buyerAddress2: null,
      buyerAddress3: null,
      buyerCity: null,
      buyerState: null,
      buyerPostalCode: null,
      buyerAddressRaw: null,
      vendorPartyId: null, // not a CSV column — vendor is set/edited later via the Orders hub, see Gap 2 note above.
      items: [item],
      photoUrls: item.photoUrls, // 2026-09-18 — per-item photo list from the CSV row (currently just the single Photo URL cell, wrapped).
    });

    results.push({ row: rowNum, refNo: result.refNo, error: result.error });
  }

  revalidatePath("/dashboard/orders");
  revalidatePath("/dashboard/orders/new");

  return { error: null, results };
}

// ============================================================================
// Inventory / Stock — pending item 4 (2026-08-08). Scope confirmed with the
// user: auto-restock (see saveOrderRefund in ../actions.ts, which writes to
// finished_stock when a refunded order already had a Purchase entry) PLUS
// this informational stock-check popup at order entry — no manual Stock
// In/Out for finished goods, that's out of scope for now. See
// db/2026-08-08-inventory-finished-stock.sql for the finished_stock table
// (a separate code space from the existing raw-material stock_items/
// stock_in/stock_out module, per that module's own schema comment).
// ============================================================================

export type StockCheckResult = {
  // Legacy finished_stock figure (the old informational popup), kept so an
  // order whose SKU inventory does not track still shows what it used to.
  qty: number;
  // Phase 4 — true when the typed SKU matches an inventory variant. Only then
  // do the availability numbers below mean anything.
  inventoryTracked: boolean;
  readyPcs: number;
  reservedPcs: number;
  availablePcs: number;
  requestedPcs: number;
  shortfallPcs: number;
};

const EMPTY_STOCK_CHECK: StockCheckResult = {
  qty: 0,
  inventoryTracked: false,
  readyPcs: 0,
  reservedPcs: 0,
  availablePcs: 0,
  requestedPcs: 0,
  shortfallPcs: 0,
};

/**
 * Informational only — "agar stock me hai to popup dikhe, blocker nahi".
 *
 * Phase 4 (2026-11-16): the badge now reads the Inventory module first — READY
 * on hand minus live reservations for the typed SKU — and compares it with the
 * quantity the employee is entering, so a shortage is visible before the order
 * is saved. If no inventory variant matches, it falls back to the legacy
 * finished_stock figure exactly as before.
 */
export async function checkFinishedStockAction(
  itemCategoryId: string,
  skuLabel: string,
  sizeLabel: string,
  requestedPcs = 0
): Promise<StockCheckResult> {
  const employee = await requireCapability("order_entry");
  if (!itemCategoryId) return EMPTY_STOCK_CHECK;
  const supabase = createServiceRoleClient();

  const requested = Number.isFinite(requestedPcs) && requestedPcs > 0 ? requestedPcs : 0;
  const inventory = await orderSkuAvailability(
    createServiceRoleClientUnchecked(),
    employee.currentCompanyId,
    itemCategoryId,
    skuLabel,
    sizeLabel
  );

  const { data } = await supabase
    .from("finished_stock")
    .select("qty")
    .eq("item_category_id", itemCategoryId)
    .ilike("sku_label", skuLabel.trim())
    .ilike("size_label", sizeLabel.trim())
    .maybeSingle();
  const legacyQty = data ? Number(data.qty) : 0;

  if (!inventory.tracked) return { ...EMPTY_STOCK_CHECK, qty: legacyQty, requestedPcs: requested };

  const summary = summarizeAvailability({
    readyPcs: inventory.readyPcs,
    readySqft: inventory.readySqft,
    reservedPcs: inventory.reservedPcs,
    reservedSqft: inventory.reservedSqft,
    requestedPcs: requested,
  });

  return {
    qty: legacyQty,
    inventoryTracked: true,
    readyPcs: summary.readyPcs,
    reservedPcs: summary.reservedPcs,
    availablePcs: summary.availablePcs,
    requestedPcs: summary.requestedPcs,
    shortfallPcs: summary.shortfallPcs,
  };
}
