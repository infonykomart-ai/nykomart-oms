"use server";

// Multi-courier real booking — FedEx / UPS / Aramex / Delhivery /
// Shiprocket, added into the SAME booking flow Shipglobal already has (see
// src/app/dashboard/shipglobal/actions.ts, the proven template this file
// mirrors: requireCapability -> resolve order/seller context -> call the
// courier API -> log every attempt (success or failure) -> on success,
// write order_shipments/order_packages -> resyncDispatchSummary -> flip
// orders.shipment_status). Gated behind the 'courier_booking_shipment'
// capability — see db/2026-09-01-multi-courier-booking-and-freight-recon.sql.
//
// UNLIKE Shipglobal, these 5 couriers share ONE attempt-log table
// (courier_shipments, courier discriminator column) instead of 5 near-
// duplicate tables — see that migration's header comment for why.
//
// BOOKED AMOUNT capture (this round's reconciliation feature): every
// create* function below tries the courier's own API response first; if
// that has no price (confirmed structurally true for Aramex and Delhivery,
// possible for the others depending on account rating settings), it falls
// back to a Courier Rate Card estimate (rate-card-fallback.ts) using the
// zone_label the form submits — and if EVEN THAT has no matching slab, the
// booking still succeeds, just with booked_freight_amt left null and
// booked_amount_source null (never blocks the booking itself).
import { revalidatePath } from "next/cache";
import { requireCapability, type AuthedEmployee } from "@/lib/auth/require-capability";
// 2026-10-26 — forwarding_no (the forwarder/aggregator's own second number for
// the same parcel — see db/2026-10-26-order-shipment-forwarding-no.sql) is
// written tolerantly, so a booking still succeeds on a database where that
// patch has not been run yet.
import { tolerateMissingColumn } from "@/lib/db/missing-column";
import { createServiceRoleClient } from "@/lib/supabase/server";
import { resyncDispatchSummary } from "@/lib/order-packages/resync-dispatch-summary";
import { estimateBookedAmountFromRateCard } from "@/lib/couriers/rate-card-fallback";
import { generateInvoiceCore, reserveCsbVReferenceNumbers } from "@/app/dashboard/invoices/actions";
import { createFedexShipment, type FedexDdpDdu, type FedexShipInput } from "@/lib/couriers/fedex-ship";
import { renderFedexInvoicePdf } from "@/lib/couriers/fedex-invoice-pdf";
// 2026-09-13 — the UPLOAD_OWN ETD upload now renders THE REAL CSB-V invoice
// (see csb-v-invoice-pdf.tsx's header) instead of fedex-invoice-pdf.tsx's
// simple lookalike.
import { renderCsbVInvoicePdf, type CsbVPdfInvoice, type CsbVPdfItem, type CsbVPdfMeta } from "@/lib/couriers/csb-v-invoice-pdf";
import { safeExternalFetch } from "@/lib/security/safe-external-fetch";
import sharp from "sharp";
import { uploadFedexPostShipmentInvoice } from "@/lib/couriers/fedex-documents";
import { createUpsShipment, type UpsDdpDdu } from "@/lib/couriers/ups-ship";
import { createAramexShipment, type AramexDdpDdu } from "@/lib/couriers/aramex-shipping";
import { createDelhiveryShipment } from "@/lib/couriers/delhivery-ship";
import { createShiprocketShipment } from "@/lib/couriers/shiprocket-ship";
import { createDhlShipment, type DhlDdpDdu } from "@/lib/couriers/dhl-ship";
import { createBlueDartShipment } from "@/lib/couriers/bluedart-ship";
import { resolveCourierCredentials } from "@/lib/couriers/credentials";
import { notifyCompanion } from "@/lib/companion/notify";
import { countryCodeFor, stateCodeFor } from "@/lib/postal-lookup";
import { logEntryError } from "@/lib/error-log/log-entry-error";
import { parseFullAddress, looksLikeFullAddress } from "@/lib/parse-full-address";
import { computeValueBreakdown } from "@/lib/invoices/value-breakdown";

type ServiceClient = ReturnType<typeof createServiceRoleClient>;
type Courier = "fedex" | "ups" | "aramex" | "delhivery" | "shiprocket" | "dhl" | "bluedart";

