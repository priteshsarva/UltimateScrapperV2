// Razorpay gateway, via the Payment Links API — mirrors pay0.js so the store pay
// routes stay provider-agnostic: createOrder() returns a hosted { payment_url }
// to redirect the buyer to, checkStatus() reports paid/UTR. Payment Links (not
// Checkout.js) are used on purpose so this slots into the existing redirect flow
// with no storefront widget. Creds: { key_id, key_secret, base_url }; falls back
// to the admin's active provider (settings.js) when none are passed.
//
// Self-check:  node portal/razorpay.js
import { getActiveProvider } from "./settings.js";

export const toPaise = (amt) => Math.round((Number(amt) || 0) * 100);

async function resolveCreds(creds) {
  if (creds && creds.key_id && creds.key_secret) return creds;
  const a = await getActiveProvider();                 // platform's active provider
  return { key_id: a.api_key, key_secret: a.secret, base_url: a.base_url };
}
const authHeader = (c) => "Basic " + Buffer.from(`${c.key_id}:${c.key_secret}`).toString("base64");
const baseUrl = (c) => (c.base_url || "https://api.razorpay.com").replace(/\/+$/, "");

// Create a Payment Link -> { ok, order_id (plink id), payment_url (short_url), message, raw }
export async function createOrder({ amount, orderId, customerMobile, redirectUrl, remark, creds }) {
  const c = await resolveCreds(creds);
  if (!c.key_id || !c.key_secret) return { ok: false, order_id: orderId, payment_url: null, message: "Razorpay keys not configured", raw: null };
  // reference_id must be unique per link; add a short suffix so a retry on the
  // same order doesn't hit "reference id already exists".
  const body = {
    amount: toPaise(amount),
    currency: "INR",
    accept_partial: false,
    reference_id: `${orderId}-${Date.now().toString(36)}`,
    description: String(remark || "Order").slice(0, 2048),
    notify: { sms: false, email: false },
    reminder_enable: false,
    ...(customerMobile ? { customer: { contact: String(customerMobile) } } : {}),
    ...(redirectUrl ? { callback_url: redirectUrl, callback_method: "get" } : {}),
  };
  let res = {};
  try {
    const r = await fetch(`${baseUrl(c)}/v1/payment_links`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader(c) },
      body: JSON.stringify(body),
    });
    res = await r.json().catch(() => ({}));
    const payment_url = res.short_url || null;
    return {
      ok: r.ok && !!payment_url,
      order_id: res.id || orderId,                      // plink_xxxxxxxx
      payment_url,
      message: res.error?.description || res.error?.reason || (r.ok ? "" : `HTTP ${r.status}`),
      raw: res,
    };
  } catch (e) {
    return { ok: false, order_id: orderId, payment_url: null, message: e.message, raw: res };
  }
}

// Check a Payment Link's status -> { paid, status, utr, amount, raw }
export async function checkStatus(orderId, creds) {
  const c = await resolveCreds(creds);
  try {
    const r = await fetch(`${baseUrl(c)}/v1/payment_links/${encodeURIComponent(orderId)}`, {
      headers: { Authorization: authHeader(c) },
    });
    const res = await r.json().catch(() => ({}));
    const status = String(res.status || "").toLowerCase(); // created|partially_paid|expired|cancelled|paid
    const pay = (Array.isArray(res.payments) && (res.payments.find((p) => p.status === "captured") || res.payments[0])) || {};
    return {
      paid: status === "paid",
      status: status.toUpperCase() || "UNKNOWN",
      utr: pay.payment_id || pay.plink_id || null,
      amount: res.amount_paid != null ? res.amount_paid / 100 : null,
      raw: res,
    };
  } catch (e) {
    return { paid: false, status: "ERROR", utr: null, amount: null, raw: { error: e.message } };
  }
}

// ---- self-check (pure bits only; no network) ----
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("portal/razorpay.js")) {
  const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } };
  ok(toPaise(206) === 20600, "206 -> 20600 paise");
  ok(toPaise(1050.5) === 105050, "1050.5 -> 105050 paise (rounds)");
  ok(toPaise(0) === 0 && toPaise("abc") === 0, "bad amount -> 0");
  ok(authHeader({ key_id: "rzp_test_k", key_secret: "s3cr3t" }) === "Basic " + Buffer.from("rzp_test_k:s3cr3t").toString("base64"), "basic auth header");
  ok(baseUrl({}) === "https://api.razorpay.com" && baseUrl({ base_url: "https://x/" }) === "https://x", "base url default + trim");
  console.log("razorpay OK");
}
