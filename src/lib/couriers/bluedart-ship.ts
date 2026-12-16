// Blue Dart — India domestic booking via the modern Apigee gateway.
//
// Auth: GET {base}/token/v1/login with ClientID + clientSecret headers ->
// { JWTToken }. The token is valid 24h; cached in-process for ~23h and sent
// as the JWTToken header on every business call. A 401/403 clears the cache
// and retries once.
//
// Booking: POST {base}/waybill/v1/GenerateWayBill with the documented
// { Request: { Consignee, Returnadds, Services, Shipper }, Profile } body.
// The response may be wrapped in GenerateWayBillResult (Beeceptor sample) or
// returned directly; both shapes are accepted. AWBPrintContent is a base64
// PDF label and is converted to a data:application/pdf;base64,... URI.
//
// No public rate API exists on this gateway — rate comparison uses the
// Courier Rate Card estimate only (see rate-compare-actions.ts).
//
// Env fallbacks (also configurable per company in Courier Ops -> Account
// Setup): BLUEDART_CLIENT_ID, BLUEDART_CLIENT_SECRET, BLUEDART_LOGIN_ID,
// BLUEDART_LICENCE_KEY, BLUEDART_CUSTOMER_CODE, BLUEDART_ORIGIN_AREA,
// BLUEDART_API_TYPE, BLUEDART_BASE_URL.

const DEFAULT_BASE_URL = "https://apigateway.bluedart.com/in/transportation";