function str(formData: FormData, key: string): string {
  return String(formData.get(key) ?? "").trim();
}
function strOrNull(formData: FormData, key: string): string | null {
  const v = str(formData, key);
  return v ? v : null;
}
function num(formData: FormData, key: string): number {
  const v = Number(formData.get(key));
  return Number.isFinite(v) ? v : 0;
}
function numOrNull(formData: FormData, key: string): number | null {
  const v = str(formData, key);
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// 2026-09-11 — "1/2 2/2 ya ek se jyada ka invoice booking karne par nahi
// banta" bug: every order id this ONE physical booking covers (the
// primary order the form was submitted for, plus every sibling from a
// Combine & Book batch — see pending-orders.tsx's "combined_order_ids"
// hidden field). Shared by resolveFedexLabelReferences and
// maybeAutoGenerateCsbVInvoiceForBooking below so the auto-generated
// CSB-V invoice — and, for FedEx, the reserved Invoice/Department
// reference numbers printed on the label — always cover the WHOLE
// shipment, not just the primary order (which is what silently skipped
// invoice generation entirely for combined bookings before this round).
function resolveCombinedOrderIds(formData: FormData, primaryOrderId: string): string[] {
  const raw = str(formData, "combined_order_ids");
  if (!raw) return [primaryOrderId];
  const siblingIds = Array.from(new Set(raw.split(",").map((s) => s.trim()).filter((s) => s && s !== primaryOrderId)));
  return [primaryOrderId, ...siblingIds];
}

// 2026-09-19 (audit fix) — every create*Booking action below reads order_id
// (and, for a combined shipment, combined_order_ids) straight out of the
// submitted formData and, until this fix, never checked it belonged to a
// company the signed-in employee actually has access to. Only the SEPARATE
// lookupOrderForCourierBooking action scoped its query by
// employee.companyIds — nothing stopped a direct submit of the create
// action with a different order_id, which would book a real shipment
// (spending that company's real courier account/money) against another
// company's order and overwrite its shipment status/rows. Every
// create*Booking action now calls this right after validating orderId is
// present, before doing any courier-credential lookup or API call.
async function assertOrdersInEmployeeCompanies(
  supabase: ServiceClient,
  orderIds: string[],
  companyIds: string[]
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ids = Array.from(new Set(orderIds.filter(Boolean)));
  if (ids.length === 0) return { ok: false, error: "Missing order — look it up again." };
  const { data: rows, error } = await supabase.from("orders").select("id, company_id").in("id", ids);
  if (error) return { ok: false, error: `Order lookup failed: ${error.message}` };
  const foundIds = new Set((rows ?? []).map((r) => r.id));
  for (const id of ids) {
    if (!foundIds.has(id)) return { ok: false, error: "Order not found — look it up again." };
  }
  for (const r of rows ?? []) {
    if (!companyIds.includes(r.company_id)) {
      return { ok: false, error: "One of these orders belongs to a company you don't have access to — booking blocked." };
    }
  }
  return { ok: true };
}

// 2026-09-08: root-caused a real FedEx 400 ("Recipient state and postal
// code mismatch") back to this field. The "Country Code * (2-letter)"
// input on the shared booking form defaults from orders.destination_country,
// which is free text ("USA" / "United Kingdom" / ... per the Order form's
// own placeholder) — not a 2-letter ISO code — and the input's
// `maxLength={2}` only restricts interactive typing, not a value set via
// `defaultValue`, so an employee who didn't overwrite it could submit
// something like "United States" straight through as the courier's
// countryCode. FedEx's validator, given an unrecognized country code,
// surfaces that as a confusing state/postal "mismatch" rather than a clear
// "invalid country" error. Every create*Booking function below now routes
// the submitted recipient_country_code through here before calling the
// courier's API, using the SAME alias table the postal-code auto-fill
// already relies on (@/lib/postal-lookup) — so "US", "USA" and "United
// States" all resolve the same way this already works for the auto-fill,
// instead of a 4th near-duplicate normalizer. Unrecognized input surfaces
// as a clear, actionable form error instead of reaching the courier's API
// as-is and coming back as an opaque rejection.
function resolveRecipientCountryCode(formData: FormData): { code: string } | { error: string } {
  const raw = str(formData, "recipient_country_code");
  const code = countryCodeFor(raw);
  if (!code) {
    return { error: `Recipient Country Code "${raw}" isn't a recognized 2-letter code or country name — enter something like "US", "GB", "AE", or "United States".` };
  }
  return { code };
}

// 2026-09-10 — a real reported case: an order whose City/State/Postcode
// had never been filled in (because the whole address had been pasted
// into Address Line 1 instead — see src/lib/parse-full-address.ts) still
// let the form be submitted with those blank, and FedEx (and UPS/Aramex/
// DHL, which share this exact recipient-fields shape) rejected it with a
// confusing "Recipient state and postal code mismatch" — a courier saying
// that when it was actually just handed empty strings for both. Appends a
// clear, actionable Hinglish hint pointing at the actual fix whenever the
// courier's own error text looks like this kind of mismatch AND
// City/State/Postcode really were blank at submit time; otherwise (a
// GENUINE mismatch — real values that just don't agree) leaves the
// courier's message as-is, since second-guessing a real validation isn't
// something this app should silently do.
function withAddressErrorHint(message: string, formData: FormData): string {
  if (!/state.{0,25}postal|postal.{0,25}state|postcode.{0,25}state/i.test(message)) return message;
  const city = str(formData, "recipient_city");
  const state = str(formData, "recipient_state");
  const postcode = str(formData, "recipient_postcode");
  if (!city || !state || !postcode) {
    return `${message} — one of City / State / Postcode was empty. Open the order's "Structured Address" section and try the "✂ Split Address" button (useful when the whole address was pasted into Address Line 1), or fill them in here and try again.`;
  }
  return `${message} — please check City, State and Postcode again (all three must match each other).`;
}

// 2026-09-12 — a real live-test error: "Requested SpecialServiceType
// COMMERCIAL_OR_PRO_FORMA_INVOICE is not enabled for your account. Please
// contact FedEx customer service for more information." Unlike the two
// earlier same-day ETD corrections (a wrong field/level in this app's own
// request), this one means the FedEx ACCOUNT itself isn't provisioned for
// "let FedEx build the invoice electronically" — no code change here can
// fix that. Surfaces a clear, actionable Hinglish hint pointing at the
// working alternatives (Upload own invoice / None) instead of leaving a
// raw "contact FedEx customer service" message that doesn't say what to do
// RIGHT NOW for this booking.
function withEtdNotEnabledHint(message: string): string {
  if (!/special ?service ?type.{0,60}not enabled/i.test(message)) return message;
  return `${message} — this part of "Electronic Trade Documents" is not enabled on your FedEx account yet (FedEx customer service has to enable it). Until then pick "I will upload my own invoice" or "None" in the "Commercial Invoice Method" dropdown — both work right now; only the two "FedEx creates ... electronically" options need this to be enabled.`;
}

// -----------------------------------------------------------------------
// Order lookup — same shape as Shipglobal's own lookupOrderForShipglobal,
// generalized (not courier-specific; every courier's create form starts
// from the same "find the order, see what's already on file" step).
// -----------------------------------------------------------------------
export type CourierBookingLookupOrder = {
  id: string;
  refNo: string;
  // 2026-09-10: previously ONLY dispatch_invoices.buyer_name (post-dispatch
  // — see the lookup function below for why that made this almost always
  // null at booking time, since booking normally happens BEFORE dispatch).
  // Now also falls back to orders.buyer_name_address when that column
  // safely looks like a plain name and not a raw address blob — see the
  // buyerNameFallback comment in lookupOrderForCourierBooking below for the
  // full reasoning and the looksLikeFullAddress guard that makes this safe
  // for both old and new orders.
  buyerName: string | null;
  // Raw free-text "Buyer Name & Address" the order was entered/imported
  // with (orders.buyer_name_address — a multi-line paste-in-one-blob field
  // on OLDER orders, NOT split into name/address1/city/state/postcode
  // anywhere in this schema; see order-form.tsx's textarea). Shown as a
  // reference block in the form (create-shipment-form.tsx) so the employee
  // can read the real address and type it into the structured fields below.
  // Must never be dumped into buyerName UNPARSED (that was the 2026-09-05
  // bug: a garbled, unreadable name with no visible separators, since a
  // text <input> renders embedded newlines as nothing) — buyerName above
  // now only takes this value when it passes looksLikeFullAddress's check
  // that it does NOT look like a full address blob.
  buyerNameAddress: string | null;
  buyerMail: string | null;
  buyerContact: string | null;
  buyerCountry: string | null;
  // Structured address fields (2026-09-08: orders.buyer_address1/2/3,
  // buyer_city, buyer_state, buyer_postal_code) — populated only for orders
  // entered/edited after these columns existed; null on older orders (use
  // buyerNameAddress as the read-only reference block in that case, same as
  // buyerName above). Booking form defaults its Address Line 1/2/3, City,
  // State and Postcode inputs from these, still fully editable.
  buyerAddress1: string | null;
  buyerAddress2: string | null;
  buyerAddress3: string | null;
  buyerCity: string | null;
  buyerState: string | null;
  buyerPostalCode: string | null;
  // orders.destination_country — the manually-entered "Destination Country"
  // field shown/edited on the Order form (order-form.tsx / order-edit-form.tsx).
  // Distinct from buyerCountry above, which is auto-parsed (best-effort, from
  // buyer_name_address) at order-entry time and can be wrong/blank — prefer
  // this field as the booking form's Country default.
  buyerDestinationCountry: string | null;
  // 2026-09-12 — was ONLY dispatch_invoices.hsn_no (post-dispatch, same
  // "always null pre-dispatch" gap as buyerName/buyerMail/buyerContact
  // above — booking normally happens BEFORE dispatch). Now also falls
  // back to item_categories.hsn_code (the order's own Item Category, same
  // relation goodsDescription below already joins) so a first-time
  // booking gets a real default instead of always blank.
  hsnNo: string | null;
  // 2026-09-12 — NEW: item_categories.harmonized_tariff_number (the
  // customs classification code, e.g. "5705.00.20.30" — distinct from the
  // domestic hsnNo above, e.g. "57050039"; the real CSB-V invoice PDF
  // prints both as separate columns). Used for FedEx's Electronic Trade
  // Documents feature (see fedex-ship.ts's shipmentSpecialServices/
  // harmonizedCode comments) — FedEx's commodity-level harmonizedCode
  // field needs this, not hsnNo. Null when the order's Item Category has
  // no code set in Admin.
  harmonizedTariffNumber: string | null;
  skuLabel: string | null;
  // 2026-09-10 — "goods description order me already hai to booking page
  // par kyu nahi aa rahi": the Create Shipment form's "Goods Description"
  // box (customs commodity description) was defaulting from skuLabel
  // (orders.sku_label — a raw SKU CODE, e.g. "TS-RED-M", not a description;
  // the order form itself labels that field "SKU" with placeholder "SKU
  // code"), which is frequently blank (optional field) or unreadable to a
  // courier/customs officer either way. The order's actual item
  // description lives on item_categories.name (the "Item Category"
  // dropdown at order entry — e.g. "Cotton T-Shirt", "Jute Bag") — composed
  // here with size_label when present (e.g. "Cotton T-Shirt, Size M") as a
  // real customs-appropriate description. Falls back to skuLabel alone if
  // the category name is somehow missing, same as before. Still a plain
  // editable input on the form — this only fixes the DEFAULT.
  goodsDescription: string | null;
  qty: number;
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
  shippingWeightKg: number | null;
  orderValueInr: number | null;
  // 2026-09-11 — "booking me jo value aa rahi hai vo order se aa rahi hai
  // jabki invoice ka apna alag formula hai" bug report: the Declared/
  // Customs Value field on the booking form was defaulting straight from
  // orderValueInr (the order's FULL value, in INR) into a field whose
  // Currency Code defaults to USD — wrong currency AND wrong amount,
  // since the CSB-V invoice this app auto-generates right after booking
  // declares only ~60% of the order's own-currency value (see
  // value-breakdown.ts's formula). declaredValueDefault/declaredValueCurrency
  // below are computed with that EXACT SAME formula so what gets booked
  // with the courier always matches what the invoice will actually
  // declare. null when the store/order data needed to compute it is
  // missing — the form then falls back to the old orderValueInr behavior
  // (see create-shipment-form.tsx) rather than showing a blank/wrong field.
  declaredValueDefault: number | null;
  declaredValueCurrency: string | null;
  alreadyBooked: Partial<Record<Courier, boolean>>;
  // EGS-integration round (2026-09-04) — set only when this lookup came
  // from Pending Orders' "Combine & Book" (see pending-orders.tsx): the
  // OTHER order ids in the same ref_no_base buyer-batch, so the booking
  // form can pass them straight through as the hidden "combined_order_ids"
  // field every create*Booking action reads (applyCombinedSiblingShipments
  // above). orderValueInr above is already the BATCH SUM in that case —
  // see the combined-totals block below. Package weight/dims still default
  // from the PRIMARY order only (lengthCm/widthCm/heightCm/shippingWeightKg
  // below — orders.weight_kg etc, or dispatch_invoices when a prior booking
  // set it, see 2026-09-09 comment on those fields) — combining siblings
  // into one physical package doesn't sum their individual pre-booking
  // estimates, since the whole point of Combine & Book is one AWB covering
  // a differently-shaped combined parcel; the employee still confirms/edits
  // the actual combined-package weight/measurements before submitting.
  combinedOrderIds: string[];
  combinedRefNos: string[];
  // 2026-09-10 — "buyer ki tax id agr aati hai to vo kaha add hoyegi": the
  // order's own VAT/EORI/IOSS number (orders.vat_number/eori_number/
  // ioss_number — see the 2026-08-11 comment on orders' schema for why
  // there are 3 separate fields instead of one; legacy orders.tax_id as a
  // last resort for pre-2026-08-11 orders). Whichever one is set on this
  // order — a shipment normally only needs the one relevant to its
  // destination. Shown as an optional field on the booking form; FedEx
  // wiring for this is new and unconfirmed against a real account (see
  // fedex-ship.ts's own standing disclaimer) — leave blank if unsure.
  buyerTaxId: string | null;
};

export type CourierBookingLookupState = { error: string | null; order: CourierBookingLookupOrder | null };

export async function lookupOrderForCourierBooking(
  _prev: CourierBookingLookupState,
  formData: FormData
): Promise<CourierBookingLookupState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const refNo = str(formData, "ref_no");
  if (!refNo) return { error: "Enter a Ref No. first.", order: null };
  const combinedIdsRaw = str(formData, "combined_order_ids");
  const combinedOrderIds = combinedIdsRaw ? Array.from(new Set(combinedIdsRaw.split(",").map((s) => s.trim()).filter(Boolean))) : [];

  const { data: orders, error: orderError } = await supabase
    .from("orders")
    .select(
      // 2026-09-10: added size_label + item_categories(name) — see
      // goodsDescription below on CourierBookingLookupOrder for why. Also
      // added vat_number/eori_number/ioss_number/tax_id — see buyerTaxId.
      // 2026-09-11: added store_id/order_value_original/order_currency —
      // see declaredValueDefault below.
      // 2026-09-12: item_categories(name) -> item_categories(name, hsn_code,
      // harmonized_tariff_number) — see hsnNo/harmonizedTariffNumber on
      // CourierBookingLookupOrder for why.
      "id, ref_no, store_id, buyer_name_address, contact_no, email_id, sku_label, size_label, qty, order_value_inr, order_value_original, order_currency, buyer_country, buyer_address1, buyer_address2, buyer_address3, buyer_city, buyer_state, buyer_postal_code, destination_country, weight_kg, length_cm, width_cm, height_cm, item_categories(name, hsn_code, harmonized_tariff_number), vat_number, eori_number, ioss_number, tax_id"
    )
    .eq("ref_no", refNo)
    .in("company_id", employee.companyIds);

  if (orderError) return { error: `Lookup failed: ${orderError.message}`, order: null };
  if (!orders || orders.length === 0) return { error: "No order found with this Ref No.", order: null };
  if (orders.length > 1) return { error: "Ambiguous — more than one order matched this Ref No.", order: null };
  const order = orders[0];

  const [{ data: dispatch }, { data: existing }, { data: siblings }, { data: store }] = await Promise.all([
    supabase
      .from("dispatch_invoices")
      .select("buyer_name, buyer_mail, buyer_contact, buyer_country, hsn_no, length_cm, width_cm, height_cm, shipping_weight_kg")
      .eq("order_id", order.id)
      .maybeSingle(),
    supabase.from("courier_shipments").select("courier, status").eq("order_id", order.id),
    combinedOrderIds.length > 0
      ? supabase
          .from("orders")
          .select("id, ref_no, order_value_inr, order_value_original, order_currency")
          .in("id", combinedOrderIds)
          .in("company_id", employee.companyIds)
      : Promise.resolve({
          data: [] as { id: string; ref_no: string; order_value_inr: number | null; order_value_original: number | null; order_currency: string | null }[],
        }),
    // 2026-09-11 — needed for declaredValueDefault below (computeValueBreakdown
    // takes the store's own marketplace % via its name — see value-breakdown.ts).
    supabase.from("stores").select("name").eq("id", order.store_id).maybeSingle(),
  ]);

  const alreadyBooked: Partial<Record<Courier, boolean>> = {};
  for (const row of existing ?? []) {
    if (row.status === "created") alreadyBooked[row.courier as Courier] = true;
  }

  // Combined orderValueInr = this order's own value + every sibling's —
  // the courier is being told the customs/declared value of the WHOLE
  // physical package (one AWB covering the whole buyer-batch), not just
  // the primary order's line.
  const siblingRows = (siblings ?? []).filter((s) => s.id !== order.id);
  const combinedValue = siblingRows.reduce((sum, s) => sum + (s.order_value_inr ?? 0), order.order_value_inr ?? 0);

  // 2026-09-11 — the SAME formula generateInvoiceCore uses for a CSB-V
  // invoice (see value-breakdown.ts): sum order_value_original (the
  // order's OWN currency) across the whole batch, then apply the
  // marketplace %. Requires every order in the batch to share one
  // currency, same validation generateInvoiceCore itself enforces — if
  // they don't (rare), this is left null and the form falls back to the
  // old orderValueInr behavior rather than showing a number that doesn't
  // actually mean anything.
  const currenciesMatch = siblingRows.every((s) => s.order_currency === order.order_currency);
  const declaredValueCurrency = currenciesMatch ? order.order_currency : null;
  let declaredValueDefault: number | null = null;
  if (currenciesMatch && store?.name) {
    const combinedValueOriginal = siblingRows.reduce((sum, s) => sum + Number(s.order_value_original || 0), Number(order.order_value_original || 0));
    declaredValueDefault = computeValueBreakdown(combinedValueOriginal, store.name).invoiceValueUsd;
  }

  // 2026-09-10 — self-healing fallback for exactly the bug report that
  // prompted this: an order entered by pasting the buyer's FULL address
  // (name + street + city + state + zip + country) into the single
  // Address Line 1 box instead of splitting it across the structured
  // fields, leaving City/State/Postcode blank. That's what made a real
  // FedEx booking fail with "Recipient state and postal code mismatch" —
  // City/State/Postcode came through to FedEx as empty strings. Rather
  // than requiring every such order to be manually re-edited first (see
  // orders/order-edit-form.tsx's new "Split Address" button for that
  // manual path), this booking-time lookup ALSO tries the same parser
  // automatically whenever City/State/Postcode are all still blank and
  // Address Line 1 looks like it's carrying a full address — so the
  // Create Shipment screen's defaults come up correct the first time this
  // order is booked, with zero action required on the order itself. Only
  // ever used as a DEFAULT (see create-shipment-form.tsx) — still a plain
  // editable input, never silently submitted without a look. An order
  // that already has real City/State/Postcode on file is never touched by
  // this (structuredAddressMissing guards that).
  const structuredAddressMissing = !order.buyer_city && !order.buyer_state && !order.buyer_postal_code;
  const parsedFallback =
    structuredAddressMissing && order.buyer_address1 && looksLikeFullAddress(order.buyer_address1)
      ? parseFullAddress(order.buyer_address1)
      : null;

  // Same embedded-relation shape Supabase returns elsewhere in this app
  // for item_categories(name) (see documents/actions.ts's
  // lookupOrderForPurchaseBill) — object for most PostgREST versions,
  // array on some, so both are handled.
  const category = order.item_categories as unknown as
    | { name: string; hsn_code: string | null; harmonized_tariff_number: string | null }
    | { name: string; hsn_code: string | null; harmonized_tariff_number: string | null }[]
    | null;
  const categoryRow = Array.isArray(category) ? category[0] ?? null : category;
  const categoryName = categoryRow?.name ?? null;
  const goodsDescription = categoryName
    ? order.size_label
      ? `${categoryName}, Size ${order.size_label}`
      : categoryName
    : order.sku_label;

  // 2026-09-10 — "buyer ka naam bhi nahi aara automatic addresh se": the
  // buyerName default above (dispatch?.buyer_name) is ONLY ever populated
  // post-dispatch (see the 2026-08-11 comment in invoices/actions.ts on the
  // exact same gap for email/phone — dispatch is a LATER step than courier
  // booking, so for most orders being booked for the first time,
  // dispatch_invoices simply doesn't exist yet and this was always null).
  // orders.buyer_name_address (relabeled to plain "Buyer Name" on the order
  // form since the 2026-09-08 follow-up — see order-form.tsx) now holds a
  // clean single name for any order entered after that change, so it's a
  // safe fallback EXCEPT for older orders where this column still holds the
  // full old-style "name + address" blob (see buyerNameAddress's own
  // comment above for why that must never feed the Name input directly).
  // looksLikeFullAddress distinguishes the two: a clean name has no
  // street-shaped content and returns false, so only genuinely name-only
  // text ever reaches buyerName here.
  const buyerNameFallback =
    order.buyer_name_address && !looksLikeFullAddress(order.buyer_name_address) ? order.buyer_name_address.trim() || null : null;

  const buyerTaxId = order.vat_number || order.eori_number || order.ioss_number || order.tax_id || null;

  return {
    error: null,
    order: {
      id: order.id,
      refNo: order.ref_no,
      // dispatch_invoices.buyer_name wins when a real dispatch exists
      // (re-booking an already-dispatched order); buyerNameFallback (see
      // above) covers the far more common pre-dispatch case.
      buyerName: dispatch?.buyer_name ?? buyerNameFallback,
      buyerNameAddress: order.buyer_name_address,
      buyerMail: dispatch?.buyer_mail ?? order.email_id,
      buyerContact: dispatch?.buyer_contact ?? order.contact_no,
      // Was dispatch-only (always null pre-dispatch, same root gap as
      // buyerName above — see comment there) — orders.buyer_country is
      // captured at order-entry time and is now used as the fallback, same
      // pattern as the other buyer_* fields.
      buyerCountry: dispatch?.buyer_country ?? order.buyer_country ?? null,
      buyerAddress1: parsedFallback ? parsedFallback.address1 || order.buyer_address1 : order.buyer_address1,
      buyerAddress2: parsedFallback && parsedFallback.address2 ? parsedFallback.address2 : order.buyer_address2,
      buyerAddress3: order.buyer_address3,
      buyerCity: parsedFallback && parsedFallback.city ? parsedFallback.city : order.buyer_city,
      buyerState: parsedFallback && parsedFallback.state ? parsedFallback.state : order.buyer_state,
      buyerPostalCode: parsedFallback && parsedFallback.postalCode ? parsedFallback.postalCode : order.buyer_postal_code,
      buyerDestinationCountry: order.destination_country ?? (parsedFallback && parsedFallback.country ? parsedFallback.country : null),
      hsnNo: dispatch?.hsn_no ?? categoryRow?.hsn_code ?? null,
      harmonizedTariffNumber: categoryRow?.harmonized_tariff_number ?? null,
      skuLabel: order.sku_label,
      goodsDescription,
      qty: order.qty,
      // 2026-09-09: dispatch_invoices (post-dispatch, resynced from a real
      // order_packages row once a shipment/AWB exists) still wins when
      // present — an order being re-booked already has real data. For an
      // order that's never been booked with anyone, dispatch_invoices has
      // no row at all, so this now falls back to orders.weight_kg/length_cm/
      // width_cm/height_cm — the new pre-booking estimate, filled in
      // individually or via Pending Orders' bulk-select editor
      // (bulkUpdateOrderWeightDims, pending-orders-actions.ts) — instead of
      // always defaulting blank. See db/2026-09-09-order-weight-dims-
      // bulk.sql for why this couldn't just reuse dispatch_invoices itself.
      lengthCm: dispatch?.length_cm ?? order.length_cm ?? null,
      widthCm: dispatch?.width_cm ?? order.width_cm ?? null,
      heightCm: dispatch?.height_cm ?? order.height_cm ?? null,
      shippingWeightKg: dispatch?.shipping_weight_kg ?? order.weight_kg ?? null,
      orderValueInr: siblingRows.length > 0 ? combinedValue : order.order_value_inr,
      declaredValueDefault,
      declaredValueCurrency,
      alreadyBooked,
      combinedOrderIds: siblingRows.map((s) => s.id),
      combinedRefNos: siblingRows.map((s) => s.ref_no),
      buyerTaxId,
    },
  };
}

// -----------------------------------------------------------------------
// Shared "ship from" profile — one per company, reused by all 5 couriers.
// -----------------------------------------------------------------------
export type ShipperProfileState = { error: string | null; success: boolean };

export async function saveCourierShipperProfile(_prev: ShipperProfileState, formData: FormData): Promise<ShipperProfileState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const required = ["contact_name", "company_name", "phone", "email", "address1", "city", "state", "postcode"];
  for (const key of required) {
    if (!str(formData, key)) return { error: `${key.replace("_", " ")} is required.`, success: false };
  }

  const { error } = await supabase.from("courier_shipper_profiles").upsert(
    {
      company_id: employee.currentCompanyId,
      contact_name: str(formData, "contact_name"),
      company_name: str(formData, "company_name"),
      phone: str(formData, "phone"),
      email: str(formData, "email"),
      address1: str(formData, "address1"),
      address2: strOrNull(formData, "address2"),
      city: str(formData, "city"),
      state: str(formData, "state"),
      postcode: str(formData, "postcode"),
      country_code: str(formData, "country_code") || "IN",
      tax_id: strOrNull(formData, "tax_id"),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "company_id" }
  );

  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/courier-booking");
  return { error: null, success: true };
}

// 2026-09-17 — "delete ka option" on the shipper profile view card.
// Clears the whole row for this company (the form above rebuilds it from
// scratch); re-checks the capability server-side like every action here.
export async function deleteCourierShipperProfile(): Promise<ShipperProfileState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();
  const { error } = await supabase.from("courier_shipper_profiles").delete().eq("company_id", employee.currentCompanyId);
  if (error) return { error: error.message, success: false };
  revalidatePath("/dashboard/courier-booking");
  return { error: null, success: true };
}

// -----------------------------------------------------------------------
// Shared plumbing every create* action below uses.
// -----------------------------------------------------------------------
async function getNextShipmentNo(supabase: ServiceClient, orderId: string): Promise<number> {
  const { data } = await supabase.from("order_shipments").select("shipment_no").eq("order_id", orderId).order("shipment_no", { ascending: false }).limit(1);
  return (data?.[0]?.shipment_no ?? 0) + 1;
}

async function logAttempt(
  supabase: ServiceClient,
  args: {
    courier: Courier;
    orderId: string;
    orderShipmentId?: string | null;
    serviceCode?: string | null;
    ddpDdu?: "DDP" | "DDU" | null;
    status: "created" | "failed";
    awbNo?: string | null;
    // 2026-10-26 — the forwarder/aggregator's own number for the same parcel
    // (see db/2026-10-26-order-shipment-forwarding-no.sql). Only pass it when
    // the courier's response actually carries a second number.
    forwardingNo?: string | null;
    labelUrl?: string | null;
    bookedAmt?: number | null;
    bookedCurrency?: string | null;
    bookedAmountSource?: "api" | "rate_card_estimate" | null;
    requestPayload?: unknown;
    responsePayload?: unknown;
    errorMessage?: string | null;
    createdBy: string;
  }
): Promise<string | null> {
  const { data } = await tolerateMissingColumn(
    {
      courier: args.courier,
      order_id: args.orderId,
      order_shipment_id: args.orderShipmentId ?? null,
      service_code: args.serviceCode ?? null,
      ddp_ddu: args.ddpDdu ?? null,
      status: args.status,
      awb_no: args.awbNo ?? null,
      forwarding_no: args.forwardingNo ?? null,
      label_url: args.labelUrl ?? null,
      booked_amt: args.bookedAmt ?? null,
      booked_currency: args.bookedCurrency ?? null,
      booked_amount_source: args.bookedAmountSource ?? null,
      request_payload: (args.requestPayload ?? null) as never,
      response_payload: (args.responsePayload ?? null) as never,
      error_message: args.errorMessage ?? null,
      created_by: args.createdBy,
    },
    "forwarding_no",
    (payload) => supabase.from("courier_shipments").upsert(payload, { onConflict: "order_id,courier" }).select("id").single()
  );
  return data?.id ?? null;
}

// 2026-09-12 — "VOLUMETRIC WEIGHT KO NIKALNE KE LIYE... L×W×H/5000". This
// was never actually computed anywhere — order_packages.volumetric_weight
// was left null on every booking (see writeOrderShipmentFromBooking below),
// which is why the Shipment Detail page's "Volumetric Weight" field always
// showed "—". 5000 is the standard international air-freight cm/kg
// volumetric divisor (matches the formula the user specified exactly).
// Rounded to 2 decimals like every other weight/amount figure in this app.
function computeVolumetricWeightKg(dimsCm: { length: number; width: number; height: number }): number | null {
  if (!(dimsCm.length > 0) || !(dimsCm.width > 0) || !(dimsCm.height > 0)) return null;
  return Math.round(((dimsCm.length * dimsCm.width * dimsCm.height) / 5000) * 100) / 100;
}

// Writes order_shipments (+ order_packages, weight/dims) for a successful
// booking and resyncs the order-level summary — identical shape to
// Shipglobal's own createShipglobalShipment (see that file's comment on
// why it always targets shipment_no 1; this instead picks the NEXT free
// shipment_no, since a unified multi-courier flow could plausibly book a
// second courier for a second package on the same order later).
async function writeOrderShipmentFromBooking(
  supabase: ServiceClient,
  args: {
    orderId: string;
    courierLabel: string;
    awbNo: string;
    // Optional second number — only the aggregator-style couriers have one.
    forwardingNo?: string | null;
    employeeId: string;
    weightKg: number;
    dimsCm: { length: number; width: number; height: number };
    bookedAmt: number | null;
    bookedCurrency: string | null;
    bookedAmountSource: "api" | "rate_card_estimate" | null;
  }
): Promise<string | null> {
  const shipmentNo = await getNextShipmentNo(supabase, args.orderId);
  const { data: shipment } = await tolerateMissingColumn(
    {
      order_id: args.orderId,
      shipment_no: shipmentNo,
      awb_no: args.awbNo,
      ...(args.forwardingNo ? { forwarding_no: args.forwardingNo } : {}),
      courier_name: args.courierLabel,
      last_update_date: new Date().toISOString().slice(0, 10),
      created_by_employee_id: args.employeeId,
      booked_freight_amt: args.bookedAmt,
      booked_currency: args.bookedCurrency,
      booked_amount_source: args.bookedAmountSource,
    },
    "forwarding_no",
    (payload) => supabase.from("order_shipments").upsert(payload, { onConflict: "order_id,shipment_no" }).select("id").single()
  );

  if (!shipment) return null;

  await supabase.from("order_packages").upsert(
    {
      order_shipment_id: shipment.id,
      package_no: 1,
      length_cm: args.dimsCm.length,
      width_cm: args.dimsCm.width,
      height_cm: args.dimsCm.height,
      weight_kg: args.weightKg,
      volumetric_weight: computeVolumetricWeightKg(args.dimsCm),
    },
    { onConflict: "order_shipment_id,package_no" }
  );

  await resyncDispatchSummary(supabase, args.orderId);
  await supabase.from("orders").update({ shipment_status: "Shipped" }).eq("id", args.orderId);
  return shipment.id;
}

// -----------------------------------------------------------------------
// Auto-invoice on booking (2026-09-04) — "auto-generate the sales invoice
// automatically when a shipment is booked", the one remaining piece of the
// booking-flow redesign flagged in BRAIN.md §30 item 4. Reuses
// generateInvoiceCore() from invoices/actions.ts exactly (CSB-V only, its
// existing auto-derivation/numbering/dispatch-marking logic untouched) —
// this function is ONLY the decision of whether/how to call it from here.
//
// SCOPE, deliberately narrow per the decided round:
// - Real API bookings only (the 6 create*Booking functions below), never
//   manual-booking-actions.ts's createManualBooking — that file is not
//   imported or touched by this change at all.
// - CSB-V only — CSB-IV's value breakdown is manual-only by design
//   (generateInvoiceCore's own header comment), so it can never be a safe
//   auto-generation default.
// - International bookings only. Delhivery and Shiprocket are domestic-only
//   (see their own booking functions' header comments — no DDP/DDU
//   incoterm, recipient country hardcoded/defaulted to India) — a domestic
//   shipment is not an export/customs shipment, so `ddpDdu == null` is used
//   as the signal to skip these two couriers entirely, not just a missing-
//   field workaround.
// - Never for a Combine-booking batch, primary order included. The only
//   signal available here for "is this booking part of a Combine batch" is
//   whether the same "combined_order_ids" hidden field
//   applyCombinedSiblingShipments() below reads is non-empty — when it is,
//   this call is skipped entirely for the primary order too (never just for
//   the siblings), exactly as scoped: a shared-AWB, multi-order batch would
//   need its own multi-order invoice batching decision (which orders group
//   together, whose company/store, etc.) that was NOT decided this round —
//   skipping is the safe choice over guessing at that shape.
// - Idempotent: generateInvoiceCore() itself rejects any order that already
//   has orders.invoice_id set ("already used in an invoice") before it ever
//   reserves an invoice number — that existing check IS the idempotency
//   guard here, not a separate mechanism.
// - Never blocks or fails the booking. Every failure path below only
//   console.error()s and returns — the booking's own try/catch (which wraps
//   the call site in each create*Booking function) never sees this as an
//   exception, so a booking that succeeded stays reported as a success even
//   if invoice generation errors (e.g. missing store/company invoice
//   prefix, a numbering RPC failure).
async function maybeAutoGenerateCsbVInvoiceForBooking(
  supabase: ServiceClient,
  employee: AuthedEmployee,
  args: {
    // 2026-09-11: was a single orderId with an early-return whenever this
    // booking was a Combine & Book batch (formData's combined_order_ids
    // set) — "1/2 2/2 ya ek se jyada ka invoice booking karne par nahi
    // banta" bug report: a combined shipment NEVER got a CSB-V invoice at
    // all. Now takes every order id this ONE physical shipment covers (see
    // resolveCombinedOrderIds) and always generates ONE invoice spanning
    // all of them — matching how the manual Invoice Generation screen
    // already batches multiple orders into one invoice.
    orderIds: string[];
    courierLabel: string;
    awbNo: string;
    weightKg: number;
    dimsCm: { length: number; width: number; height: number };
    ddpDdu: "DDP" | "DDU" | null;
    // 2026-09-11: set only by resolveFedexLabelReferences (FedEx only,
    // today) — when the caller already reserved the real Invoice No /
    // Master Invoice No / Department Reference No BEFORE booking (so they
    // could be printed on the courier's own label), pass those exact same
    // numbers through here so the sales_invoices row this creates carries
    // the IDENTICAL numbers, never a second independently-reserved set.
    // Left undefined for every other courier, which reserves its own fresh
    // numbers inside generateInvoiceCore exactly as before this round.
    reservedReferenceNumbers?: { invoiceNo: string; masterInvoiceNo: string; departmentReferenceNo: string | null } | null;
    // 2026-09-13 — the real booking context (shipper/recipient/values), used
    // ONLY by the FedEx ETD upload path (createFedexBooking) so the freshly
    // generated CSB-V invoice can be rendered to PDF and attached to the AWB
    // electronically (UPLOAD_OWN) — "ye invoice jo ban raha hai vo upload
    // hona chahiye fedex system par, vo jo pahle ban raha vo nahi". Other
    // couriers omit it entirely; uploadCsbVInvoiceToFedex is only called
    // from the FedEx flow.
    etdUpload?: {
      credentials: Awaited<ReturnType<typeof resolveCourierCredentials>>;
      originCountryCode: string;
      destinationCountryCode: string;
      originLocationCode: string | null;
      destinationLocationCode: string | null;
      shipmentDate: string;
    } | null;
    // 2026-09-13 — "YAHI INVOICE FEDEX UPS ARAMEX JISKO BHI JAYEGA YAHI
    // JAYEGA": which courier's document-upload endpoint receives the PDF.
    // Defaults to fedex so the existing FedEx call site is untouched; UPS/
    // Aramex/DHL now pass their own key and the helper routes through the
    // same uploadCsbVInvoiceToFedex switch below.
    etdCourier?: "fedex" | "ups" | "aramex" | "dhl";
  }
): Promise<string | null> {
  if (!args.ddpDdu) return null; // domestic (Delhivery/Shiprocket) — not an export shipment, no CSB invoice applies.

  try {
    const result = await generateInvoiceCore(employee, supabase, {
      orderIds: args.orderIds,
      shipmentTerm: args.ddpDdu, // "DDP" | "DDU" — matches dutyPayableByForShipmentTerm()'s .includes() check exactly.
      csbType: "CSB-V",
      courierCompany: args.courierLabel,
      // Left null, same as every field below with a comment to that effect
      // — generateInvoiceCore auto-pulls each of these from the order row
      // itself when not explicitly supplied (its own established "never
      // overwrite an explicit value with a blank auto-pull" behavior),
      // which is exactly what should happen here too: this call has no
      // buyer-address/VAT/EORI/IOSS override of its own, only what the
      // booking form itself captured (AWB + package dims/weight below).
      destinationCountry: null,
      iossNumber: null,
      weightKg: args.weightKg,
      lengthCm: args.dimsCm.length,
      widthCm: args.dimsCm.width,
      heightCm: args.dimsCm.height,
      remark: "Auto-generated on courier booking.",
      buyerNameAddressOverride: null,
      invoiceDate: new Date().toISOString().slice(0, 10),
      awbNo: args.awbNo,
      vesselFlightNo: null,
      portOfDischarge: null,
      marksAndNos: null,
      // 2026-09-11: was hardcoded 1 — wrong for a combined shipment, which
      // is N physical packages under one AWB ("1/2, 2/2 ..." the way FedEx
      // itself labels them — confirmed against a real FedEx test label).
      noOfPackages: args.orderIds.length,
      buyerEmail: null,
      buyerPhone: null,
      otherThanConsignee: null,
      vatNumber: null,
      eoriNumber: null,
      // CSB-IV-only fields — irrelevant for CSB-V, generateInvoiceCore
      // ignores these entirely when csbType is CSB-V.
      manualInvoiceValueUsd: null,
      manualItemCostTotal: null,
      manualInsuranceTotal: null,
      manualFreightTotal: null,
      brokerName: null,
      brokerTel: null,
      brokerContact: null,
      reservedReferenceNumbers: args.reservedReferenceNumbers ?? null,
    });
    if (result.error) {
      console.error(`[auto-invoice] booking for order(s) ${args.orderIds.join(", ")} succeeded, but CSB-V auto-invoice generation failed: ${result.error}`);
      return null;
    }
    const invoiceId = result.invoice?.id ?? null;
    // 2026-09-13 — with the ETD payload present, attach the invoice we JUST
    // created to the real AWB via FedEx's post-shipment upload (UPLOAD_OWN,
    // now the default electronicInvoiceType). This is THE fix for "ye
    // invoice jo ban raha hai vo upload hona chahiye fedex system par, vo jo
    // pahle ban raha vo nahi": what reaches FedEx is this app's real CSB-V
    // customs invoice (the exact document printed from /dashboard/invoices),
    // not the old simplified fedex-invoice-pdf lookalike. Failures here only
    // log — the booking and the invoice both already exist.
    if (args.etdUpload && invoiceId && args.awbNo) {
      try {
        const dataUri = await uploadCsbVInvoiceToFedex(supabase, {
          invoiceId,
          trackingNumber: args.awbNo,
          companyId: employee.currentCompanyId,
          orderId: args.orderIds[0] ?? null,
          raisedByEmployeeId: employee.id,
          raisedByName: employee.name,
          credentials: args.etdUpload.credentials,
          originCountryCode: args.etdUpload.originCountryCode,
          destinationCountryCode: args.etdUpload.destinationCountryCode,
          originLocationCode: args.etdUpload.originLocationCode,
          destinationLocationCode: args.etdUpload.destinationLocationCode,
          shipmentDate: args.etdUpload.shipmentDate,
          courier: args.etdCourier ?? "fedex",
        });
        // Returned straight through: the FedEx caller surfaces it as the
        // booking response's invoiceUrl so the UI can review/download the
        // exact document that went to FedEx.
        return dataUri;
      } catch (uploadErr) {
        await logEntryError(supabase, {
          companyId: employee.currentCompanyId,
          source: "courier_api",
          reason: `FedEx booked (AWB ${args.awbNo}) but the CSB-V invoice upload threw an error: ${uploadErr instanceof Error ? uploadErr.message : String(uploadErr)}`,
          referenceType: "order",
          referenceId: args.orderIds[0] ?? null,
          raisedByEmployeeId: employee.id,
          raisedByName: employee.name,
        });
      }
    }
    return invoiceId;
  } catch (err) {
    // Belt-and-braces — generateInvoiceCore returns errors rather than
    // throwing, but this must never let ANY failure shape here roll back or
    // block an already-successful booking.
    console.error(`[auto-invoice] booking for order(s) ${args.orderIds.join(", ")} succeeded, but CSB-V auto-invoice generation threw:`, err);
    return null;
  }
}