function baseUrl(): string {
  return (process.env.BLUEDART_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export type BlueDartShipInput = {
  customerCode: string;
  originArea: string;
  apiType: string;
  productCode: string;
  subProductCode: string;
  paymentMode: "Prepaid" | "COD";
  codAmount: number;
  declaredValue: number;
  goodsDescription: string;
  orderRefNo: string;
  weightKg: number;
  dimsCm: { length: number; width: number; height: number };
  pieceCount: number;
  shipper: {
    contactName: string;
    companyName: string;
    phone: string;
    email: string;
    address1: string;
    address2: string | null;
    city: string;
    state: string;
    postcode: string;
    gstNumber: string | null;
  };
  consignee: {
    name: string;
    companyName: string | null;
    phone: string;
    email: string | null;
    address1: string;
    address2: string | null;
    city: string;
    state: string | null;
    pincode: string;
    gstNumber: string | null;
  };
};

export type BlueDartShipResult = {
  trackingNo: string;
  labelUrl: string | null;
  bookedAmt: number | null;
  bookedCurrency: string | null;
  raw: unknown;
};

type CachedToken = { token: string; expiresAt: number };
const tokenCache = new Map<string, CachedToken>();

function clean(value: string | null | undefined, max: number): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function digits(value: string | null | undefined, max: number): string {
  return String(value ?? "").replace(/\D/g, "").slice(0, max);
}

function pincode(value: string | null | undefined): string {
  return digits(value, 6);
}

function decodeJwtExpiry(token: string): number | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function errorTextFromBody(parsed: unknown, fallback: string): string {
  if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    const errResponse = obj["error-response"] ?? obj.errorResponse;
    if (errResponse && typeof errResponse === "object") {
      const e = errResponse as Record<string, unknown>;
      const msg = e.errorMessage ?? e.message ?? e.error_description ?? e.error;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    }
    const title = obj.title ?? obj.message ?? obj.error_description ?? obj.error;
    if (typeof title === "string" && title.trim()) return title.trim();
  }
  return fallback.slice(0, 600);
}

async function getBlueDartToken(credentials: Record<string, string>): Promise<string> {
  const clientId = credentials.client_id?.trim();
  const clientSecret = credentials.client_secret?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(
      "Blue Dart Client ID / Client Secret are not set — save them once in Courier Ops -> Account Setup -> Blue Dart (or set BLUEDART_CLIENT_ID / BLUEDART_CLIENT_SECRET)."
    );
  }

  const cacheKey = `${baseUrl()}|${clientId}|${clientSecret}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const res = await fetch(`${baseUrl()}/token/v1/login`, {
    method: "GET",
    headers: {
      ClientID: clientId,
      clientSecret: clientSecret,
      Accept: "application/json",
    },
    cache: "no-store",
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // handled below
  }
  const obj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const token = obj.JWTToken ?? obj.jwtToken ?? obj.token;
  if (!res.ok || typeof token !== "string" || !token.trim()) {
    throw new Error(`Blue Dart login failed (${res.status}): ${errorTextFromBody(parsed, text)}`);
  }

  const jwt = token.trim();
  const exp = decodeJwtExpiry(jwt);
  const expiresAt = Math.min(exp ?? Date.now() + 23 * 60 * 60 * 1000, Date.now() + 23 * 60 * 60 * 1000);
  tokenCache.set(cacheKey, { token: jwt, expiresAt });
  return jwt;
}

function extractLabelUrl(content: unknown): string | null {
  if (!content) return null;
  if (typeof content === "string") {
    const s = content.trim();
    if (!s) return null;
    if (s.startsWith("data:")) return s;
    if (s.startsWith("%PDF")) return `data:application/pdf;base64,${Buffer.from(s, "binary").toString("base64")}`;
    return `data:application/pdf;base64,${s}`;
  }
  if (Array.isArray(content) && content.length > 0 && content.every((n) => typeof n === "number")) {
    return `data:application/pdf;base64,${Buffer.from(content as number[]).toString("base64")}`;
  }
  if (typeof content === "object") {
    const obj = content as Record<string, unknown>;
    if (Array.isArray(obj.data) && obj.data.every((n) => typeof n === "number")) {
      return `data:application/pdf;base64,${Buffer.from(obj.data as number[]).toString("base64")}`;
    }
  }
  return null;
}

function creditReferenceNo(orderRefNo: string): string {
  const base = orderRefNo.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 11) || "ORD";
  const stamp = Date.now().toString(36).toUpperCase().slice(-7);
  const rand = Math.random().toString(36).slice(2, 4).toUpperCase();
  return `${base}${stamp}${rand}`.slice(0, 20);
}

function buildWaybillPayload(
  input: BlueDartShipInput,
  auth: { loginId: string; licenceKey: string }
): Record<string, unknown> {
  const shipperAddress1 = clean(input.shipper.address1, 60);
  const shipperAddress2 = clean(input.shipper.address2, 60);
  const shipperAddress3 = clean(`${input.shipper.city}${input.shipper.state ? `, ${input.shipper.state}` : ""}`, 60);
  const shipperPincode = pincode(input.shipper.postcode);
  const shipperMobile = digits(input.shipper.phone, 15);
  const shipperTelephone = digits(input.shipper.phone, 15);
  const shipperEmail = clean(input.shipper.email, 60);

  const consigneeAddress1 = clean(input.consignee.address1, 60);
  const consigneeAddress2 = clean(input.consignee.address2, 60);
  const consigneeAddress3 = clean(
    `${input.consignee.city}${input.consignee.state ? `, ${input.consignee.state}` : ""}`,
    60
  );
  const consigneeMobile = digits(input.consignee.phone, 15);
  const consigneeEmail = clean(input.consignee.email, 60);

  const weight = Number.isFinite(input.weightKg) && input.weightKg > 0 ? input.weightKg : 0;
  const pieceCount = Math.max(1, Math.floor(input.pieceCount || 1));
  const codAmount = input.paymentMode === "COD" && Number.isFinite(input.codAmount) ? Math.max(0, input.codAmount) : 0;
  const declaredValue = Number.isFinite(input.declaredValue) ? Math.max(0, input.declaredValue) : 0;

  return {
    Request: {
      Consignee: {
        ConsigneeName: clean(input.consignee.name, 30),
        ConsigneeAddress1: consigneeAddress1,
        ConsigneeAddress2: consigneeAddress2,
        ConsigneeAddress3: consigneeAddress3,
        ConsigneePincode: pincode(input.consignee.pincode),
        ConsigneeMobile: consigneeMobile,
        ConsigneeTelephone: consigneeMobile,
        ConsigneeEmailID: consigneeEmail,
        ConsigneeAttention: clean(input.consignee.companyName || input.consignee.name, 30),
        ConsigneeAddressType: "R",
        ConsigneeGSTNumber: clean(input.consignee.gstNumber, 15),
        ConsigneeLatitude: "",
        ConsigneeLongitude: "",
        ConsigneeMaskedPincode: "",
      },
      Returnadds: {
        ReturnAddress1: shipperAddress1,
        ReturnAddress2: shipperAddress2,
        ReturnAddress3: shipperAddress3,
        ReturnPincode: shipperPincode,
        ReturnMobile: shipperMobile,
        ReturnEmailID: shipperEmail,
        ReturnContactPerson: clean(input.shipper.contactName || input.shipper.companyName, 30),
        ReturnTelephone: "",
        ReturnLatitude: "",
        ReturnLongitude: "",
        ReturnMaskedPincode: "",
        ManifestNumber: "",
      },
      Services: {
        AWBNo: "",
        ActualWeight: weight.toFixed(2),
        Commodity: {
          CommodityDetail1: clean(input.goodsDescription || "General merchandise", 30),
          CommodityDetail2: "",
          CommodityDetail3: "",
        },
        CreditReferenceNo: creditReferenceNo(input.orderRefNo),
        Dimensions: [
          {
            Length: Number.isFinite(input.dimsCm.length) ? input.dimsCm.length : 0,
            Breadth: Number.isFinite(input.dimsCm.width) ? input.dimsCm.width : 0,
            Height: Number.isFinite(input.dimsCm.height) ? input.dimsCm.height : 0,
            Count: pieceCount,
          },
        ],
        ECCN: "",
        PDFOutputNotRequired: false,
        PackType: "",
        PickupDate: `/Date(${Date.now() + 24 * 60 * 60 * 1000})/`,
        PickupTime: "1600",
        PieceCount: String(pieceCount),
        ProductCode: clean(input.productCode || "D", 1).toUpperCase() || "D",
        ProductType: 0,
        RegisterPickup: false,
        SpecialInstruction: "",
        SubProductCode: clean(input.subProductCode || (input.paymentMode === "COD" ? "C" : "P"), 1).toUpperCase() || "P",
        DeclaredValue: declaredValue,
        CollectableAmount: codAmount,
        OTPBasedDelivery: 2,
        OTPCode: "",
        itemdtl: [],
        noOfDCGiven: 0,
      },
      Shipper: {
        CustomerCode: clean(input.customerCode, 20),
        OriginArea: clean(input.originArea, 3).toUpperCase(),
        CustomerName: clean(input.shipper.companyName || input.shipper.contactName, 30),
        CustomerAddress1: shipperAddress1,
        CustomerAddress2: shipperAddress2,
        CustomerAddress3: shipperAddress3,
        CustomerPincode: shipperPincode,
        CustomerMobile: shipperMobile,
        CustomerTelephone: shipperTelephone,
        CustomerEmailID: shipperEmail,
        CustomerGSTNumber: clean(input.shipper.gstNumber, 15),
        Sender: clean(input.shipper.contactName || input.shipper.companyName, 30),
        IsToPayCustomer: false,
        VendorCode: "",
        CustomerLatitude: "",
        CustomerLongitude: "",
        CustomerMaskedPincode: "",
      },
    },
    Profile: {
      Api_type: clean(input.apiType || "S", 1).toUpperCase() || "S",
      LicenceKey: auth.licenceKey,
      LoginID: auth.loginId,
    },
  };
}

export async function createBlueDartShipment(
  input: BlueDartShipInput,
  credentials: Record<string, string>
): Promise<BlueDartShipResult> {
  const loginId = credentials.login_id?.trim();
  const licenceKey = credentials.licence_key?.trim();
  if (!loginId || !licenceKey) {
    throw new Error(
      "Blue Dart Login ID / Licence Key are not set — save them once in Courier Ops -> Account Setup -> Blue Dart (or set BLUEDART_LOGIN_ID / BLUEDART_LICENCE_KEY)."
    );
  }
  if (!input.customerCode.trim()) {
    throw new Error("Blue Dart Customer Code is required — save it in Courier Ops -> Account Setup -> Blue Dart.");
  }
  if (!/^[A-Za-z]{3}$/.test(input.originArea.trim())) {
    throw new Error("Blue Dart Origin Area must be a 3-letter area code (e.g. BOM, DEL, MAA).");
  }
  if (!/^\d{6}$/.test(input.shipper.postcode.trim())) {
    throw new Error("Shipper profile postcode must be a 6-digit Indian pincode for Blue Dart.");
  }
  if (!/^\d{6}$/.test(input.consignee.pincode.trim())) {
    throw new Error("Recipient postcode must be a 6-digit Indian pincode for Blue Dart.");
  }
  if (!(input.weightKg > 0)) throw new Error("Package weight must be greater than 0 kg.");
  if (!(input.dimsCm.length > 0 && input.dimsCm.width > 0 && input.dimsCm.height > 0)) {
    throw new Error("Package length, width and height must be greater than 0 cm.");
  }

  const payload = buildWaybillPayload(input, { loginId, licenceKey });
  const url = `${baseUrl()}/waybill/v1/GenerateWayBill`;

  let token = await getBlueDartToken(credentials);
  let res: Response | null = null;
  let text = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        JWTToken: token,
      },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
    text = await res.text();
    if ((res.status === 401 || res.status === 403) && attempt === 0) {
      tokenCache.clear();
      token = await getBlueDartToken(credentials);
      continue;
    }
    break;
  }

  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // handled below
  }
  if (!res) throw new Error("Blue Dart booking failed: no response.");

  const parsedObj = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
  const wrapped = parsedObj.GenerateWayBillResult ?? parsedObj.Response ?? parsedObj;
  const result = (wrapped && typeof wrapped === "object" ? wrapped : {}) as Record<string, unknown>;
  const statuses = Array.isArray(result.Status) ? (result.Status as Record<string, unknown>[]) : [];
  const statusText = statuses
    .map((s) => [s.StatusCode, s.StatusInformation].filter((v) => v != null && String(v).trim()).join(": "))
    .filter(Boolean)
    .join("; ");

  const awbRaw = result.AWBNo;
  const awbNo = typeof awbRaw === "string" || typeof awbRaw === "number" ? String(awbRaw).trim() : "";
  let isError = result.IsError === true || result.IsError === "true";
  // Also treat ErrorMessage as error indicator
  if (result.ErrorMessage && typeof result.ErrorMessage === "string" && result.ErrorMessage.trim()) isError = true;

  if (!res.ok || isError || !awbNo) {
    const detail = statusText || errorTextFromBody(parsed, text);
    throw new Error(`Blue Dart GenerateWayBill failed${res.ok ? "" : ` (${res.status})`}: ${detail || "No AWB number returned."}`);
  }

  const tx = Number(result.TransactionAmount);
  const bookedAmt = Number.isFinite(tx) && tx > 0 ? tx : null;

  return {
    trackingNo: awbNo,
    labelUrl: extractLabelUrl(result.AWBPrintContent),
    bookedAmt,
    bookedCurrency: bookedAmt != null ? "INR" : null,
    raw: parsed,
  };
}