// 2026-09-13 — fetches the CSB-V invoice row + its order/company/store
// context (the exact same rows /dashboard/invoices/[id]/page.tsx renders
// on screen), renders them through csb-v-invoice-pdf.tsx (the PDF twin of
// invoice-view.tsx's print layout) and uploads that PDF to FedEx against
// the AWB. Exported for the preview action? No — internal to booking flows;
// exported only so the FedEx create action's types resolve cleanly.
async function uploadCsbVInvoiceToFedex(
  supabase: ServiceClient,
  args: {
    invoiceId: string;
    trackingNumber: string;
    companyId: string;
    orderId: string | null;
    raisedByEmployeeId: string;
    raisedByName: string;
    credentials: Awaited<ReturnType<typeof resolveCourierCredentials>>;
    originCountryCode: string;
    destinationCountryCode: string;
    originLocationCode: string | null;
    destinationLocationCode: string | null;
    shipmentDate: string;
    // 2026-09-13 — which courier's upload endpoint the rendered PDF goes
    // to (default fedex). Only FedEx has a CONFIRMED post-shipment document
    // upload API in this codebase today (uploadFedexPostShipmentInvoice);
    // the others log the same "booked but not attached" error entry so the
    // invoice is still uploaded manually on their portal — same fallback
    // behavior the FedEx path had before its upload API was confirmed.
    courier?: "fedex" | "ups" | "aramex" | "dhl";
  }
): Promise<string | null> {
  // Returns the uploaded PDF's data: URI (null when the upload failed) so
  // the booking response can hand the exact document back to the UI.
  // Same fetches the invoice page performs (see its page.tsx) so the PDF
  // matches the on-screen document line for line.
  const [{ data: inv }, { data: invOrders }, { data: invCats }] = await Promise.all([
    supabase.from("sales_invoices").select("*").eq("id", args.invoiceId).single(),
    supabase
      .from("orders")
      .select("id, ref_no, ref_no_base, sku_label, size_label, qty, item_category_id, order_value_original, order_currency, colour")
      .eq("invoice_id", args.invoiceId),
    supabase.from("item_categories").select("id, name, hsn_code, harmonized_tariff_number"),
  ]);
  if (!inv) {
    await logEntryError(supabase, {
      companyId: args.companyId,
      source: "courier_api",
      reason: `FedEx booked (AWB ${args.trackingNumber}) but the CSB-V invoice row could not be loaded for the ETD upload — upload it manually on FedEx's site.`,
      referenceType: "order",
      referenceId: args.orderId,
      raisedByEmployeeId: args.raisedByEmployeeId,
      raisedByName: args.raisedByName,
    });
    return null;
  }
  const [{ data: invCompany }, { data: invProfile }, { data: invStore }] = await Promise.all([
    supabase.from("companies").select("name").eq("id", inv.company_id).single(),
    supabase
      .from("company_profiles")
      .select("address, phone, whatsapp, email, iec, gstin, ad_code, bank_name, account_no, ifsc_code")
      .eq("company_id", inv.company_id)
      .maybeSingle(),
    supabase.from("stores").select("name").eq("id", inv.store_id).single(),
  ]);
  // 2026-09-13 — "company ke logo ke sath isi formate me": the on-screen
  // invoice prints companies.logo_url next to the company name, so the PDF
  // FedEx receives carries the same logo. Remote image fetch here (server
  // context, no browser) routed through the existing SSRF guard
  // (safeExternalFetch — same helper the order-photo proxy uses), then
  // NORMALIZED through sharp to a small PNG data: URI — same convention as
  // order-whatsapp-image/route.ts. Whatever the browser can render, sharp
  // (libvips) can rasterize — PNG/JPEG/WebP/AVIF/GIF and even SVG (the
  // screen invoice's <img> renders SVGs too, and the just-proven pipeline
  // converts one fine) — and react-pdf only reliably embeds PNG/JPEG, so
  // re-encoding here is what makes "screen pe logo dikhta hai par PDF me
  // nahi" impossible. data: URIs (some companies paste the logo itself as
  // one) skip the network entirely and go straight through the same sharp
  // step. Size capped (5 MB fetch, 144px render) so a huge original can't
  // blow up the PDF or the serverless memory. Any failure (dead URL,
  // redirect-only host, undecodable bytes) just skips the logo — cosmetic,
  // never fails the upload.
  let logoDataUri: string | null = null;
  const { data: logoCompany } = await supabase.from("companies").select("logo_url").eq("id", inv.company_id).single();
  const logoUrl = logoCompany?.logo_url?.trim() || null;
  if (logoUrl) {
    try {
      let raw: Buffer | null = null;
      if (logoUrl.startsWith("data:image/")) {
        // Pasted as an inline data: URL — decode straight to bytes (same
        // 5 MB cap), no network involved.
        const b64 = logoUrl.slice(logoUrl.indexOf(",") + 1);
        raw = Buffer.from(b64, "base64");
      } else {
        // Follow up to 3 redirects manually — every hop is re-validated by
        // safeExternalFetch (private-address check runs per hop), so the
        // SSRF guard's guarantee is unchanged. Redirecting logo hosts are
        // common (CDNs) and the screen <img> follows them invisibly, which
        // is exactly the "dikh raha hai screen par, PDF me nahi" trap.
        let currentUrl = logoUrl;
        for (let hop = 0; hop < 3; hop++) {
          const fetched = await safeExternalFetch(currentUrl);
          if (fetched.ok) {
            raw = Buffer.from(await fetched.response.arrayBuffer());
            break;
          }
          if (fetched.location) {
            currentUrl = new URL(fetched.location, currentUrl).toString();
            continue;
          }
          break;
        }
      }
      if (raw && raw.length > 0 && raw.length <= 5 * 1024 * 1024) {
        const png = await sharp(raw)
          .resize(144, 144, { fit: "inside", withoutEnlargement: true })
          .png()
          .toBuffer();
        logoDataUri = `data:image/png;base64,${png.toString("base64")}`;
      }
    } catch {
      // Logo is cosmetic — never let it fail the upload.
    }
  }
  const catMap = new Map((invCats ?? []).map((c) => [c.id, c]));
  const pdfItems: CsbVPdfItem[] = (invOrders ?? []).map((o) => ({
    ref_no: o.ref_no,
    ref_no_base: o.ref_no_base,
    sku_label: o.sku_label,
    size_label: o.size_label,
    qty: o.qty,
    colour: o.colour,
    category_name: catMap.get(o.item_category_id)?.name ?? "",
    hsn_code: catMap.get(o.item_category_id)?.hsn_code ?? "",
    harmonized_tariff_number: catMap.get(o.item_category_id)?.harmonized_tariff_number ?? "",
    order_value_original: o.order_value_original,
    order_currency: o.order_currency,
  }));
  const pdfMeta: CsbVPdfMeta = {
    logoDataUri,
    companyName: invCompany?.name ?? "",
    companyAddress: invProfile?.address ?? null,
    companyPhone: invProfile?.phone ?? null,
    companyWhatsapp: invProfile?.whatsapp ?? null,
    companyEmail: invProfile?.email ?? null,
    gstin: invProfile?.gstin ?? null,
    iec: invProfile?.iec ?? null,
    adCode: invProfile?.ad_code ?? null,
    bankName: invProfile?.bank_name ?? null,
    accountNo: invProfile?.account_no ?? null,
    ifscCode: invProfile?.ifsc_code ?? null,
    storeName: invStore?.name ?? "",
  };
  const pdfBuffer = await renderCsbVInvoicePdf(inv as unknown as CsbVPdfInvoice, pdfItems, pdfMeta);
  // 2026-09-13 — "YAHI INVOICE FEDEX UPS ARAMEX JISKO BHI JAYEGA YAHI
  // JAYEGA": the same rendered CSB-V routes to whichever courier booked
  // the shipment. FedEx has the confirmed ETDPostshipment endpoint; UPS/
  // Aramex/DHL currently have no confirmed upload API in this codebase, so
  // the PDF renders identically and the failure path below tells the
  // employee to attach it on that courier's portal (with the Error Log
  // entry keeping a permanent record either way).
  const courier = args.courier ?? "fedex";
  if (courier !== "fedex") {
    await logEntryError(supabase, {
      companyId: args.companyId,
      source: "courier_api",
      reason: `${courier.toUpperCase()} booked (AWB ${args.trackingNumber}) and the CSB-V invoice ${inv.invoice_no} was generated — but this courier has no automatic document upload yet. Upload it manually on ${courier.toUpperCase()}'s portal (the PDF is on the invoice page).`,
      referenceType: "order",
      referenceId: args.orderId,
      raisedByEmployeeId: args.raisedByEmployeeId,
      raisedByName: args.raisedByName,
    });
    return `data:application/pdf;base64,${pdfBuffer.toString("base64")}`;
  }
  const uploadResult = await uploadFedexPostShipmentInvoice(
    {
      trackingNumber: args.trackingNumber,
      shipmentDate: args.shipmentDate,
      originCountryCode: args.originCountryCode,
      destinationCountryCode: args.destinationCountryCode,
      // 2026-09-12 (correction #4) — "strongly recommended" by FedEx to
      // avoid customs delays; best-effort from whatever createFedexShipment
      // could extract off the real Create Shipment response (see
      // fedex-ship.ts). Omitted from the upload request when null.
      originLocationCode: args.originLocationCode,
      destinationLocationCode: args.destinationLocationCode,
      pdfBuffer,
      fileName: `csb-v-invoice-${args.trackingNumber}.pdf`,
    },
    args.credentials
  );
  if (!uploadResult.ok) {
    await logEntryError(supabase, {
      companyId: args.companyId,
      source: "courier_api",
      reason: `FedEx booked (AWB ${args.trackingNumber}) but the CSB-V invoice failed to attach: ${uploadResult.error}`,
      referenceType: "order",
      referenceId: args.orderId,
      raisedByEmployeeId: args.raisedByEmployeeId,
      raisedByName: args.raisedByName,
    });
  }
  return `data:application/pdf;base64,${pdfBuffer.toString("base64")}`;
}

// 2026-09-11 — FedEx-only (see fedex-ship.ts's header comment on the real
// test label this was built from): reserves the REAL Invoice No / Master
// Invoice No / Department Reference No BEFORE calling FedEx's Ship API,
// so they can be printed on the label itself (FedEx's PO:/INV:/DEPT:
// reference lines) instead of only existing after the fact, when the
// CSB-V invoice normally auto-generates. Graceful on any failure (e.g. the
// store's invoice prefix was never set in Admin) — returns null rather
// than blocking the booking; the label just prints without INV:/DEPT: in
// that case; exactly as it did before this round.
async function resolveFedexLabelReferences(
  supabase: ServiceClient,
  args: { orderIds: string[]; ddpDdu: FedexDdpDdu | null; invoiceDate: string }
): Promise<{ invoiceNo: string; masterInvoiceNo: string; departmentReferenceNo: string | null } | null> {
  if (!args.ddpDdu || args.orderIds.length === 0) return null;
  const { data: primaryOrder } = await supabase.from("orders").select("company_id, store_id").eq("id", args.orderIds[0]).maybeSingle();
  if (!primaryOrder) return null;
  const reserved = await reserveCsbVReferenceNumbers(supabase, {
    companyId: primaryOrder.company_id,
    storeId: primaryOrder.store_id,
    invoiceDate: args.invoiceDate,
    csbType: "CSB-V",
    shipmentTerm: args.ddpDdu,
    courierCompany: "FedEx",
  });
  if (reserved.error || !reserved.result) {
    console.error(`[fedex-label-references] could not reserve invoice/department reference numbers: ${reserved.error}`);
    return null;
  }
  return reserved.result;
}

// -----------------------------------------------------------------------
// Combine booking (EGS-integration round, 2026-09-04) — "Show Orders
// Combine" from the Pending Orders staging tab: same buyer-batch
// (company_id, store_id, ref_no_base) as the Invoice Generation module
// already groups by (see invoices/actions.ts's own batch-grouping
// comment) booked as ONE physical shipment / ONE AWB, instead of one
// booking per order row.
//
// NO NEW SCHEMA NEEDED for this — courier_shipments already has
// UNIQUE(order_id, courier), so every sibling order in the batch just
// gets its OWN courier_shipments + order_shipments row, all sharing the
// SAME awb_no/label_url/response_payload from the single real courier API
// call the primary order's create*Booking already made above. This is
// exactly how tracking/detail/reporting already expect data to look (one
// row per order, keyed by order_id) — nothing downstream needs to know
// "combined" is a special case, it just sees N orders that happen to
// share an AWB, the same way freight_bill_awb_assignments already lets
// multiple AWBs share one freight_bill_id.
//
// pending-orders.tsx submits sibling order ids as a hidden comma-joined
// "combined_order_ids" field (never including the primary order_id
// itself) alongside the normal booking form fields — see that file.
async function applyCombinedSiblingShipments(
  supabase: ServiceClient,
  args: {
    formData: FormData;
    primaryOrderId: string;
    courier: Courier;
    courierLabel: string;
    awbNo: string;
    forwardingNo?: string | null;
    labelUrl: string | null;
    employeeId: string;
    weightKg: number;
    dimsCm: { length: number; width: number; height: number };
    bookedAmt: number | null;
    bookedCurrency: string | null;
    bookedAmountSource: "api" | "rate_card_estimate" | null;
    serviceCode: string | null;
    ddpDdu: "DDP" | "DDU" | null;
    responsePayload: unknown;
  }
): Promise<void> {
  const raw = str(args.formData, "combined_order_ids");
  if (!raw) return;
  const siblingOrderIds = Array.from(new Set(raw.split(",").map((s) => s.trim()).filter((s) => s && s !== args.primaryOrderId)));
  if (siblingOrderIds.length === 0) return;

  for (const siblingOrderId of siblingOrderIds) {
    const siblingShipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId: siblingOrderId,
      courierLabel: args.courierLabel,
      awbNo: args.awbNo,
      forwardingNo: args.forwardingNo ?? null,
      employeeId: args.employeeId,
      weightKg: args.weightKg,
      dimsCm: args.dimsCm,
      bookedAmt: args.bookedAmt,
      bookedCurrency: args.bookedCurrency,
      bookedAmountSource: args.bookedAmountSource,
    });
    await logAttempt(supabase, {
      courier: args.courier,
      orderId: siblingOrderId,
      orderShipmentId: siblingShipmentId,
      serviceCode: args.serviceCode,
      ddpDdu: args.ddpDdu,
      status: "created",
      awbNo: args.awbNo,
      forwardingNo: args.forwardingNo ?? null,
      labelUrl: args.labelUrl,
      bookedAmt: args.bookedAmt,
      bookedCurrency: args.bookedCurrency,
      bookedAmountSource: args.bookedAmountSource,
      responsePayload: args.responsePayload,
      createdBy: args.employeeId,
    });
  }
}

export type CourierBookingCreateState = {
  error: string | null;
  success: boolean;
  trackingNo: string | null;
  bookedAmt: number | null;
  bookedCurrency: string | null;
  bookedAmountSource: "api" | "rate_card_estimate" | null;
  // Only ever populated for the 4 couriers whose booking response includes
  // a label directly (FedEx/UPS/Aramex/DHL) — Delhivery/Shiprocket always
  // return null here, since those 2 need the separate on-demand
  // label-actions.ts flow after the shipment already exists (see that
  // file's header comment). ResultBanner in create-shipment-form.tsx shows
  // a download link only when this is non-null.
  labelUrl: string | null;
  // 2026-09-12 — populated ONLY for FedEx's "I will upload my own invoice"
  // option, once booking succeeds: a data:application/pdf;base64,... URI of
  // the exact invoice PDF that was uploaded to FedEx (now with the real
  // AWB/tracking number printed on it — see fedex-invoice-pdf.tsx's
  // trackingNumber field). Every other courier/option leaves this null.
  // ResultBanner shows a "Download invoice" link only when this is
  // non-null, same pattern as labelUrl above.
  invoiceUrl: string | null;
};

const CREATE_INITIAL: CourierBookingCreateState = {
  error: null,
  success: false,
  trackingNo: null,
  bookedAmt: null,
  bookedCurrency: null,
  bookedAmountSource: null,
  labelUrl: null,
  invoiceUrl: null,
};

async function resolveShipperProfile(supabase: ServiceClient, companyId: string) {
  const { data } = await supabase.from("courier_shipper_profiles").select("*").eq("company_id", companyId).maybeSingle();
  return data;
}

// 2026-09-11 — corrects an earlier assumption. A real FedEx test label
// (PO-A707, uploaded by the user) plus the matching CSB-V invoice PDF
// showed company_profiles.ad_code is stored as "<code>/<IFSC>" (real
// value: "0304993/PUNB0614300" — verified via a read-only DB check). The
// user explicitly asked for "sirf code" (only the code) on the label, so
// this splits on "/" and keeps just the first segment. Returns null (and
// the caller omits the field entirely) when the company has no AD code
// set or it's blank after trimming — same "never send present-but-empty"
// pattern used for the other optional FedEx reference fields.
async function resolveFedexAdCode(supabase: ServiceClient, companyId: string): Promise<string | null> {
  const { data } = await supabase.from("company_profiles").select("ad_code").eq("company_id", companyId).maybeSingle();
  const raw = data?.ad_code?.trim();
  if (!raw) return null;
  const codeOnly = raw.split("/")[0]?.trim();
  return codeOnly || null;
}

// 2026-09-12 — for the "I will upload my own invoice" ETD option's PDF
// (fedex-invoice-pdf.tsx): the header block on a real commercial invoice
// carries the exporter's IEC/GSTIN alongside the Bank AD Code above — same
// company_profiles row, so this is one extra query rather than reusing
// resolveFedexAdCode's narrower one (which only ever selected ad_code).
async function resolveCompanyCustomsProfile(
  supabase: ServiceClient,
  companyId: string
): Promise<{ iec: string | null; gstin: string | null; adCode: string | null }> {
  const { data } = await supabase.from("company_profiles").select("iec, gstin, ad_code").eq("company_id", companyId).maybeSingle();
  const rawAdCode = data?.ad_code?.trim();
  return {
    iec: data?.iec?.trim() || null,
    gstin: data?.gstin?.trim() || null,
    adCode: rawAdCode ? rawAdCode.split("/")[0]?.trim() || null : null,
  };
}

// 2026-09-12 — "preview the invoice before booking" (explicit user request:
// let them mark it correct and confirm before the real FedEx booking +
// label happen). Called directly from create-shipment-form.tsx (a plain
// async function call with a FormData snapshot of the fedex <form>, NOT a
// useActionState-wired submit — this must NOT book anything, just render
// the same PDF createFedexBooking's "Upload own invoice" branch would
// produce, using whatever the employee has typed into the form so far.
//
// Deliberately does NOT call resolveFedexLabelReferences (the Invoice No./
// Master Invoice No. reservation createFedexBooking calls below) — that
// function actually RESERVES real, company-wise-sequential serial numbers
// (see reserveCsbVReferenceNumbers) in the database. Doing that just for a
// preview the employee might cancel or re-edit would burn a real invoice
// number for nothing. Instead this shows the same fallback the real flow
// already uses when that reservation isn't available (poNo, i.e. the
// order's own ref_no) and marks the whole PDF "DRAFT" (see
// fedex-invoice-pdf.tsx's draft field) so nobody mistakes a preview's
// placeholder invoice number for the real one that ends up on the actual
// uploaded invoice.
export async function previewFedexInvoicePdf(formData: FormData): Promise<{ error: string | null; dataUri: string | null }> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const shipper = await resolveShipperProfile(supabase, employee.currentCompanyId);
  if (!shipper) return { error: "No shipper profile set up for this company yet — fill in the shipper profile section above first.", dataUri: null };

  const recipientCountry = resolveRecipientCountryCode(formData);
  if ("error" in recipientCountry) return { error: recipientCountry.error, dataUri: null };

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const currencyCode = str(formData, "currency_code") || "USD";
  const ddpDdu = (strOrNull(formData, "ddp_ddu") as FedexDdpDdu | null) ?? null;
  const poNo = str(formData, "ref_no");
  const customsValue = numOrNull(formData, "customs_value");
  const customsProfile = await resolveCompanyCustomsProfile(supabase, employee.currentCompanyId);

  try {
    const pdfBuffer = await renderFedexInvoicePdf({
      invoiceNo: poNo || "DRAFT",
      masterInvoiceNo: null,
      invoiceDate: new Date().toISOString().slice(0, 10),
      shipmentPurpose: (strOrNull(formData, "shipment_purpose") as FedexShipInput["shipmentPurpose"]) ?? null,
      incoterm: ddpDdu ?? "DDU",
      trackingNumber: null,
      draft: true,
      shipper: {
        companyName: shipper.company_name,
        contactName: shipper.contact_name,
        address1: shipper.address1,
        address2: shipper.address2,
        city: shipper.city,
        state: shipper.state,
        postalCode: shipper.postcode,
        countryCode: shipper.country_code,
        phone: shipper.phone,
        iec: customsProfile.iec,
        gstin: customsProfile.gstin,
        adCode: customsProfile.adCode,
      },
      recipient: {
        companyName: strOrNull(formData, "recipient_company"),
        contactName: str(formData, "recipient_name"),
        address1: str(formData, "recipient_address1"),
        address2: strOrNull(formData, "recipient_address2"),
        city: str(formData, "recipient_city"),
        state: strOrNull(formData, "recipient_state") ? stateCodeFor(str(formData, "recipient_state"), recipientCountry.code) : null,
        postalCode: str(formData, "recipient_postcode"),
        countryCode: recipientCountry.code,
        phone: str(formData, "recipient_phone"),
      },
      item: {
        description: strOrNull(formData, "goods_description") || "General merchandise",
        hsCode: null,
        harmonizedTariffNumber: strOrNull(formData, "harmonized_tariff_number"),
        qty: 1,
        unitValue: customsValue ?? 0,
        totalValue: customsValue ?? 0,
        currency: currencyCode,
      },
      weightKg,
      dimsCm: dims,
    });
    return { error: null, dataUri: `data:application/pdf;base64,${pdfBuffer.toString("base64")}` };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Could not generate the invoice preview.", dataUri: null };
  }
}

// -----------------------------------------------------------------------
// FedEx
// -----------------------------------------------------------------------
export async function createFedexBooking(_prev: CourierBookingCreateState, formData: FormData): Promise<CourierBookingCreateState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  if (!orderId) return { ...CREATE_INITIAL, error: "Missing order — look it up again." };
  const companyCheckFedex = await assertOrdersInEmployeeCompanies(supabase, resolveCombinedOrderIds(formData, orderId), employee.companyIds);
  if (!companyCheckFedex.ok) return { ...CREATE_INITIAL, error: companyCheckFedex.error };
  // 2026-09-17 — "dropdown se company select karte hi automatically sabhi
  // cheezein company profile ke hisab se ho jaye": the account number is
  // the company's OWN saved value (Account Setup), with the form field as
  // a visible override. Never the reverse — a mistyped/pasted number in
  // the form was exactly how the *****1514 mismatch got booked repeatedly.
  const savedFedex = await resolveCourierCredentials(supabase, employee.currentCompanyId, "fedex");
  const accountNumber = str(formData, "fedex_account_number").trim() || (savedFedex.account_number ?? "").replace(/\D/g, "");
  if (!accountNumber) return { ...CREATE_INITIAL, error: "FedEx Account Number is required — save it once in Courier Ops → Account Setup → FedEx and it will fill automatically hereafter." };

  const shipper = await resolveShipperProfile(supabase, employee.currentCompanyId);
  if (!shipper) return { ...CREATE_INITIAL, error: "No shipper profile set up for this company yet — fill in the shipper profile section above first." };

  const recipientCountry = resolveRecipientCountryCode(formData);
  if ("error" in recipientCountry) {
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason: recipientCountry.error,
      referenceType: "order",
      referenceId: orderId,
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { ...CREATE_INITIAL, error: recipientCountry.error };
  }

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const currencyCode = str(formData, "currency_code") || "USD";
  const zoneLabel = strOrNull(formData, "zone_label");
  const ddpDdu = (strOrNull(formData, "ddp_ddu") as FedexDdpDdu | null) ?? null;
  const poNo = str(formData, "ref_no");
  const combinedOrderIds = resolveCombinedOrderIds(formData, orderId);
  const invoiceDate = new Date().toISOString().slice(0, 10);
  // 2026-09-11 — reserve the REAL Invoice No/Master Invoice No/Dept Ref No
  // BEFORE calling FedEx, so they can be printed on the label itself (see
  // resolveFedexLabelReferences's header comment). null when domestic, or
  // when reservation failed for any reason (booking still proceeds).
  const fedexReferences = await resolveFedexLabelReferences(supabase, { orderIds: combinedOrderIds, ddpDdu, invoiceDate });
  // 2026-09-11 — company-wise Bank AD Code (see resolveFedexAdCode above).
  const adCode = await resolveFedexAdCode(supabase, employee.currentCompanyId);
  // 2026-09-13 — this action no longer queries resolveCompanyCustomsProfile:
  // the UPLOAD_OWN ETD upload renders the real CSB-V invoice, which pulls
  // its own company profile inside uploadCsbVInvoiceToFedex, instead of the
  // old fedex-invoice-pdf header the query here used to feed.

  const input = {
    serviceType: str(formData, "service_code") || "INTERNATIONAL_PRIORITY",
    packagingType: "YOUR_PACKAGING",
    ddpDdu,
    shipper: {
      accountNumber,
      contactName: shipper.contact_name,
      companyName: shipper.company_name,
      phone: shipper.phone,
      address1: shipper.address1,
      address2: shipper.address2,
      city: shipper.city,
      state: shipper.state,
      postalCode: shipper.postcode,
      countryCode: shipper.country_code,
    },
    recipient: {
      contactName: str(formData, "recipient_name"),
      companyName: strOrNull(formData, "recipient_company"),
      phone: str(formData, "recipient_phone"),
      // 2026-09-10: both new, optional — see SharedShipmentFields' Phone
      // Ext and Buyer Tax ID inputs (create-shipment-form.tsx) for why.
      phoneExtension: strOrNull(formData, "recipient_phone_ext"),
      taxId: strOrNull(formData, "recipient_tax_id"),
      address1: str(formData, "recipient_address1"),
      address2: strOrNull(formData, "recipient_address2"),
      city: str(formData, "recipient_city"),
      // 2026-09-12 — same real-bug shape as recipientCountry.code above
      // ("Recipient state and postal code mismatch"): orders.buyer_state is
      // free text (e.g. "California"), but FedEx needs the strict 2-letter/
      // short code for US/India/Canada/Mexico specifically (see
      // stateCodeFor's header comment in postal-lookup.ts — built from
      // FedEx's own official state/province reference tables). Every other
      // country's state is passed through unchanged, same as before.
      state: strOrNull(formData, "recipient_state") ? stateCodeFor(str(formData, "recipient_state"), recipientCountry.code) : null,
      postalCode: str(formData, "recipient_postcode"),
      countryCode: recipientCountry.code,
    },
    packageWeightKg: weightKg,
    packageDimsCm: dims,
    currencyCode,
    customsValue: numOrNull(formData, "customs_value"),
    commodityDescription: strOrNull(formData, "goods_description"),
    // 2026-09-12 — see fedex-ship.ts's FedexShipInput.shipmentPurpose
    // header comment (mapping not yet confirmed against a real account).
    shipmentPurpose: (strOrNull(formData, "shipment_purpose") as FedexShipInput["shipmentPurpose"]) ?? null,
    // 2026-09-12 — Electronic Trade Documents. See fedex-ship.ts's
    // FedexShipInput.electronicInvoiceType header comment for scope
    // (commercial/proforma both build+transmit via FedEx electronically;
    // "none" falls back to the old paper-invoice behavior).
    electronicInvoiceType: (strOrNull(formData, "electronic_invoice_type") as FedexShipInput["electronicInvoiceType"]) ?? null,
    harmonizedTariffNumber: strOrNull(formData, "harmonized_tariff_number"),
    // 2026-09-11 — was a single referenceNo (-> FedEx's REF: line only).
    // Built from a real FedEx test label the user uploaded, showing 3 more
    // blank printed lines (PO:/INV:/DEPT:) — see fedex-ship.ts's header
    // comment for the full mapping.
    //
    // 2026-09-11 (correction, same day) — a SECOND real test label
    // (PO-A707) plus its matching CSB-V invoice PDF showed the first pass
    // had REF:/PO: wrong: both were sent as the order's own ref_no
    // (poNo). The user corrected this directly, pointing at the real
    // invoice's own "Master Invoice No.: NYM-26-27-009" and
    // "Bank AD Code: 0304993" lines — REF: should carry the Master
    // Invoice No (company-wise serial number, same one the auto-generated
    // CSB-V invoice carries — reserved up front by
    // resolveFedexLabelReferences so it's available before FedEx is
    // called), and PO: should carry the Bank AD Code (company_profiles.ad_code,
    // code portion only — see resolveFedexAdCode above). The order's own
    // ref_no (poNo) is kept only as a fallback for customerRef so REF:
    // is never blank if the Master Invoice No reservation failed (e.g. a
    // domestic shipment, or the store's invoice prefix isn't set up) —
    // it no longer has a dedicated slot on the label now that both its
    // previous homes are reassigned.
    references: {
      customerRef: fedexReferences?.masterInvoiceNo ?? poNo,
      poNumber: adCode,
      invoiceNumber: fedexReferences?.invoiceNo ?? null,
      departmentNumber: fedexReferences?.departmentReferenceNo ?? null,
    },
  };

  try {
    const credentials = await resolveCourierCredentials(supabase, employee.currentCompanyId, "fedex");
    const result = await createFedexShipment(input, credentials);
    let bookedAmt = result.bookedAmt;
    let bookedCurrency = result.bookedCurrency;
    let bookedSource: "api" | "rate_card_estimate" | null = bookedAmt != null ? "api" : null;
    if (bookedAmt == null && zoneLabel) {
      const est = await estimateBookedAmountFromRateCard(supabase, employee.currentCompanyId, "FedEx", zoneLabel, weightKg);
      if (est) {
        bookedAmt = est.amt;
        bookedCurrency = est.currency;
        bookedSource = "rate_card_estimate";
      }
    }

    if (!result.trackingNo) {
      await logAttempt(supabase, { courier: "fedex", orderId, serviceCode: input.serviceType, ddpDdu: input.ddpDdu, status: "failed", responsePayload: result.raw, errorMessage: "No tracking number in response.", createdBy: employee.id });
      return { ...CREATE_INITIAL, error: "FedEx accepted the request but returned no tracking number — see the attempt log." };
    }

    const shipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId,
      courierLabel: "FedEx",
      awbNo: result.trackingNo,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
    });

    await logAttempt(supabase, {
      courier: "fedex",
      orderId,
      orderShipmentId: shipmentId,
      serviceCode: input.serviceType,
      ddpDdu: input.ddpDdu,
      status: "created",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      responsePayload: result.raw,
      createdBy: employee.id,
    });

    // 2026-09-13 — the uploaded invoice PDF's data: URI, handed back to the
    // UI alongside labelUrl so the employee can review/download the exact
    // document that went to FedEx — see
    // CourierBookingCreateState.invoiceUrl's header comment.
    let invoiceDataUri: string | null = null;

    // 2026-09-13 — "ye invoice jo ban raha hai vo upload hona chahiye fedex
    // system par, vo jo pahle ban raha vo nahi": with UPLOAD_OWN selected,
    // the ETD payload is passed down so the upload happens INSIDE
    // maybeAutoGenerateCsbVInvoiceForBooking — straight after it creates the
    // real CSB-V invoice (generateInvoiceCore) — and what gets attached to
    // the AWB is the app's own final CSB-V customs invoice (the exact
    // document printed from /dashboard/invoices), not the old simplified
    // fedex-invoice-pdf lookalike. The helper returns the uploaded PDF's
    // data: URI (null unless the upload succeeded). Still a post-shipment
    // upload (see fedex-documents.ts) and still failure-isolated: a failure
    // never fails the already-successful booking. FedEx-built
    // commercial/proforma ETD options pass null and never trigger this
    // app-side upload.
    const etdUpload =
      input.electronicInvoiceType === "UPLOAD_OWN" && result.shipmentDate
        ? {
            credentials,
            originCountryCode: input.shipper.countryCode,
            destinationCountryCode: recipientCountry.code,
            originLocationCode: result.originLocationCode,
            destinationLocationCode: result.destinationLocationCode,
            shipmentDate: result.shipmentDate,
          }
        : null;
    const autoInvoiceResult = await maybeAutoGenerateCsbVInvoiceForBooking(supabase, employee, {
      orderIds: combinedOrderIds,
      courierLabel: "FedEx",
      awbNo: result.trackingNo,
      weightKg,
      dimsCm: dims,
      ddpDdu: input.ddpDdu,
      reservedReferenceNumbers: fedexReferences,
      etdUpload,
    });
    // Only meaningful when the ETD upload path ran (the helper's return is
    // then the PDF data: URI; otherwise it returns the invoice id, which
    // the UI's invoiceUrl must never receive).
    invoiceDataUri = etdUpload ? autoInvoiceResult : null;

    await notifyCompanion(supabase, {
      employeeId: employee.id,
      eventType: "shipment_booked",
      message: `Shipment booked with FedEx — AWB ${result.trackingNo}`,
    });

    await applyCombinedSiblingShipments(supabase, {
      formData,
      primaryOrderId: orderId,
      courier: "fedex",
      courierLabel: "FedEx",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl ?? null,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      serviceCode: input.serviceType,
      ddpDdu: input.ddpDdu,
      responsePayload: result.raw,
    });

    revalidatePath("/dashboard/courier-booking");
    revalidatePath("/dashboard/orders");
    return { error: null, success: true, trackingNo: result.trackingNo, bookedAmt, bookedCurrency, bookedAmountSource: bookedSource, labelUrl: result.labelUrl ?? null, invoiceUrl: invoiceDataUri };
  } catch (err) {
    const message = withEtdNotEnabledHint(withAddressErrorHint(err instanceof Error ? err.message : String(err), formData));
    await logAttempt(supabase, { courier: "fedex", orderId, serviceCode: input.serviceType, ddpDdu: input.ddpDdu, status: "failed", errorMessage: message, createdBy: employee.id });
    await logEntryError(supabase, { companyId: employee.currentCompanyId, source: "courier_api", reason: `FedEx booking failed: ${message}`, referenceType: "order", referenceId: orderId, raisedByEmployeeId: employee.id, raisedByName: employee.name });
    return { ...CREATE_INITIAL, error: message };
  }
}

// -----------------------------------------------------------------------
// UPS
// -----------------------------------------------------------------------
export async function createUpsBooking(_prev: CourierBookingCreateState, formData: FormData): Promise<CourierBookingCreateState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  if (!orderId) return { ...CREATE_INITIAL, error: "Missing order — look it up again." };
  const companyCheckUps = await assertOrdersInEmployeeCompanies(supabase, resolveCombinedOrderIds(formData, orderId), employee.companyIds);
  if (!companyCheckUps.ok) return { ...CREATE_INITIAL, error: companyCheckUps.error };
  const savedUps = await resolveCourierCredentials(supabase, employee.currentCompanyId, "ups");
  const shipperNumber = str(formData, "ups_shipper_number").trim() || (savedUps.shipper_number ?? "");
  if (!shipperNumber) return { ...CREATE_INITIAL, error: "UPS Shipper Number is required — save it once in Courier Ops → Account Setup → UPS and it will fill automatically hereafter." };

  const shipper = await resolveShipperProfile(supabase, employee.currentCompanyId);
  if (!shipper) return { ...CREATE_INITIAL, error: "No shipper profile set up for this company yet — fill in the shipper profile section above first." };

  const recipientCountry = resolveRecipientCountryCode(formData);
  if ("error" in recipientCountry) {
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason: recipientCountry.error,
      referenceType: "order",
      referenceId: orderId,
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { ...CREATE_INITIAL, error: recipientCountry.error };
  }

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const currencyCode = str(formData, "currency_code") || "USD";
  const zoneLabel = strOrNull(formData, "zone_label");

  const input = {
    serviceCode: str(formData, "service_code") || "07",
    ddpDdu: (strOrNull(formData, "ddp_ddu") as UpsDdpDdu | null) ?? null,
    shipperNumber,
    shipper: {
      name: shipper.company_name,
      attentionName: shipper.contact_name,
      phone: shipper.phone,
      address1: shipper.address1,
      address2: shipper.address2,
      city: shipper.city,
      state: shipper.state,
      postalCode: shipper.postcode,
      countryCode: shipper.country_code,
    },
    recipient: {
      name: str(formData, "recipient_name"),
      attentionName: str(formData, "recipient_name"),
      phone: str(formData, "recipient_phone"),
      address1: str(formData, "recipient_address1"),
      address2: strOrNull(formData, "recipient_address2"),
      city: str(formData, "recipient_city"),
      state: strOrNull(formData, "recipient_state"),
      postalCode: str(formData, "recipient_postcode"),
      countryCode: recipientCountry.code,
    },
    packageWeightKg: weightKg,
    packageDimsCm: dims,
    currencyCode,
    customsValue: numOrNull(formData, "customs_value"),
    commodityDescription: strOrNull(formData, "goods_description"),
    referenceNo: str(formData, "ref_no"),
  };

  try {
    const credentials = await resolveCourierCredentials(supabase, employee.currentCompanyId, "ups");
    const result = await createUpsShipment(input, credentials);
    let bookedAmt = result.bookedAmt;
    let bookedCurrency = result.bookedCurrency;
    let bookedSource: "api" | "rate_card_estimate" | null = bookedAmt != null ? "api" : null;
    if (bookedAmt == null && zoneLabel) {
      const est = await estimateBookedAmountFromRateCard(supabase, employee.currentCompanyId, "UPS", zoneLabel, weightKg);
      if (est) {
        bookedAmt = est.amt;
        bookedCurrency = est.currency;
        bookedSource = "rate_card_estimate";
      }
    }

    if (!result.trackingNo) {
      await logAttempt(supabase, { courier: "ups", orderId, serviceCode: input.serviceCode, ddpDdu: input.ddpDdu, status: "failed", responsePayload: result.raw, errorMessage: "No tracking number in response.", createdBy: employee.id });
      return { ...CREATE_INITIAL, error: "UPS accepted the request but returned no tracking number — see the attempt log." };
    }

    const shipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId,
      courierLabel: "UPS",
      awbNo: result.trackingNo,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
    });

    await logAttempt(supabase, {
      courier: "ups",
      orderId,
      orderShipmentId: shipmentId,
      serviceCode: input.serviceCode,
      ddpDdu: input.ddpDdu,
      status: "created",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      responsePayload: result.raw,
      createdBy: employee.id,
    });

    await maybeAutoGenerateCsbVInvoiceForBooking(supabase, employee, {
      orderIds: resolveCombinedOrderIds(formData, orderId),
      courierLabel: "UPS",
      awbNo: result.trackingNo,
      weightKg,
      dimsCm: dims,
      ddpDdu: input.ddpDdu,
      // 2026-09-13 — "YAHI INVOICE FEDEX UPS ARAMEX JISKO BHI JAYEGA YAHI
      // JAYEGA": the auto-generated CSB-V now also renders + routes for
      // UPS (same helper the FedEx path uses; the helper's courier switch
      // logs a manual-attach reminder for non-FedEx carriers until their
      // upload APIs are confirmed). UPS's API returns no explicit shipment
      // date, so today is the honest value.
      etdUpload: input.ddpDdu
        ? {
            credentials,
            originCountryCode: input.shipper.countryCode,
            destinationCountryCode: recipientCountry.code,
            originLocationCode: null,
            destinationLocationCode: null,
            shipmentDate: new Date().toISOString().slice(0, 10),
          }
        : null,
      etdCourier: "ups",
    });

    await notifyCompanion(supabase, {
      employeeId: employee.id,
      eventType: "shipment_booked",
      message: `Shipment booked with UPS — AWB ${result.trackingNo}`,
    });

    await applyCombinedSiblingShipments(supabase, {
      formData,
      primaryOrderId: orderId,
      courier: "ups",
      courierLabel: "UPS",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl ?? null,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      serviceCode: input.serviceCode,
      ddpDdu: input.ddpDdu,
      responsePayload: result.raw,
    });

    revalidatePath("/dashboard/courier-booking");
    revalidatePath("/dashboard/orders");
    return { error: null, success: true, trackingNo: result.trackingNo, bookedAmt, bookedCurrency, bookedAmountSource: bookedSource, labelUrl: result.labelUrl ?? null, invoiceUrl: null };
  } catch (err) {
    const message = withAddressErrorHint(err instanceof Error ? err.message : String(err), formData);
    await logAttempt(supabase, { courier: "ups", orderId, serviceCode: input.serviceCode, ddpDdu: input.ddpDdu, status: "failed", errorMessage: message, createdBy: employee.id });
    await logEntryError(supabase, { companyId: employee.currentCompanyId, source: "courier_api", reason: `UPS booking failed: ${message}`, referenceType: "order", referenceId: orderId, raisedByEmployeeId: employee.id, raisedByName: employee.name });
    return { ...CREATE_INITIAL, error: message };
  }
}

// -----------------------------------------------------------------------
// Aramex
// -----------------------------------------------------------------------
export async function createAramexBooking(_prev: CourierBookingCreateState, formData: FormData): Promise<CourierBookingCreateState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  if (!orderId) return { ...CREATE_INITIAL, error: "Missing order — look it up again." };
  const companyCheckAramex = await assertOrdersInEmployeeCompanies(supabase, resolveCombinedOrderIds(formData, orderId), employee.companyIds);
  if (!companyCheckAramex.ok) return { ...CREATE_INITIAL, error: companyCheckAramex.error };
  const savedAramex = await resolveCourierCredentials(supabase, employee.currentCompanyId, "aramex");
  const accountNumber = str(formData, "aramex_account_number").trim() || (savedAramex.account_number ?? "");
  if (!accountNumber) return { ...CREATE_INITIAL, error: "Aramex Account Number is required — save it once in Courier Ops → Account Setup → Aramex and it will fill automatically hereafter." };

  const shipper = await resolveShipperProfile(supabase, employee.currentCompanyId);
  if (!shipper) return { ...CREATE_INITIAL, error: "No shipper profile set up for this company yet — fill in the shipper profile section above first." };

  const recipientCountry = resolveRecipientCountryCode(formData);
  if ("error" in recipientCountry) {
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason: recipientCountry.error,
      referenceType: "order",
      referenceId: orderId,
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { ...CREATE_INITIAL, error: recipientCountry.error };
  }

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const currencyCode = str(formData, "currency_code") || "USD";
  const zoneLabel = strOrNull(formData, "zone_label");
  const ddpDdu = (str(formData, "ddp_ddu") as AramexDdpDdu) || "DDU";

  const input = {
    productGroup: (str(formData, "product_group") || "EXP") as "EXP" | "DOM",
    productType: str(formData, "service_code") || "PPX",
    ddpDdu,
    shipper: {
      accountNumber,
      contactName: shipper.contact_name,
      companyName: shipper.company_name,
      phone: shipper.phone,
      email: shipper.email,
      address1: shipper.address1,
      address2: shipper.address2,
      city: shipper.city,
      stateOrProvince: shipper.state,
      postCode: shipper.postcode,
      countryCode: shipper.country_code,
    },
    consignee: {
      contactName: str(formData, "recipient_name"),
      companyName: strOrNull(formData, "recipient_company"),
      phone: str(formData, "recipient_phone"),
      email: strOrNull(formData, "recipient_email"),
      address1: str(formData, "recipient_address1"),
      address2: strOrNull(formData, "recipient_address2"),
      city: str(formData, "recipient_city"),
      stateOrProvince: strOrNull(formData, "recipient_state"),
      postCode: str(formData, "recipient_postcode"),
      countryCode: recipientCountry.code,
    },
    packageWeightKg: weightKg,
    packageDimsCm: dims,
    numberOfPieces: num(formData, "number_of_pieces") || 1,
    currencyCode,
    customsValue: numOrNull(formData, "customs_value"),
    goodsDescription: str(formData, "goods_description") || "General merchandise",
    goodsOriginCountry: shipper.country_code,
    referenceNo: str(formData, "ref_no"),
  };

  try {
    const credentials = await resolveCourierCredentials(supabase, employee.currentCompanyId, "aramex");
    const result = await createAramexShipment(input, credentials);
    // Aramex's own create response never carries pricing (see
    // aramex-shipping.ts header comment) — always falls back to the rate
    // card here, not conditionally.
    let bookedAmt: number | null = null;
    let bookedCurrency: string | null = null;
    let bookedSource: "api" | "rate_card_estimate" | null = null;
    if (zoneLabel) {
      const est = await estimateBookedAmountFromRateCard(supabase, employee.currentCompanyId, "Aramex", zoneLabel, weightKg);
      if (est) {
        bookedAmt = est.amt;
        bookedCurrency = est.currency;
        bookedSource = "rate_card_estimate";
      }
    }

    if (!result.trackingNo) {
      await logAttempt(supabase, { courier: "aramex", orderId, serviceCode: input.productType, ddpDdu, status: "failed", responsePayload: result.raw, errorMessage: "No tracking number in response.", createdBy: employee.id });
      return { ...CREATE_INITIAL, error: "Aramex accepted the request but returned no tracking number — see the attempt log." };
    }

    const shipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId,
      courierLabel: "Aramex",
      awbNo: result.trackingNo,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
    });

    await logAttempt(supabase, {
      courier: "aramex",
      orderId,
      orderShipmentId: shipmentId,
      serviceCode: input.productType,
      ddpDdu,
      status: "created",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      responsePayload: result.raw,
      createdBy: employee.id,
    });

    await maybeAutoGenerateCsbVInvoiceForBooking(supabase, employee, {
      orderIds: resolveCombinedOrderIds(formData, orderId),
      courierLabel: "Aramex",
      awbNo: result.trackingNo,
      weightKg,
      dimsCm: dims,
      ddpDdu,
      // 2026-09-13 — same CSB-V ETD routing as UPS above (courier: aramex).
      etdUpload: ddpDdu
        ? {
            credentials,
            originCountryCode: shipper.country_code,
            destinationCountryCode: recipientCountry.code,
            originLocationCode: null,
            destinationLocationCode: null,
            shipmentDate: new Date().toISOString().slice(0, 10),
          }
        : null,
      etdCourier: "aramex",
    });

    await notifyCompanion(supabase, {
      employeeId: employee.id,
      eventType: "shipment_booked",
      message: `Shipment booked with Aramex — AWB ${result.trackingNo}`,
    });

    await applyCombinedSiblingShipments(supabase, {
      formData,
      primaryOrderId: orderId,
      courier: "aramex",
      courierLabel: "Aramex",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl ?? null,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      serviceCode: input.productType,
      ddpDdu,
      responsePayload: result.raw,
    });

    revalidatePath("/dashboard/courier-booking");
    revalidatePath("/dashboard/orders");
    return { error: null, success: true, trackingNo: result.trackingNo, bookedAmt, bookedCurrency, bookedAmountSource: bookedSource, labelUrl: result.labelUrl ?? null, invoiceUrl: null };
  } catch (err) {
    const message = withAddressErrorHint(err instanceof Error ? err.message : String(err), formData);
    await logAttempt(supabase, { courier: "aramex", orderId, serviceCode: input.productType, ddpDdu, status: "failed", errorMessage: message, createdBy: employee.id });
    await logEntryError(supabase, { companyId: employee.currentCompanyId, source: "courier_api", reason: `Aramex booking failed: ${message}`, referenceType: "order", referenceId: orderId, raisedByEmployeeId: employee.id, raisedByName: employee.name });
    return { ...CREATE_INITIAL, error: message };
  }
}

// -----------------------------------------------------------------------
// Delhivery — domestic-only, no DDP/DDU (see delhivery-ship.ts header).
// -----------------------------------------------------------------------
export async function createDelhiveryBooking(_prev: CourierBookingCreateState, formData: FormData): Promise<CourierBookingCreateState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  if (!orderId) return { ...CREATE_INITIAL, error: "Missing order — look it up again." };
  const companyCheckDelhivery = await assertOrdersInEmployeeCompanies(supabase, resolveCombinedOrderIds(formData, orderId), employee.companyIds);
  if (!companyCheckDelhivery.ok) return { ...CREATE_INITIAL, error: companyCheckDelhivery.error };
  const pickupLocationName = str(formData, "pickup_location_name");
  if (!pickupLocationName) return { ...CREATE_INITIAL, error: "Delhivery Pickup Location Name is required (must match a location registered on the Delhivery dashboard)." };

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const zoneLabel = strOrNull(formData, "zone_label");
  const paymentMode = (str(formData, "payment_mode") as "Prepaid" | "COD") || "Prepaid";

  const input = {
    pickupLocationName,
    paymentMode,
    consignee: {
      name: str(formData, "recipient_name"),
      phone: str(formData, "recipient_phone"),
      address: str(formData, "recipient_address1"),
      city: str(formData, "recipient_city"),
      state: str(formData, "recipient_state"),
      pincode: str(formData, "recipient_postcode"),
      country: "India",
    },
    packageWeightGrams: Math.round(weightKg * 1000),
    packageDimsCm: dims,
    productDescription: str(formData, "goods_description") || "General merchandise",
    orderRefNo: str(formData, "ref_no"),
    codAmount: paymentMode === "COD" ? numOrNull(formData, "cod_amount") : null,
    shipmentValue: num(formData, "customs_value"),
  };

  try {
    const credentials = await resolveCourierCredentials(supabase, employee.currentCompanyId, "delhivery");
    const result = await createDelhiveryShipment(input, credentials);
    // Delhivery's create.json never carries pricing — always rate-card fallback, same as Aramex.
    let bookedAmt: number | null = null;
    let bookedCurrency: string | null = null;
    let bookedSource: "api" | "rate_card_estimate" | null = null;
    if (zoneLabel) {
      const est = await estimateBookedAmountFromRateCard(supabase, employee.currentCompanyId, "Delhivery", zoneLabel, weightKg);
      if (est) {
        bookedAmt = est.amt;
        bookedCurrency = est.currency;
        bookedSource = "rate_card_estimate";
      }
    }

    if (!result.trackingNo) {
      await logAttempt(supabase, { courier: "delhivery", orderId, status: "failed", responsePayload: result.raw, errorMessage: "No waybill in response.", createdBy: employee.id });
      return { ...CREATE_INITIAL, error: "Delhivery accepted the request but returned no waybill — see the attempt log." };
    }

    const shipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId,
      courierLabel: "Delhivery",
      awbNo: result.trackingNo,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
    });

    await logAttempt(supabase, {
      courier: "delhivery",
      orderId,
      orderShipmentId: shipmentId,
      status: "created",
      awbNo: result.trackingNo,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      responsePayload: result.raw,
      createdBy: employee.id,
    });

    // Delhivery is domestic-only (no DDP/DDU) — maybeAutoGenerateCsbVInvoiceForBooking
    // skips whenever ddpDdu is null, so this call is included for consistency with
    // every other courier but will always no-op here. See that function's header comment.
    await maybeAutoGenerateCsbVInvoiceForBooking(supabase, employee, {
      orderIds: resolveCombinedOrderIds(formData, orderId),
      courierLabel: "Delhivery",
      awbNo: result.trackingNo,
      weightKg,
      dimsCm: dims,
      ddpDdu: null,
    });

    await notifyCompanion(supabase, {
      employeeId: employee.id,
      eventType: "shipment_booked",
      message: `Shipment booked with Delhivery — AWB ${result.trackingNo}`,
    });

    await applyCombinedSiblingShipments(supabase, {
      formData,
      primaryOrderId: orderId,
      courier: "delhivery",
      courierLabel: "Delhivery",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl ?? null,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      serviceCode: null,
      ddpDdu: null,
      responsePayload: result.raw,
    });

    revalidatePath("/dashboard/courier-booking");
    revalidatePath("/dashboard/orders");
    return { error: null, success: true, trackingNo: result.trackingNo, bookedAmt, bookedCurrency, bookedAmountSource: bookedSource, labelUrl: result.labelUrl ?? null, invoiceUrl: null };
  } catch (err) {
    const message = withAddressErrorHint(err instanceof Error ? err.message : String(err), formData);
    await logAttempt(supabase, { courier: "delhivery", orderId, status: "failed", errorMessage: message, createdBy: employee.id });
    await logEntryError(supabase, { companyId: employee.currentCompanyId, source: "courier_api", reason: `Delhivery booking failed: ${message}`, referenceType: "order", referenceId: orderId, raisedByEmployeeId: employee.id, raisedByName: employee.name });
    return { ...CREATE_INITIAL, error: message };
  }
}

// -----------------------------------------------------------------------
// Shiprocket — single unified adhoc-order flow, domestic AND international
// (see shiprocket-ship.ts's header comment for the 2026-09-08 correction:
// there is no separate international endpoint, so there's nothing left to
// build here — country is passed through as free text below, same as
// every other courier in this file).
// -----------------------------------------------------------------------
export async function createShiprocketBooking(_prev: CourierBookingCreateState, formData: FormData): Promise<CourierBookingCreateState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  if (!orderId) return { ...CREATE_INITIAL, error: "Missing order — look it up again." };
  const companyCheckShiprocket = await assertOrdersInEmployeeCompanies(supabase, resolveCombinedOrderIds(formData, orderId), employee.companyIds);
  if (!companyCheckShiprocket.ok) return { ...CREATE_INITIAL, error: companyCheckShiprocket.error };
  const pickupLocationName = str(formData, "pickup_location_name");
  if (!pickupLocationName) return { ...CREATE_INITIAL, error: "Shiprocket Pickup Location Name is required (must match a location registered on the Shiprocket dashboard)." };

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const zoneLabel = strOrNull(formData, "zone_label");
  const subTotal = num(formData, "customs_value");

  const input = {
    orderRefNo: str(formData, "ref_no"),
    orderDate: new Date().toISOString().slice(0, 10),
    pickupLocationName,
    billing: {
      customerName: str(formData, "recipient_name"),
      address: str(formData, "recipient_address1"),
      city: str(formData, "recipient_city"),
      state: str(formData, "recipient_state"),
      pincode: str(formData, "recipient_postcode"),
      // "|| India" here is only a defensive fallback for an empty field
      // (recipient_country_code is `required` on the shared form, so this
      // should never actually trigger) — NOT a restriction. The field is
      // free text and passed straight through; any country code works.
      country: str(formData, "recipient_country_code") || "India",
      phone: str(formData, "recipient_phone"),
      email: str(formData, "recipient_email") || "no-reply@example.com",
    },
    item: {
      name: str(formData, "goods_description") || "General merchandise",
      sku: str(formData, "item_sku") || str(formData, "ref_no"),
      units: 1,
      sellingPrice: subTotal,
      // 2026-09-08: wired straight from the same dispatch_invoices.hsn_no
      // lookup Shipglobal already uses (see lookupOrderForCourierBooking's
      // `hsnNo` above) — cheap to pass through since it's already fetched
      // for this order. Left undefined (not sent to Shiprocket at all) if
      // the order has no HSN on file yet; see shiprocket-ship.ts for why
      // that's fully safe.
      hsnCode: strOrNull(formData, "item_hsn_code"),
    },
    paymentMethod: (str(formData, "payment_mode") as "Prepaid" | "COD") || "Prepaid",
    subTotal,
    packageWeightKg: weightKg,
    packageDimsCm: dims,
  };

  try {
    const credentials = await resolveCourierCredentials(supabase, employee.currentCompanyId, "shiprocket");
    const result = await createShiprocketShipment(input, credentials);
    let bookedAmt = result.bookedAmt;
    let bookedCurrency = result.bookedCurrency;
    let bookedSource: "api" | "rate_card_estimate" | null = bookedAmt != null ? "api" : null;
    if (bookedAmt == null && zoneLabel) {
      const est = await estimateBookedAmountFromRateCard(supabase, employee.currentCompanyId, "Shiprocket", zoneLabel, weightKg);
      if (est) {
        bookedAmt = est.amt;
        bookedCurrency = est.currency;
        bookedSource = "rate_card_estimate";
      }
    }

    if (!result.trackingNo) {
      await logAttempt(supabase, { courier: "shiprocket", orderId, status: "failed", responsePayload: result.raw, errorMessage: "No AWB in response.", createdBy: employee.id });
      return { ...CREATE_INITIAL, error: "Shiprocket accepted the order but AWB assignment returned no AWB — see the attempt log." };
    }

    const shipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId,
      courierLabel: "Shiprocket",
      awbNo: result.trackingNo,
      forwardingNo: result.forwardingNo,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
    });

    await logAttempt(supabase, {
      courier: "shiprocket",
      orderId,
      orderShipmentId: shipmentId,
      status: "created",
      awbNo: result.trackingNo,
      forwardingNo: result.forwardingNo,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      responsePayload: result.raw,
      createdBy: employee.id,
    });

    // ddpDdu: null here isn't about Shiprocket being domestic-only (it
    // isn't — see the header comment above) — Shiprocket's adhoc-order API
    // simply has no DDP/DDU-style incoterm field at all, domestic or
    // international, unlike DHL/FedEx/UPS below.
    await maybeAutoGenerateCsbVInvoiceForBooking(supabase, employee, {
      orderIds: resolveCombinedOrderIds(formData, orderId),
      courierLabel: "Shiprocket",
      awbNo: result.trackingNo,
      weightKg,
      dimsCm: dims,
      ddpDdu: null,
    });

    await notifyCompanion(supabase, {
      employeeId: employee.id,
      eventType: "shipment_booked",
      message: `Shipment booked with Shiprocket — AWB ${result.trackingNo}`,
    });

    await applyCombinedSiblingShipments(supabase, {
      formData,
      primaryOrderId: orderId,
      courier: "shiprocket",
      courierLabel: "Shiprocket",
      awbNo: result.trackingNo,
      forwardingNo: result.forwardingNo,
      labelUrl: result.labelUrl ?? null,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      serviceCode: null,
      ddpDdu: null,
      responsePayload: result.raw,
    });

    revalidatePath("/dashboard/courier-booking");
    revalidatePath("/dashboard/orders");
    return { error: null, success: true, trackingNo: result.trackingNo, bookedAmt, bookedCurrency, bookedAmountSource: bookedSource, labelUrl: result.labelUrl ?? null, invoiceUrl: null };
  } catch (err) {
    const message = withAddressErrorHint(err instanceof Error ? err.message : String(err), formData);
    await logAttempt(supabase, { courier: "shiprocket", orderId, status: "failed", errorMessage: message, createdBy: employee.id });
    await logEntryError(supabase, { companyId: employee.currentCompanyId, source: "courier_api", reason: `Shiprocket booking failed: ${message}`, referenceType: "order", referenceId: orderId, raisedByEmployeeId: employee.id, raisedByName: employee.name });
    return { ...CREATE_INITIAL, error: message };
  }
}

// -----------------------------------------------------------------------
// DHL — DHL Express MyDHL API. See dhl-ship.ts header comment: DHL's own
// incoterm field (DAP/DDP) is genuinely different in shape from FedEx's
// paymentType and UPS's TermsOfShipment — mapped inside createDhlShipment,
// not here, same one-place-to-fix convention as the other 4 couriers.
// Booked amount is treated as uncertain (not confirmed-documented like
// FedEx/UPS/Shiprocket) — same always-try-api-then-fallback shape as
// FedEx/UPS/Shiprocket below, since dhl-ship.ts does defensively look for
// a price and returns null when it finds none.
// -----------------------------------------------------------------------
export async function createDhlBooking(_prev: CourierBookingCreateState, formData: FormData): Promise<CourierBookingCreateState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  if (!orderId) return { ...CREATE_INITIAL, error: "Missing order — look it up again." };
  const companyCheckDhl = await assertOrdersInEmployeeCompanies(supabase, resolveCombinedOrderIds(formData, orderId), employee.companyIds);
  if (!companyCheckDhl.ok) return { ...CREATE_INITIAL, error: companyCheckDhl.error };
  const savedDhl = await resolveCourierCredentials(supabase, employee.currentCompanyId, "dhl");
  const accountNumber = str(formData, "dhl_account_number").trim() || (savedDhl.account_number ?? "");
  if (!accountNumber) return { ...CREATE_INITIAL, error: "DHL Express Account Number is required — save it once in Courier Ops → Account Setup → DHL and it will fill automatically hereafter." };

  const shipper = await resolveShipperProfile(supabase, employee.currentCompanyId);
  if (!shipper) return { ...CREATE_INITIAL, error: "No shipper profile set up for this company yet — fill in the shipper profile section above first." };

  const recipientCountry = resolveRecipientCountryCode(formData);
  if ("error" in recipientCountry) {
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason: recipientCountry.error,
      referenceType: "order",
      referenceId: orderId,
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { ...CREATE_INITIAL, error: recipientCountry.error };
  }

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const currencyCode = str(formData, "currency_code") || "USD";
  const zoneLabel = strOrNull(formData, "zone_label");
  const ddpDdu = (str(formData, "ddp_ddu") as DhlDdpDdu) || "DDU";

  const input = {
    productCode: str(formData, "service_code") || "P",
    ddpDdu,
    accountNumber,
    shipper: {
      contactName: shipper.contact_name,
      companyName: shipper.company_name,
      phone: shipper.phone,
      email: shipper.email,
      address1: shipper.address1,
      address2: shipper.address2,
      city: shipper.city,
      stateOrProvince: shipper.state,
      postalCode: shipper.postcode,
      countryCode: shipper.country_code,
    },
    recipient: {
      contactName: str(formData, "recipient_name"),
      companyName: strOrNull(formData, "recipient_company"),
      phone: str(formData, "recipient_phone"),
      email: strOrNull(formData, "recipient_email"),
      address1: str(formData, "recipient_address1"),
      address2: strOrNull(formData, "recipient_address2"),
      city: str(formData, "recipient_city"),
      stateOrProvince: strOrNull(formData, "recipient_state"),
      postalCode: str(formData, "recipient_postcode"),
      countryCode: recipientCountry.code,
    },
    packageWeightKg: weightKg,
    packageDimsCm: dims,
    currencyCode,
    customsValue: numOrNull(formData, "customs_value"),
    goodsDescription: str(formData, "goods_description") || "General merchandise",
    numberOfPieces: num(formData, "number_of_pieces") || 1,
    referenceNo: str(formData, "ref_no"),
  };

  try {
    const credentials = await resolveCourierCredentials(supabase, employee.currentCompanyId, "dhl");
    const result = await createDhlShipment(input, credentials);
    let bookedAmt = result.bookedAmt;
    let bookedCurrency = result.bookedCurrency;
    let bookedSource: "api" | "rate_card_estimate" | null = bookedAmt != null ? "api" : null;
    if (bookedAmt == null && zoneLabel) {
      const est = await estimateBookedAmountFromRateCard(supabase, employee.currentCompanyId, "DHL", zoneLabel, weightKg);
      if (est) {
        bookedAmt = est.amt;
        bookedCurrency = est.currency;
        bookedSource = "rate_card_estimate";
      }
    }

    if (!result.trackingNo) {
      await logAttempt(supabase, { courier: "dhl", orderId, serviceCode: input.productCode, ddpDdu, status: "failed", responsePayload: result.raw, errorMessage: "No tracking number in response.", createdBy: employee.id });
      return { ...CREATE_INITIAL, error: "DHL accepted the request but returned no tracking number — see the attempt log." };
    }

    const shipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId,
      courierLabel: "DHL",
      awbNo: result.trackingNo,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
    });

    await logAttempt(supabase, {
      courier: "dhl",
      orderId,
      orderShipmentId: shipmentId,
      serviceCode: input.productCode,
      ddpDdu,
      status: "created",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      responsePayload: result.raw,
      createdBy: employee.id,
    });

    await maybeAutoGenerateCsbVInvoiceForBooking(supabase, employee, {
      orderIds: resolveCombinedOrderIds(formData, orderId),
      courierLabel: "DHL",
      awbNo: result.trackingNo,
      weightKg,
      dimsCm: dims,
      ddpDdu,
      // 2026-09-13 — same CSB-V ETD routing as UPS/Aramex above (dhl).
      etdUpload: ddpDdu
        ? {
            credentials,
            originCountryCode: shipper.country_code,
            destinationCountryCode: recipientCountry.code,
            originLocationCode: null,
            destinationLocationCode: null,
            shipmentDate: new Date().toISOString().slice(0, 10),
          }
        : null,
      etdCourier: "dhl",
    });

    await notifyCompanion(supabase, {
      employeeId: employee.id,
      eventType: "shipment_booked",
      message: `Shipment booked with DHL — AWB ${result.trackingNo}`,
    });

    await applyCombinedSiblingShipments(supabase, {
      formData,
      primaryOrderId: orderId,
      courier: "dhl",
      courierLabel: "DHL",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl ?? null,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      serviceCode: input.productCode,
      ddpDdu,
      responsePayload: result.raw,
    });

    revalidatePath("/dashboard/courier-booking");
    revalidatePath("/dashboard/orders");
    return { error: null, success: true, trackingNo: result.trackingNo, bookedAmt, bookedCurrency, bookedAmountSource: bookedSource, labelUrl: result.labelUrl ?? null, invoiceUrl: null };
  } catch (err) {
    const message = withAddressErrorHint(err instanceof Error ? err.message : String(err), formData);
    await logAttempt(supabase, { courier: "dhl", orderId, serviceCode: input.productCode, ddpDdu, status: "failed", errorMessage: message, createdBy: employee.id });
    await logEntryError(supabase, { companyId: employee.currentCompanyId, source: "courier_api", reason: `DHL booking failed: ${message}`, referenceType: "order", referenceId: orderId, raisedByEmployeeId: employee.id, raisedByName: employee.name });
    return { ...CREATE_INITIAL, error: message };
  }
}

// -----------------------------------------------------------------------
// Blue Dart — India domestic only, no DDP/DDU (see bluedart-ship.ts header).
// -----------------------------------------------------------------------
export async function createBlueDartBooking(_prev: CourierBookingCreateState, formData: FormData): Promise<CourierBookingCreateState> {
  const employee = await requireCapability("courier_booking_shipment");
  const supabase = createServiceRoleClient();

  const orderId = str(formData, "order_id");
  if (!orderId) return { ...CREATE_INITIAL, error: "Missing order — look it up again." };
  const companyCheckBlueDart = await assertOrdersInEmployeeCompanies(supabase, resolveCombinedOrderIds(formData, orderId), employee.companyIds);
  if (!companyCheckBlueDart.ok) return { ...CREATE_INITIAL, error: companyCheckBlueDart.error };

  const savedBlueDart = await resolveCourierCredentials(supabase, employee.currentCompanyId, "bluedart");
  const customerCode = str(formData, "customer_code") || (savedBlueDart.customer_code ?? "").trim();
  if (!customerCode) {
    return { ...CREATE_INITIAL, error: "Blue Dart Customer Code is required — save it once in Courier Ops -> Account Setup -> Blue Dart and it will fill automatically hereafter." };
  }
  const originArea = (str(formData, "origin_area") || (savedBlueDart.origin_area ?? "").trim()).toUpperCase();
  if (!/^[A-Za-z]{3}$/.test(originArea)) {
    return { ...CREATE_INITIAL, error: "Blue Dart Origin Area Code must be 3 letters (e.g. BOM, DEL, MAA) — save it in Courier Ops -> Account Setup -> Blue Dart." };
  }

  const shipper = await resolveShipperProfile(supabase, employee.currentCompanyId);
  if (!shipper) return { ...CREATE_INITIAL, error: "No shipper profile set up for this company yet — fill in the shipper profile section above first." };

  const recipientCountry = resolveRecipientCountryCode(formData);
  if ("error" in recipientCountry) {
    await logEntryError(supabase, {
      companyId: employee.currentCompanyId,
      source: "validation",
      reason: recipientCountry.error,
      referenceType: "order",
      referenceId: orderId,
      raisedByEmployeeId: employee.id,
      raisedByName: employee.name,
    });
    return { ...CREATE_INITIAL, error: recipientCountry.error };
  }
  if (recipientCountry.code !== "IN") {
    return { ...CREATE_INITIAL, error: "Blue Dart booking here is India domestic only (recipient country must be IN) — use another courier for international shipments." };
  }

  const weightKg = num(formData, "package_weight_kg");
  const dims = { length: num(formData, "package_length_cm"), width: num(formData, "package_width_cm"), height: num(formData, "package_height_cm") };
  const zoneLabel = strOrNull(formData, "zone_label");
  const paymentMode = str(formData, "payment_mode") === "COD" ? "COD" : "Prepaid";
  const codAmount = paymentMode === "COD" ? numOrNull(formData, "cod_amount") ?? 0 : 0;
  if (paymentMode === "COD" && !(codAmount > 0)) {
    return { ...CREATE_INITIAL, error: "COD amount must be greater than 0 for a Blue Dart COD shipment." };
  }
  const productCode = (str(formData, "product_code") || "D").toUpperCase().slice(0, 1);
  const subProductCode = paymentMode === "COD" ? "C" : "P";
  const apiType = (str(formData, "api_type") || savedBlueDart.api_type || "S").toUpperCase().slice(0, 1);
  const pieceCount = Math.max(1, Math.floor(num(formData, "number_of_pieces") || 1));

  const input = {
    customerCode,
    originArea,
    apiType,
    productCode,
    subProductCode,
    paymentMode: paymentMode as "Prepaid" | "COD",
    codAmount,
    declaredValue: num(formData, "customs_value"),
    goodsDescription: str(formData, "goods_description") || "General merchandise",
    orderRefNo: str(formData, "ref_no"),
    weightKg,
    dimsCm: dims,
    pieceCount,
    shipper: {
      contactName: shipper.contact_name,
      companyName: shipper.company_name,
      phone: shipper.phone,
      email: shipper.email,
      address1: shipper.address1,
      address2: shipper.address2,
      city: shipper.city,
      state: shipper.state,
      postcode: shipper.postcode,
      gstNumber: shipper.tax_id,
    },
    consignee: {
      name: str(formData, "recipient_name"),
      companyName: strOrNull(formData, "recipient_company"),
      phone: str(formData, "recipient_phone"),
      email: strOrNull(formData, "recipient_email"),
      address1: str(formData, "recipient_address1"),
      address2: strOrNull(formData, "recipient_address2"),
      city: str(formData, "recipient_city"),
      state: strOrNull(formData, "recipient_state"),
      pincode: str(formData, "recipient_postcode"),
      gstNumber: strOrNull(formData, "recipient_tax_id"),
    },
  };

  try {
    const credentials = { ...savedBlueDart, customer_code: customerCode, origin_area: originArea, api_type: apiType };
    const result = await createBlueDartShipment(input, credentials);
    let bookedAmt = result.bookedAmt;
    let bookedCurrency = result.bookedCurrency;
    let bookedSource: "api" | "rate_card_estimate" | null = bookedAmt != null ? "api" : null;
    if (bookedAmt == null && zoneLabel) {
      const est = await estimateBookedAmountFromRateCard(supabase, employee.currentCompanyId, "Blue Dart", zoneLabel, weightKg);
      if (est) {
        bookedAmt = est.amt;
        bookedCurrency = est.currency;
        bookedSource = "rate_card_estimate";
      }
    }

    if (!result.trackingNo) {
      await logAttempt(supabase, { courier: "bluedart", orderId, serviceCode: productCode, status: "failed", responsePayload: result.raw, errorMessage: "No AWB in response.", createdBy: employee.id });
      return { ...CREATE_INITIAL, error: "Blue Dart accepted the request but returned no AWB — see the attempt log." };
    }

    const shipmentId = await writeOrderShipmentFromBooking(supabase, {
      orderId,
      courierLabel: "Blue Dart",
      awbNo: result.trackingNo,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
    });

    await logAttempt(supabase, {
      courier: "bluedart",
      orderId,
      orderShipmentId: shipmentId,
      serviceCode: productCode,
      status: "created",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      responsePayload: result.raw,
      createdBy: employee.id,
    });

    // Blue Dart is domestic-only (no DDP/DDU) — maybeAutoGenerateCsbVInvoiceForBooking
    // skips whenever ddpDdu is null, so this call is included for consistency with
    // every other courier but will always no-op here.
    await maybeAutoGenerateCsbVInvoiceForBooking(supabase, employee, {
      orderIds: resolveCombinedOrderIds(formData, orderId),
      courierLabel: "Blue Dart",
      awbNo: result.trackingNo,
      weightKg,
      dimsCm: dims,
      ddpDdu: null,
    });

    await notifyCompanion(supabase, {
      employeeId: employee.id,
      eventType: "shipment_booked",
      message: `Shipment booked with Blue Dart — AWB ${result.trackingNo}`,
    });

    await applyCombinedSiblingShipments(supabase, {
      formData,
      primaryOrderId: orderId,
      courier: "bluedart",
      courierLabel: "Blue Dart",
      awbNo: result.trackingNo,
      labelUrl: result.labelUrl ?? null,
      employeeId: employee.id,
      weightKg,
      dimsCm: dims,
      bookedAmt,
      bookedCurrency,
      bookedAmountSource: bookedSource,
      serviceCode: productCode,
      ddpDdu: null,
      responsePayload: result.raw,
    });

    revalidatePath("/dashboard/courier-booking");
    revalidatePath("/dashboard/orders");
    return { error: null, success: true, trackingNo: result.trackingNo, bookedAmt, bookedCurrency, bookedAmountSource: bookedSource, labelUrl: result.labelUrl ?? null, invoiceUrl: null };
  } catch (err) {
    const message = withAddressErrorHint(err instanceof Error ? err.message : String(err), formData);
    await logAttempt(supabase, { courier: "bluedart", orderId, serviceCode: productCode, status: "failed", errorMessage: message, createdBy: employee.id });
    await logEntryError(supabase, { companyId: employee.currentCompanyId, source: "courier_api", reason: `Blue Dart booking failed: ${message}`, referenceType: "order", referenceId: orderId, raisedByEmployeeId: employee.id, raisedByName: employee.name });
    return { ...CREATE_INITIAL, error: message };
  }
}
