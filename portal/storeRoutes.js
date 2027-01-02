// Public storefront API for hosted, multi-tenant vendor sites.
//   app.use("/store", storeRoutes)   ->  GET /store/:slug/config, /store/:slug/products, ...
// Every route resolves :slug to its (active, hosted) enrollment via resolveStore,
// then reads that enrollment's enrollment_sources exactly like the plugin's
// sync-feed does — same per-source "productFetchedFrom LIKE searchKey [+ category
// allow-list]" filter, just browsed instead of paged for a sync. Prices are always
// computed here from productOriginalPrice; the browser never sends a price.
import { Router } from "express";
import path from "path";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";
import { query, pool } from "./db.js";
import { resolveStore } from "./resolveStore.js";
import { cached, clearStoreCache } from "./storeCache.js";
import {
  hashPassword, comparePassword, signCustomerToken, identifyCustomer, requireCustomer,
  signPreviewToken, signOrderToken, verifyOrderToken,
} from "./customerAuth.js";
import { priceProduct, priceSqlExpr } from "./pricing.js";
import { hasAudienceCols, audienceOf, audienceParams, AUDIENCE_COLS } from "./analyticsAudience.js";
import { sendOrderConfirmationEmail, sendOrderNotificationEmail } from "./mailer.js";
import { sendCustomerOrderEmail, sendVendorOrderEmail } from "./orderEmails.js";
import { findProduct, isStale, rescrape } from "../core/refreshProduct.js";
import { applyBrandToRows, rawBrandsFor, canonicalBrand, subBrandsFor, rawBrandsForSub, brandInfo, primaryBrandSet } from "./brandMap.js";
import { getPlatformUpi, getActiveProvider } from "./settings.js";
import { notify as notifyFeed } from "./notifications.js";
import { createOrder as pay0CreateOrder, checkStatus as pay0CheckStatus } from "./pay0.js";
import { createOrder as rzpCreateOrder, checkStatus as rzpCheckStatus } from "./razorpay.js";
import { verifyOrderPayment } from "./orderVerify.js";
import { computeCheckout, resolveMethod, enabledMethods } from "./checkoutMath.js";
import { jdStatusLabel } from "./jdwebship.js";
import { offeredBoxes, findBox, publicProductPage } from "./productBoxes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FOLDER = path.resolve(__dirname, "../databases");
const AVAIL_TEXT = `LOWER(CAST(COALESCE(availability,'0') AS TEXT))`;
const round2 = (n) => Math.round(n * 100) / 100;

// Background live-refresh gate — same shape as portal/productRefreshRoute.js:
// dedupe in-flight scrapes, a per-product cooldown, and a hard in-flight cap so
// a crawled storefront can't pile hundreds of Puppeteer jobs onto the 2-slot
// Chrome gate. This is what keeps the shared backend responsive.
const refreshing = new Set();
const lastAttempt = new Map();
const RETRY_COOLDOWN_MS = 60 * 1000;
const MAX_INFLIGHT = Math.max(1, parseInt(process.env.REFRESH_MAX_INFLIGHT, 10) || 4);
// A shopper opening a product page live-refreshes it when it's older than this.
// Shorter than the plugin's bulk staleness (a single view is one product, capped
// by MAX_INFLIGHT + the per-product cooldown). Default 1 hour.
const STOREFRONT_STALE_MS = Math.max(60 * 1000, parseInt(process.env.STOREFRONT_STALE_MS, 10) || 60 * 60 * 1000);

const router = Router();
// Literal gateway-callback router, mounted at /store BEFORE the main /:slug
// router so the path can't be swallowed by /:slug.
const gatewayRouter = Router();

// wraps an async handler so a thrown/rejected error becomes clean 500 JSON
// instead of an unhandled rejection (same pattern as enrollmentSourceRoutes.js)
const asyncH = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    console.error("storeRoutes error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  });

function runReadonly(dbName, sql, params) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(path.join(DB_FOLDER, `${dbName}.db`), sqlite3.OPEN_READONLY, (openErr) => {
      if (openErr) return reject(openErr);
      db.all(sql, params, (err, rows) => {
        db.close();
        if (err) reject(err); else resolve(rows || []);
      });
    });
  });
}

// For a set of order items, look up each product's ORIGINAL supplier URL
// (PRODUCTS.productUrl in the category SQLite) → { "<db_name>:<product_id>": url }.
// Lets the order pages link to the real source product, not just the store page.
export async function productSourceUrls(items) {
  const byDb = new Map();
  for (const it of items || []) {
    if (!it || !it.db_name || it.product_id == null) continue;
    if (!byDb.has(it.db_name)) byDb.set(it.db_name, new Set());
    byDb.get(it.db_name).add(String(it.product_id));
  }
  const out = {};
  for (const [dbName, idSet] of byDb) {
    const ids = [...idSet];
    const placeholders = ids.map(() => "?").join(",");
    const rows = await runReadonly(
      dbName, `SELECT productId, productUrl FROM PRODUCTS WHERE productId IN (${placeholders})`, ids
    ).catch(() => []);
    for (const r of rows) out[`${dbName}:${r.productId}`] = r.productUrl || null;
  }
  return out;
}

async function loadSiteSettings(enrollmentId) {
  const { rows } = await query(`select * from site_settings where enrollment_id=$1`, [enrollmentId]);
  return rows[0] || {};
}

// this vendor's attached sources, joined to their scraped category (= db file),
// each carrying its per-store category_map ({ rawCatName: canonical }). The map
// is how a vendor renames/groups messy scraped category names ("Mens Watch",
// "Analog Watches For Men") into clean ones — the same map the plugin sync-feed
// applies; the storefront must apply it too or the vendor's renaming does nothing.
async function loadVendorSources(enrollmentId, dbName) {
  const { rows } = await query(
    `select es.source_id, es.categories, s.category as db_name, s.search_key
       from enrollment_sources es join sources s on s.id = es.source_id
      where es.enrollment_id = $1 ${dbName ? "and s.category = $2" : ""}`,
    dbName ? [enrollmentId, dbName] : [enrollmentId]
  );
  const maps = (await query(
    `select source_id, cat_name, canonical from category_map where enrollment_id=$1`,
    [enrollmentId]
  )).rows;
  const bySource = {};
  for (const m of maps) { (bySource[m.source_id] ||= {})[m.cat_name] = m.canonical; }
  for (const r of rows) r.catMap = bySource[r.source_id] || {};
  return rows;
}

// Distinct in-stock brands for a site's sources within one category DB. Powers
// the portal's brand-picker — same scope + shape as the public /facets brand
// list, so what a vendor can curate is exactly what shoppers can filter by.
// The featurable brands for a category — CANONICAL PRIMARY brands only (raw
// spellings folded into their primary via the brand map; sub-brands excluded),
// deduped and alphabetical. Storing a primary as a featured brand is correct:
// the storefront brand filter expands a primary back to all its raw variants.
export async function listSiteBrands(enrollmentId, dbName) {
  const catSources = await loadVendorSources(enrollmentId, dbName);
  if (!catSources.length) return [];
  const params = [];
  const scope = `(${sourceClauseSql(catSources, params)}) AND ${AVAIL_TEXT} IN ('1','true') AND CAST(productOriginalPrice AS REAL) > 0`;
  const rows = await runReadonly(
    dbName,
    `SELECT productBrand AS brand, COUNT(*) n FROM PRODUCTS
      WHERE ${scope} AND productBrand IS NOT NULL AND TRIM(productBrand) != ''
      GROUP BY LOWER(productBrand) HAVING n >= 2 AND LENGTH(productBrand) <= 60`,
    params
  ).catch(() => []);
  const primSet = await primaryBrandSet();
  const merged = new Map();
  for (const r of rows) {
    const primary = await canonicalBrand(r.brand);
    if (!primSet.has(String(primary).toLowerCase())) continue; // primaries only
    merged.set(primary, (merged.get(primary) || 0) + Number(r.n));
  }
  return [...merged].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
}

// canonical, in-stock SUB-CATEGORIES for a category (what the vendor can feature).
export async function listSiteSubcategories(enrollmentId, dbName) {
  const catSources = await loadVendorSources(enrollmentId, dbName);
  if (!catSources.length) return [];
  const p = [];
  const scope = `(${sourceClauseSql(catSources, p)}) AND ${AVAIL_TEXT} IN ('1','true') AND CAST(productOriginalPrice AS REAL) > 0`;
  const rows = await runReadonly(
    dbName,
    `SELECT productFetchedFrom ff, catName, COUNT(*) n FROM PRODUCTS
      WHERE ${scope} AND catName IS NOT NULL AND TRIM(catName) != ''
      GROUP BY productFetchedFrom, catName`,
    p
  ).catch(() => []);
  const byName = new Map();
  for (const r of rows) {
    const src = catSources.find((s) => String(r.ff || "").includes(s.search_key));
    const canon = (src && src.catMap && src.catMap[r.catName]) || r.catName;
    byName.set(canon, (byName.get(canon) || 0) + Number(r.n));
  }
  return [...byName].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
}

// in-stock SUB-BRANDS of a primary brand within a category (what the vendor can feature).
export async function listSiteSubBrands(enrollmentId, dbName, primary) {
  const catSources = await loadVendorSources(enrollmentId, dbName);
  if (!catSources.length) return [];
  const raws = [...new Set((await rawBrandsFor(primary)).map((x) => x.toLowerCase()))];
  if (!raws.length) return [];
  const p = [];
  const scope = `(${sourceClauseSql(catSources, p)}) AND ${AVAIL_TEXT} IN ('1','true') AND CAST(productOriginalPrice AS REAL) > 0`;
  const rows = await runReadonly(
    dbName,
    `SELECT productBrand brand, COUNT(*) n FROM PRODUCTS
      WHERE ${scope} AND LOWER(productBrand) IN (${raws.map(() => "?").join(",")}) GROUP BY LOWER(productBrand)`,
    [...p, ...raws]
  ).catch(() => []);
  const sub = new Map();
  for (const r of rows) { const info = await brandInfo(r.brand); if (info && info.secondary) sub.set(info.secondary, (sub.get(info.secondary) || 0) + Number(r.n)); }
  return [...sub].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
}

// catName -> its ORIGINAL supplier category URL (catSlug), read from the scraped
// CATEGORIES table for a db. Powers the "original link" in the category panel.
export async function categoryOriginalUrls(dbName) {
  const rows = await runReadonly(
    dbName,
    `SELECT catName, catSlug FROM CATEGORIES WHERE catSlug IS NOT NULL AND TRIM(catSlug) != ''`,
    []
  ).catch(() => []);
  const m = new Map();
  for (const r of rows) if (r.catName) m.set(String(r.catName), r.catSlug);
  return m;
}

// rewrite a row's scraped catName to the vendor's canonical name, using the map
// of whichever source the row actually came from. Mutates + returns the row.
function applyCatMap(row, catSources) {
  const src = (catSources || []).find((s) => String(row.productFetchedFrom || "").includes(s.search_key));
  if (src && src.catMap && src.catMap[row.catName]) row.catName = src.catMap[row.catName];
  return row;
}

// row.imageUrl is scraped as a JSON-stringified array ('["url1","url2"]'), not a
// usable <img src> on its own — parse it defensively (some rows are malformed
// or a plain string) and always hand back a real array plus a single thumbnail.
function parseImages(row) {
  let images = [];
  if (row.imageUrl) {
    try {
      const parsed = JSON.parse(row.imageUrl);
      images = Array.isArray(parsed) ? parsed.filter(Boolean) : [row.imageUrl];
    } catch {
      images = [row.imageUrl];
    }
  }
  if (!images.length && row.featuredimg) images = [row.featuredimg];
  return images;
}

// sizeName is scraped as a JSON-stringified array too ('["40","41"]'), or empty/"[]".
function parseSizes(row) {
  if (!row.sizeName) return [];
  try {
    const parsed = JSON.parse(row.sizeName);
    return Array.isArray(parsed) ? parsed.filter(Boolean) : [];
  } catch {
    return [];
  }
}

// availability is stored inconsistently by the scrapers (1 / '1' / true / 'true'
// / 0 / '0' / NULL). One JS-side normaliser, mirroring the AVAIL_TEXT SQL one,
// so "in stock" means the same thing on every code path.
const isInStock = (row) => ["1", "true"].includes(String(row.availability ?? "0").toLowerCase());

// THE tenant-ownership rule for a scraped row, in one place. A row belongs to a
// vendor only if it came from one of that vendor's attached sources AND (when
// that source has a category allow-list) its catName is in the list. This is the
// same rule the plugin's sync-feed WHERE-builder applies, expressed in JS.
// Every path that hands a product to a shopper — detail, suggestions, orders —
// must gate on this, or the shared category DB leaks across vendors.
function rowBelongsToSources(row, catSources) {
  return (catSources || []).some((s) =>
    String(row.productFetchedFrom || "").includes(s.search_key) &&
    (!Array.isArray(s.categories) || !s.categories.length || s.categories.includes(row.catName))
  );
}

// SQL form of the same rule: "(fetchedFrom LIKE key [AND catName IN (...)]) OR (...)".
// Pushes its bind params onto `params` so callers keep placeholder order.
function sourceClauseSql(catSources, params) {
  return catSources.map((s) => {
    let clause = "productFetchedFrom LIKE '%' || ? || '%'";
    params.push(s.search_key);
    if (Array.isArray(s.categories) && s.categories.length) {
      clause += ` AND catName IN (${s.categories.map(() => "?").join(",")})`;
      params.push(...s.categories);
    }
    return `(${clause})`;
  }).join(" OR ");
}

function priceRow(row, dbName, pricing) {
  const p = priceProduct(row.productOriginalPrice, pricing);
  const images = parseImages(row);
  return {
    productId: row.productId,
    dbName,
    productName: row.productName,
    productBrand: row.productBrand,
    subBrand: row.subBrand || null, // secondary/sub-brand from the global brand map
    catName: row.catName,
    sizes: parseSizes(row),
    thumbnail: row.featuredimg || images[0] || null,
    images,
    videoUrl: row.videoUrl || null,
    productShortDescription: row.productShortDescription,
    productDescription: row.productDescription,
    inStock: isInStock(row),
    price: p.price,
    mrp: p.mrp,
    savings_pct: p.savings_pct,
  };
}

// Public storefront URL of a product page — what an order should link to (NOT
// the scraped supplier productUrl). Prefers the platform subdomain in prod and a
// dev origin locally. STOREFRONT_DEV_URL overrides the localhost default.
export function productPageUrl(enr, dbName, productId) {
  const platform = (process.env.PLATFORM_HOST || "").replace(/^\.+|\.+$/g, "");
  if (platform) return `https://${enr.slug}.${platform}/p/${dbName}/${productId}`;
  const dev = (process.env.STOREFRONT_DEV_URL || "http://localhost:5175").replace(/\/+$/, "");
  return `${dev}/p/${dbName}/${productId}?store=${enr.slug}`;
}

// The storefront pay page for an order (finish-payment reminders link here).
export function storePayUrl(enr, orderNo) {
  const platform = (process.env.PLATFORM_HOST || "").replace(/^\.+|\.+$/g, "");
  if (platform) return `https://${enr.slug}.${platform}/pay/${encodeURIComponent(orderNo)}`;
  const dev = (process.env.STOREFRONT_DEV_URL || "http://localhost:5175").replace(/\/+$/, "");
  return `${dev}/pay/${encodeURIComponent(orderNo)}?store=${enr.slug}`;
}

function buildWhatsAppUrl(whatsapp, orderNo, items, total, address, storeName) {
  const inr = (n) => "₹" + Math.round(Number(n) || 0).toLocaleString("en-IN");
  const L = [];
  L.push(`🛍️ *${storeName || "New order"}*`);
  L.push(`Order *${orderNo}*`);
  L.push("━━━━━━━━━━━━━");
  L.push("");
  items.forEach((li, i) => {
    L.push(`*${i + 1}. ${li.product_name}*`);
    L.push(`   ${li.size ? `Size ${li.size}  ·  ` : ""}Qty ${li.qty}  ·  ${inr(li.line_total)}`);
    if (li.page_url) L.push(`   🔗 ${li.page_url}`);
    L.push("");
  });
  L.push("━━━━━━━━━━━━━");
  L.push(`💰 *Total: ${inr(total)}*`);
  L.push("");
  L.push("📦 *Deliver to*");
  L.push(address.name);
  L.push(`${address.line1}${address.line2 ? ", " + address.line2 : ""}`);
  L.push(`${address.city}, ${address.state} - ${address.pincode}`);
  L.push(`📞 ${address.phone}`);
  L.push("");
  L.push("Please confirm my order 🙏");
  const phone = String(whatsapp).replace(/[^\d]/g, "");
  return `https://api.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(L.join("\n"))}`;
}

// ============================================================ config

// GET /store/:slug/config — branding pack + which categories this vendor sells.
// The SPA's first call; everything vendor-varying renders from this response.
router.get("/:slug/config", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  // The heavy part (branding + payment + categories, ~5 Postgres queries) is the
  // same for every visitor and only changes on settings/gateway edits, so cache
  // it. The request-specific gating (live/preview/preview_required) is cheap and
  // added fresh below from resolveStore's per-request flags.
  const base = await cached(`${enr.id}:config`, () => computeConfig(enr));
  res.json({ ...base, live: !!req.storeIsLive, preview: !req.storeIsLive, preview_required: !req.storeUnlocked });
}));

export async function computeConfig(enr) {
  const site = await loadSiteSettings(enr.id);
  // Payment: platform-mode stores collect to the PLATFORM UPI (admin verifies);
  // direct-mode stores collect to their OWN UPI (vendor verifies). The screenshot
  // always goes to the store's WhatsApp either way.
  const enrRow = (await query(`select payout_mode, store_gateway from enrollments where id=$1`, [enr.id])).rows[0] || {};
  const payoutMode = enrRow.payout_mode || "platform";
  // WhatsApp-only: the admin forced it (enr.payment_locked), or the vendor chose
  // it (site.payment_mode). No online collection — buyer finalises on WhatsApp.
  const whatsappOnly = !!enr.payment_locked || site.payment_mode === "whatsapp";
  const platformUpi = (!whatsappOnly && payoutMode === "platform") ? await getPlatformUpi() : null;
  // Effective collector: 'whatsapp' wins; else the active gateway (pay0|razorpay)
  // when the site uses gateway collection AND it's configured; otherwise manual UPI.
  // `method` carries the provider id; `flow` is what the storefront branches on
  // ('gateway' redirects, 'upi' shows the QR, 'whatsapp' confirms on chat).
  let method = "upi";
  if (whatsappOnly) method = "whatsapp";
  else if ((enrRow.store_gateway || "pay0") !== "upi") {
    try {
      const gw = await gatewayFor(enr.id);
      const enabled = gw.isOwn || (await getActiveProvider()).enabled;
      if (enabled) method = gw.id; // 'pay0' | 'razorpay'
    } catch { /* stay upi */ }
  }
  const flow = method === "whatsapp" ? "whatsapp" : (method === "upi" ? "upi" : "gateway");
  const payment = {
    mode: payoutMode,
    method,
    flow,
    // No UPI in WhatsApp-only mode, so the storefront shows no pay step anywhere.
    upi_id: whatsappOnly ? null : (payoutMode === "platform" ? (platformUpi.upi_id || null) : (site.upi_id || null)),
    upi_name: whatsappOnly ? null : (payoutMode === "platform" ? (platformUpi.upi_name || null) : (site.upi_name || null)),
    whatsapp: site.whatsapp || null,
  };
  const dbRows = (await query(
    `select distinct s.category as db_name
       from enrollment_sources es join sources s on s.id = es.source_id
      where es.enrollment_id = $1`,
    [enr.id]
  )).rows;

  // Category order carries NO built-in priority — it follows the vendor's nav
  // config when they've set one, else the store's own (DB) order. So the
  // "first/default category" everything falls back to is the vendor's choice.
  let categories = dbRows.map((r) => r.db_name);
  const navItems = (site.nav && Array.isArray(site.nav.items)) ? site.nav.items : [];
  if (navItems.length) {
    const rank = new Map(navItems.map((it, i) => [it.category, i]));
    categories = [...categories].sort((a, b) => (rank.has(a) ? rank.get(a) : 999) - (rank.has(b) ? rank.get(b) : 999));
  }

  return {
    slug: enr.slug,
    store_name: site.store_name || enr.slug,
    logo_url: site.logo_url || null,
    favicon_url: site.favicon_url || null,
    theme: site.theme || {},
    whatsapp: site.whatsapp || null,
    // UPI collection — the storefront builds the pay QR/deep link from these.
    // Any UPI handle works (PhonePe/GPay/Paytm are all just VPAs); blank = no
    // UPI step, checkout falls back to WhatsApp-only.
    upi_id: site.upi_id || null,
    upi_name: site.upi_name || null,
    payment_position: site.payment_position || "after", // 'after' | 'before' address
    payment, // { mode, upi_id, upi_name, whatsapp } — which UPI the buyer pays
    // Checkout methods (prepaid / cod / semicod) the vendor enabled, + fee/advance
    // config, so the storefront can show the chooser and price each option.
    checkout: {
      methods: enabledMethods(site.checkout || {}),
      default: resolveMethod(null, site.checkout || {}),
      cod_fee: Number((site.checkout || {}).cod_fee) || 0,
      prepaid_discount: Number((site.checkout || {}).prepaid_discount) || 0,
      advance_type: (site.checkout || {}).advance_type === "fixed" ? "fixed" : "percent",
      advance_value: Number((site.checkout || {}).advance_value) || 0,
    },

    email: site.email || null,
    phone: site.phone || null,
    address: site.address || {},
    social_urls: site.social_urls || {},
    hero: site.hero || {},
    announcement: site.announcement || "",
    about: site.about || "",
    // Vendor-toggled product-page blocks (shipping strip, trust badges, info
    // accordions, "how it works" steps, prepaid banner). See product_page.sql.
    product_page: publicProductPage(site.product_page),
    offer_popup: site.offer_popup || {},
    policies: site.policies || {},
    sections: Array.isArray(site.sections) ? site.sections : [],
    preset: site.preset || null,
    analytics: site.analytics || {},
    reviews: Array.isArray(site.reviews) ? site.reviews : [],
    categories,
    nav: site.nav && typeof site.nav === "object" ? site.nav : {},
  };
}

// GET /:slug/og -> tiny payload for social share previews (the edge Worker injects
// these into the storefront HTML for crawlers, so a shared link shows the STORE's
// name + logo instead of the generic "Storefront" default). Public, cacheable.
router.get("/:slug/og", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const site = await loadSiteSettings(enr.id);
  const name = site.store_name || enr.slug;
  const desc = (site.hero && site.hero.subtitle) || site.about || `Shop ${name} — curated, quality-checked, delivered.`;
  res.set("Cache-Control", "public, max-age=300");
  res.json({
    title: name,
    description: String(desc).replace(/\s+/g, " ").trim().slice(0, 200),
    image: site.logo_url || site.favicon_url || null,
    favicon: site.favicon_url || site.logo_url || null,
  });
}));

// POST /:slug/preview-unlock { password } -> preview token if it matches the
// store's shareable preview password. Lets a not-yet-live store be viewed.
router.post("/:slug/preview-unlock", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  if (req.storeIsLive) return res.json({ token: null, live: true }); // already public
  const { password } = req.body || {};
  const site = await loadSiteSettings(enr.id);
  const expected = (site.preview_password || "").trim();
  if (!expected || String(password || "").trim() !== expected)
    return res.status(401).json({ error: "Wrong preview password" });
  res.json({ token: signPreviewToken(enr.id) });
}));

// POST /:slug/track  { event, product_id?, db_name?, value?, session_id?, meta? }
// First-party analytics beacon. Fire-and-forget from the storefront. Records for
// any UNLOCKED store — live, or a demo/draft store being previewed with a valid
// preview token — so the admin sees traffic on demo sites too. resolveStore has
// already 401'd anyone without access, so reaching here means the store is viewable.
const TRACK_EVENTS = new Set([
  "page_view", "page_leave", "click", "impression",
  "view_item", "add_to_cart", "begin_checkout", "search", "purchase",
]);
const MAX_BATCH = 100;
// Clamp a client timestamp into a sane window so clock skew / tampering can't
// write far-future or ancient rows; falls back to "now".
function clampTs(t) {
  const n = Number(t), now = Date.now();
  const ms = Number.isFinite(n) ? Math.min(now + 5 * 60000, Math.max(now - 24 * 3600000, n)) : now;
  return new Date(ms).toISOString();
}
function cleanEvent(e) {
  if (!e || !TRACK_EVENTS.has(e.event)) return null;
  return {
    event: e.event,
    product_id: e.product_id ? String(e.product_id).slice(0, 64) : null,
    db_name: e.db_name ? String(e.db_name).slice(0, 64) : null,
    value: Number(e.value) || null,
    meta: e.meta && typeof e.meta === "object" ? e.meta : {},
    path: e.path ? String(e.path).slice(0, 300) : null,
    created_at: clampTs(e.t),
  };
}

// Who/where columns (visitor id, logged-in customer, location, device) appended to
// a store_events insert — only once the analytics_visitors.sql migration is applied,
// so tracking never breaks on a database that doesn't have them yet.
async function audienceInsert(req, start) {
  if (!(await hasAudienceCols())) return { cols: "", placeholders: "", values: [] };
  const p = audienceParams(audienceOf(req.body, req.headers["user-agent"], req.customer?.sub), start);
  return { cols: `, ${AUDIENCE_COLS}`, placeholders: `, ${p.placeholders}`, values: p.values };
}

router.post("/:slug/track", resolveStore, identifyCustomer, asyncH(async (req, res) => {
  if (!req.storeUnlocked) return res.json({ ok: true, skipped: true });
  const { event, product_id, db_name, value, session_id, meta, path } = req.body || {};
  if (!TRACK_EVENTS.has(event)) return res.status(400).json({ error: "unknown event" });
  const aud = await audienceInsert(req, 9);
  await query(
    `insert into store_events (enrollment_id, event, product_id, db_name, value, session_id, meta, path${aud.cols})
     values ($1,$2,$3,$4,$5,$6,$7,$8${aud.placeholders})`,
    [req.storeEnrollment.id, event, product_id ? String(product_id).slice(0, 64) : null,
     db_name ? String(db_name).slice(0, 64) : null, Number(value) || null,
     session_id ? String(session_id).slice(0, 64) : null,
     meta && typeof meta === "object" ? meta : {}, path ? String(path).slice(0, 300) : null, ...aud.values]
  );
  res.json({ ok: true });
}));

// POST /:slug/track-batch  { session_id, events:[{event,product_id,db_name,value,meta,path,t}] }
// Bulk-ingest a batch of behaviour events in ONE insert. The storefront queues
// events and flushes here (keepalive fetch) every few seconds and on tab-hide, so
// detailed click + impression tracking stays cheap: one request, one insert.
router.post("/:slug/track-batch", resolveStore, identifyCustomer, asyncH(async (req, res) => {
  if (!req.storeUnlocked) return res.json({ ok: true, skipped: true });
  const sid = req.body?.session_id ? String(req.body.session_id).slice(0, 64) : null;
  const raw = Array.isArray(req.body?.events) ? req.body.events.slice(0, MAX_BATCH) : [];
  const rows = raw.map(cleanEvent).filter(Boolean);
  if (!rows.length) return res.json({ ok: true, inserted: 0 });
  const aud = await audienceInsert(req, 4);
  await query(
    `insert into store_events (enrollment_id, event, product_id, db_name, value, session_id, meta, path, created_at${aud.cols})
     select $1, e.event, e.product_id, e.db_name, e.value, $2, e.meta, e.path, e.created_at${aud.placeholders}
       from jsonb_to_recordset($3::jsonb) as e(
         event text, product_id text, db_name text, value numeric, meta jsonb, path text, created_at timestamptz)`,
    [req.storeEnrollment.id, sid, JSON.stringify(rows), ...aud.values]
  );
  res.json({ ok: true, inserted: rows.length });
}));

// ============================================================ products

// Builds the shared WHERE for a listing/facets query from the request:
// source allow-list + stock + text + brand + displayed-price range. Returns
// { where, params, priceExpr } — priceExpr is the marked-up-price SQL used by
// the price filter and the price sort.
function buildListingWhere(req, catSources, pricing, brandRaws) {
  const q = (req.query.q || "").toString().trim().toLowerCase();
  const stock = req.query.stock === "in" ? "in" : req.query.stock === "out" ? "out" : "in"; // hide OOS by default
  // brandRaws (precomputed): the requested brands expanded to their raw variants
  // via the global brand map, so filtering by a canonical brand catches every
  // scraped spelling. Falls back to the literal query values.
  const brands = Array.isArray(brandRaws) ? brandRaws
    : [].concat(req.query.brand || []).flatMap((b) => String(b).split(",").map((x) => x.trim()).filter(Boolean));
  const priceMin = parseFloat(req.query.price_min);
  const priceMax = parseFloat(req.query.price_max);

  const params = [];
  const where = [`(${sourceClauseSql(catSources, params)})`];
  const priceExpr = priceSqlExpr(pricing);

  // a scrape that missed the price stores NULL/0 — never list a ₹0 product
  // (the order path already rejects it, so it could only frustrate a shopper)
  where.push(`CAST(productOriginalPrice AS REAL) > 0`);
  if (stock === "in") where.push(`${AVAIL_TEXT} IN ('1','true')`);
  else if (stock === "out") where.push(`${AVAIL_TEXT} NOT IN ('1','true')`);
  if (q) { where.push(`LOWER(productName) LIKE ?`); params.push(`%${q}%`); }
  if (brands.length) {
    where.push(`(${brands.map(() => `LOWER(productBrand) = ?`).join(" OR ")})`);
    params.push(...brands.map((b) => b.toLowerCase()));
  }
  if (isFinite(priceMin)) { where.push(`${priceExpr} >= ?`); params.push(priceMin); }
  if (isFinite(priceMax)) { where.push(`${priceExpr} <= ?`); params.push(priceMax); }

  // sub-category filter (?cat=): the DB stores RAW catNames; the vendor's map
  // rewrites them to canonicals. So filter by every raw whose canonical matches
  // the requested sub-category, plus the literal value (covers unmapped names).
  const subcat = (req.query.cat || "").toString().trim();
  if (subcat) {
    const raws = new Set([subcat]);
    for (const s of catSources) for (const [raw, canon] of Object.entries(s.catMap || {})) if (canon === subcat) raws.add(raw);
    where.push(`catName IN (${[...raws].map(() => "?").join(",")})`);
    params.push(...raws);
  }

  // size filter (?size=40,41): sizeName is a JSON array string like '["40","41"]'
  // — match any selected size as a substring of that array.
  const sizes = [].concat(req.query.size || []).flatMap((s) => String(s).split(",").map((x) => x.trim()).filter(Boolean));
  if (sizes.length) {
    where.push(`(${sizes.map(() => `sizeName LIKE ?`).join(" OR ")})`);
    params.push(...sizes.map((s) => `%"${s}"%`));
  }

  return { where: where.join(" AND "), params, priceExpr };
}

// requested brand(s) → their raw scraped variants via the global brand map.
// null = no brand filter. sub_brand is a list of "Primary::Secondary" pairs, so
// each brand narrows to ONLY its selected sub-brands while brands with no
// sub-brand selected still match in full. Deduped, lowercased.
async function expandBrands(req) {
  const brands = [].concat(req.query.brand || []).flatMap((b) => String(b).split(",").map((x) => x.trim()).filter(Boolean));
  if (!brands.length) return null;
  const subsByBrand = new Map(); // primary -> [secondary, ...]
  for (const pair of [].concat(req.query.sub_brand || []).flatMap((b) => String(b).split(",").map((x) => x.trim()).filter(Boolean))) {
    const [b, s] = pair.split("::");
    if (b && s) { if (!subsByBrand.has(b)) subsByBrand.set(b, []); subsByBrand.get(b).push(s); }
  }
  const parts = await Promise.all(brands.map(async (b) => {
    const subs = subsByBrand.get(b);
    if (subs && subs.length) return (await Promise.all(subs.map((s) => rawBrandsForSub(b, s)))).flat();
    return rawBrandsFor(b);
  }));
  return [...new Set(parts.flat().map((x) => x.toLowerCase()))];
}

const SORTS = {
  featured: "productId ASC",
  newest: "productDateCreation DESC, productId DESC",
  price_asc: "__PRICE__ ASC, productId ASC",
  price_desc: "__PRICE__ DESC, productId ASC",
};

// GET /store/:slug/products?category=&q=&stock=&brand=&price_min=&price_max=&sort=&page=&limit=
// Page-based (1-indexed) so sort + filters compose cleanly. OOS hidden by default.
router.get("/:slug/products", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const limit = Math.min(parseInt(req.query.limit, 10) || 24, 100);
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const offset = (page - 1) * limit;

  const allSources = await loadVendorSources(enr.id);
  if (!allSources.length) return res.json({ page, count: 0, hasMore: false, results: [] });

  const site = await loadSiteSettings(enr.id);
  const category = (req.query.category || "").toString();
  const brandRaws = await expandBrands(req); // global brand map: canonical → raw variants

  // "all" = mix products from EVERY category the store sells (each category is
  // its own SQLite file). Query each, map to display rows, then interleave
  // (featured/newest) or globally sort (price) and page over the merged set.
  if (category === "all") {
    const dbNames = [...new Set(allSources.map((s) => s.db_name))];
    const need = offset + limit + 1; // enough to fill this page + know if there's more
    const lists = await Promise.all(dbNames.map(async (db) => {
      const catSrc = allSources.filter((s) => s.db_name === db);
      const { where, params, priceExpr } = buildListingWhere(req, catSrc, site.pricing, brandRaws);
      const order = (SORTS[req.query.sort] || SORTS.featured).replace("__PRICE__", priceExpr);
      const rows = await runReadonly(db, `SELECT * FROM PRODUCTS WHERE ${where} ORDER BY ${order} LIMIT ?`, [...params, need]).catch(() => []);
      await applyBrandToRows(rows);
      return rows.map((r) => priceRow(applyCatMap(r, catSrc), db, site.pricing));
    }));
    let merged;
    const sort = req.query.sort;
    if (sort === "price_asc") merged = [].concat(...lists).sort((a, b) => a.price - b.price);
    else if (sort === "price_desc") merged = [].concat(...lists).sort((a, b) => b.price - a.price);
    else { // featured/newest → round-robin so categories are visibly mixed, not grouped
      merged = [];
      for (let i = 0; merged.length < lists.reduce((n, l) => n + l.length, 0); i++) {
        for (const l of lists) if (l[i]) merged.push(l[i]);
      }
    }
    const pageRows = merged.slice(offset, offset + limit);
    return res.json({ page, count: pageRows.length, hasMore: merged.length > offset + limit, results: pageRows });
  }

  const dbName = category || allSources[0].db_name || "";
  const catSources = allSources.filter((s) => s.db_name === dbName);
  if (!catSources.length) return res.json({ page, count: 0, hasMore: false, results: [] });

  const { where, params, priceExpr } = buildListingWhere(req, catSources, site.pricing, brandRaws);
  const order = (SORTS[req.query.sort] || SORTS.featured).replace("__PRICE__", priceExpr);

  // fetch one extra row to know whether there's a next page without a COUNT(*)
  const sql = `SELECT * FROM PRODUCTS WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`;
  const rows = await runReadonly(dbName, sql, [...params, limit + 1, offset]).catch(() => []);
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  await applyBrandToRows(pageRows); // global brand map → canonical display brand
  res.json({ page, count: pageRows.length, hasMore, results: pageRows.map((r) => priceRow(applyCatMap(r, catSources), dbName, site.pricing)) });
}));

// GET /store/:slug/facets?category=  -> price bounds + brand list for the filter UI.
// Reflects the CURRENT source/stock scope so the slider never offers a price with
// no products behind it.
router.get("/:slug/facets", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const category = (req.query.category || "").toString();
  const subcat = (req.query.cat || "").toString().trim();
  res.json(await cached(`${enr.id}:facets:${category}:${subcat}`, () => computeFacets(enr, category, subcat)));
}));

export async function computeFacets(enr, category, subcat) {
  const allSources = await loadVendorSources(enr.id);
  if (!allSources.length) return { price_min: 0, price_max: 0, brands: [] };
  const site = await loadSiteSettings(enr.id);

  // "all" listing: merge price bounds across every category; skip the brand
  // list (brands aren't comparable across shoes+watches, so no brand filter).
  if (category === "all") {
    const priceExpr = priceSqlExpr(site.pricing);
    const dbNames = [...new Set(allSources.map((s) => s.db_name))];
    const boundsPer = await Promise.all(dbNames.map(async (db) => {
      const catSrc = allSources.filter((s) => s.db_name === db);
      const p = [];
      const scope = `(${sourceClauseSql(catSrc, p)}) AND ${AVAIL_TEXT} IN ('1','true') AND CAST(productOriginalPrice AS REAL) > 0`;
      return (await runReadonly(db, `SELECT MIN(${priceExpr}) lo, MAX(${priceExpr}) hi FROM PRODUCTS WHERE ${scope}`, p).catch(() => [{}]))[0] || {};
    }));
    const los = boundsPer.map((b) => b.lo).filter((n) => n != null);
    const his = boundsPer.map((b) => b.hi).filter((n) => n != null);
    return { price_min: Math.floor(los.length ? Math.min(...los) : 0), price_max: Math.ceil(his.length ? Math.max(...his) : 0), brands: [] };
  }

  const dbName = category || allSources[0].db_name || "";
  const catSources = allSources.filter((s) => s.db_name === dbName);
  if (!catSources.length) return { price_min: 0, price_max: 0, brands: [] };

  // scope = this category's sources + in-stock only (what a shopper can actually buy)
  const scopeParams = [];
  const scope = `(${sourceClauseSql(catSources, scopeParams)}) AND ${AVAIL_TEXT} IN ('1','true') AND CAST(productOriginalPrice AS REAL) > 0`;
  const priceExpr = priceSqlExpr(site.pricing);

  // Cascade: when a sub-category (?cat=) is picked, narrow the brand/size/price/
  // sub-brand facets to it (sub-categories themselves stay on the full category
  // so the shopper can switch). catScope adds the subcat clause to the base scope.
  const catParams = [...scopeParams];
  let catScope = scope;
  if (subcat) {
    const raws = new Set([subcat]);
    for (const s of catSources) for (const [raw, canon] of Object.entries(s.catMap || {})) if (canon === subcat) raws.add(raw);
    catScope = `${scope} AND catName IN (${[...raws].map(() => "?").join(",")})`;
    catParams.push(...raws);
  }

  const bounds = (await runReadonly(
    dbName,
    `SELECT MIN(${priceExpr}) lo, MAX(${priceExpr}) hi FROM PRODUCTS WHERE ${catScope}`,
    catParams
  ).catch(() => [{}]))[0] || {};

  const brandRows = await runReadonly(
    dbName,
    `SELECT productBrand AS brand, COUNT(*) n FROM PRODUCTS
      WHERE ${catScope} AND productBrand IS NOT NULL AND TRIM(productBrand) != ''
      GROUP BY LOWER(productBrand)
      HAVING n >= 2 AND LENGTH(productBrand) <= 60`,
    catParams
  ).catch(() => []);

  // Fold raw spellings into their canonical PRIMARY brand and, under each, the
  // SECONDARY (sub-)brands — one nested tree so the filter shows a brand with its
  // own collapsible list of sub-brands. Alphabetical throughout.
  const primMap = new Map(); // primary -> { count, subs: Map(secondary -> count) }
  for (const r of brandRows) {
    const info = await brandInfo(r.brand);
    const primary = (info && info.primary) || r.brand;
    const secondary = info && info.secondary;
    if (!primMap.has(primary)) primMap.set(primary, { count: 0, subs: new Map() });
    const e = primMap.get(primary);
    e.count += Number(r.n);
    if (secondary) e.subs.set(secondary, (e.subs.get(secondary) || 0) + Number(r.n));
  }
  // keep only clean canonical brands in the filter — unmapped raw/garbled
  // spellings (SKU junk) are dropped from the facet (products still show them).
  const primSet = await primaryBrandSet();
  const brands = [...primMap]
    .filter(([name]) => primSet.has(String(name).toLowerCase()))
    .map(([name, e]) => ({
      name, count: e.count,
      subBrands: [...e.subs].map(([n, c]) => ({ name: n, count: c })).sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 120);

  // sub-categories (canonical, via the vendor's category map) with in-stock counts
  // — on the FULL category (not narrowed) so the shopper can switch between them.
  const subRows = await runReadonly(
    dbName,
    `SELECT productFetchedFrom ff, catName, COUNT(*) n FROM PRODUCTS
      WHERE ${scope} AND catName IS NOT NULL AND TRIM(catName) != ''
      GROUP BY productFetchedFrom, catName`,
    scopeParams
  ).catch(() => []);
  const subMap = new Map();
  for (const r of subRows) {
    const src = catSources.find((s) => String(r.ff || "").includes(s.search_key));
    const canon = (src && src.catMap && src.catMap[r.catName]) || r.catName;
    subMap.set(canon, (subMap.get(canon) || 0) + Number(r.n));
  }
  const subcategories = [...subMap].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));

  // sizes: distinct values pulled from the JSON-array sizeName. ponytail: sampled
  // to 5000 rows to bound the scan — the size vocabulary is tiny (e.g. 36–47), so
  // a sample catches them all without reading every row in an 80k-product DB.
  const sizeRows = await runReadonly(
    dbName,
    `SELECT sizeName FROM PRODUCTS WHERE ${catScope} AND sizeName IS NOT NULL AND sizeName != '' AND sizeName != '[]' LIMIT 5000`,
    catParams
  ).catch(() => []);
  const sizeSet = new Set();
  for (const r of sizeRows) { try { for (const s of JSON.parse(r.sizeName) || []) if (s != null && String(s).trim()) sizeSet.add(String(s).trim()); } catch { /* skip */ } }
  const sizes = [...sizeSet].sort((a, b) => (parseFloat(a) - parseFloat(b)) || String(a).localeCompare(String(b))).slice(0, 60);

  return {
    price_min: Math.floor(bounds.lo || 0),
    price_max: Math.ceil(bounds.hi || 0),
    brands,
    subcategories,
    sizes,
  };
}

// GET /store/:slug/subcategories?category=  -> the vendor's sub-categories for a
// parent category: distinct in-stock catNames rewritten through the category map
// to their canonical names. Powers the menu dropdown under each category. Unmapped
// raw names are included unless the vendor hides them (site.nav.hide_unmapped).
router.get("/:slug/subcategories", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const category = (req.query.category || "").toString();
  if (!category || category === "all") return res.json({ subcategories: [] });
  const catSources = await loadVendorSources(enr.id, category);
  if (!catSources.length) return res.json({ subcategories: [] });
  const site = await loadSiteSettings(enr.id);
  const showUnmapped = !(site.nav && site.nav.hide_unmapped);

  const p = [];
  const scope = `(${sourceClauseSql(catSources, p)}) AND ${AVAIL_TEXT} IN ('1','true') AND CAST(productOriginalPrice AS REAL) > 0`;
  const rows = await runReadonly(
    category,
    `SELECT DISTINCT productFetchedFrom, catName FROM PRODUCTS WHERE ${scope} AND catName IS NOT NULL AND TRIM(catName) != ''`,
    p
  ).catch(() => []);
  const byName = new Map(); // display name -> was it mapped?
  for (const r of rows) {
    const src = catSources.find((s) => String(r.productFetchedFrom || "").includes(s.search_key));
    const canon = src && src.catMap && src.catMap[r.catName];
    if (!canon && !showUnmapped) continue;
    const name = canon || r.catName;
    if (!byName.has(name)) byName.set(name, !!canon);
  }
  res.json({ subcategories: [...byName].map(([name, mapped]) => ({ name, mapped })).sort((a, b) => a.name.localeCompare(b.name)) });
}));

// GET /store/:slug/menu — the full menu tree in one call:
//   primary category → secondary categories (canonical, in-stock) → brands
//     (canonical, in-stock). Vendor-curated featured brands are pinned first,
//     then auto-derived brands fill the rest ("both ways").
router.get("/:slug/menu", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  res.json(await cached(`${enr.id}:menu`, () => computeMenu(enr)));
}));

export async function computeMenu(enr) {
  const site = await loadSiteSettings(enr.id);
  const allSources = await loadVendorSources(enr.id);
  if (!allSources.length) return { menu: [] };
  const showUnmapped = !(site.nav && site.nav.hide_unmapped);
  const curated = Array.isArray(site.nav?.brands) ? site.nav.brands.filter((b) => b && b.brand) : [];
  const navItems = (site.nav && Array.isArray(site.nav.items)) ? site.nav.items : [];
  const labelOf = (db) => navItems.find((i) => i.category === db)?.label || (db.charAt(0).toUpperCase() + db.slice(1));

  // primary categories in the vendor's order. Hidden/catch-all dbs (e.g. "jd")
  // are never shown in the nav menu — their products still appear via search.
  let dbNames = [...new Set(allSources.map((s) => s.db_name))].filter((db) => String(db).trim().toLowerCase() !== "jd");
  if (navItems.length) {
    const rank = new Map(navItems.map((it, i) => [it.category, i]));
    dbNames = dbNames.sort((a, b) => (rank.has(a) ? rank.get(a) : 999) - (rank.has(b) ? rank.get(b) : 999));
  }

  const menu = [];
  for (const db of dbNames) {
    const catSrc = allSources.filter((s) => s.db_name === db);
    const p = [];
    const scope = `(${sourceClauseSql(catSrc, p)}) AND ${AVAIL_TEXT} IN ('1','true') AND CAST(productOriginalPrice AS REAL) > 0`;
    const rows = await runReadonly(
      db,
      `SELECT productFetchedFrom ff, catName, productBrand brand, COUNT(*) n FROM PRODUCTS
        WHERE ${scope} AND catName IS NOT NULL AND TRIM(catName) != ''
        GROUP BY productFetchedFrom, catName, productBrand`,
      p
    ).catch(() => []);

    const bySub = new Map(); // canonical subcat -> Map(canonical brand -> count)
    const mappedSub = new Set(); // sub-cats that came from the vendor's category map
    for (const r of rows) {
      const src = catSrc.find((s) => String(r.ff || "").includes(s.search_key));
      const canonCat = (src && src.catMap && src.catMap[r.catName]);
      if (!canonCat && !showUnmapped) continue;
      const subName = canonCat || r.catName;
      if (canonCat) mappedSub.add(subName);
      if (!bySub.has(subName)) bySub.set(subName, new Map());
      if (r.brand && String(r.brand).trim()) {
        const brand = await canonicalBrand(r.brand);
        const bm = bySub.get(subName);
        bm.set(brand, (bm.get(brand) || 0) + Number(r.n));
      }
    }

    const curatedForDb = curated.filter((b) => b.category === db).map((b) => String(b.brand).toLowerCase());
    const subcategories = [...bySub].map(([name, bm]) => {
      let brands = [...bm].map(([bn, count]) => ({ name: bn, count }));
      brands.sort((a, b) => {
        const ac = curatedForDb.includes(a.name.toLowerCase()) ? 0 : 1;
        const bc = curatedForDb.includes(b.name.toLowerCase()) ? 0 : 1;
        return ac !== bc ? ac - bc : b.count - a.count;
      });
      return { name, mapped: mappedSub.has(name), brands: brands.slice(0, 12).map((b) => b.name) };
    }).sort((a, b) => a.name.localeCompare(b.name));

    menu.push({ category: db, label: labelOf(db), subcategories });
  }
  return { menu };
}

// GET /store/:slug/products/:dbName/:id — one product + similar items
router.get("/:slug/products/:dbName/:id", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const dbName = req.params.dbName;
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: "Invalid product id" });

  const catSources = await loadVendorSources(enr.id, dbName);
  if (!catSources.length) return res.status(404).json({ error: "Product not found" });

  const rows = await runReadonly(dbName, `SELECT * FROM PRODUCTS WHERE productId = ?`, [id]).catch(() => []);
  const row = rows[0];
  if (!row) return res.status(404).json({ error: "Product not found" });

  // tenant isolation: the row must actually belong to one of this vendor's
  // sources, not just be in the same shared category DB — otherwise any
  // productId in the file would leak across vendors who don't sell that source.
  if (!rowBelongsToSources(row, catSources)) return res.status(404).json({ error: "Product not found" });

  const site = await loadSiteSettings(enr.id);
  // The suggestions rail is gated by the SAME source allow-list as the listing.
  // Filtering on catName alone would surface other vendors' products out of the
  // shared category DB — priced with this vendor's markup, and every tile a dead
  // link, since the detail route above correctly rejects them.
  // OOS is excluded too: a shopper here is deciding whether to buy.
  const simParams = [];
  const simSourceSql = sourceClauseSql(catSources, simParams);
  const similar = await runReadonly(
    dbName,
    `SELECT * FROM PRODUCTS
      WHERE catName = ? AND productId != ? AND ${AVAIL_TEXT} IN ('1','true')
        AND (${simSourceSql})
      ORDER BY RANDOM() LIMIT 8`,
    [row.catName, id, ...simParams]
  ).catch(() => []);

  await applyBrandToRows([row, ...similar]); // global brand map → primary brand + sub-brand
  const product = priceRow(applyCatMap(row, catSources), dbName, site.pricing);
  res.json({
    product,
    boxes: offeredBoxes(site.product_page, { category: dbName, brand: product.productBrand, subcat: product.catName }),
    similar: similar.map((r) => priceRow(applyCatMap(r, catSources), dbName, site.pricing)),
  });
}));

// POST /store/:slug/products/:dbName/:id/refresh
// Public, tenant-scoped live re-scrape. Replaces the storefront's old call to
// /dev/update-single-product, which returned the RAW SQLite row (leaking
// productOriginalPrice = supplier cost, and productFetchedFrom = which supplier
// site) to every shopper's network tab, and blocked on Chrome with no dedupe.
// This one returns ONLY a status — never product data — and triggers the same
// rate-limited background scrape the plugin refresh uses. The SPA re-reads the
// product through the redacted detail endpoint afterwards to show fresh values.
router.post("/:slug/products/:dbName/:id/refresh", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const dbName = req.params.dbName;
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: "Invalid product id" });

  const catSources = await loadVendorSources(enr.id, dbName);
  if (!catSources.length) return res.status(404).json({ error: "Not found" });

  const product = await findProduct(id, dbName).catch(() => null);
  // ownership gate: only re-scrape a product this vendor actually sells
  if (!product || !rowBelongsToSources(product, catSources))
    return res.status(404).json({ error: "Not found" });

  // stale for a page view = older than 1h (vs the plugin's 3-day bulk window)
  const ts = parseInt(product.productLastUpdated, 10);
  const staleForView = Number.isFinite(ts) && Date.now() - ts >= STOREFRONT_STALE_MS;
  if (!staleForView) return res.json({ status: "fresh" });

  const key = dbName + ":" + id;
  const recentlyTried = lastAttempt.has(key) && Date.now() - lastAttempt.get(key) < RETRY_COOLDOWN_MS;
  if (!refreshing.has(key) && !recentlyTried && refreshing.size < MAX_INFLIGHT) {
    if (lastAttempt.size > 20000) lastAttempt.clear();
    refreshing.add(key);
    lastAttempt.set(key, Date.now());
    rescrape(product, dbName)
      .catch(() => {})
      .finally(() => refreshing.delete(key));
  }
  res.json({ status: "refreshing" });
}));

// ============================================================ customer auth

router.post("/:slug/auth/signup", resolveStore, asyncH(async (req, res) => {
  const { email, password, name, phone } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: "email and password required" });
  const em = String(email).toLowerCase().trim();
  const hash = await hashPassword(password);

  // If a guest account (from a past checkout) exists for this email, CLAIM it by
  // setting the password. If it already has a password, tell them to log in.
  const existing = (await query(
    `select id, password_hash from customers where enrollment_id=$1 and lower(email)=$2`,
    [req.storeEnrollment.id, em]
  )).rows[0];
  if (existing && existing.password_hash)
    return res.status(409).json({ error: "An account with this email already exists — please log in." });

  const row = existing
    ? (await query(
        `update customers set password_hash=$1, name=coalesce($2,name), phone=coalesce($3,phone)
         where id=$4 returning id, enrollment_id, email, name, phone`,
        [hash, name || null, phone || null, existing.id]
      )).rows[0]
    : (await query(
        `insert into customers (enrollment_id, email, password_hash, name, phone)
         values ($1,$2,$3,$4,$5) returning id, enrollment_id, email, name, phone`,
        [req.storeEnrollment.id, em, hash, name || null, phone || null]
      )).rows[0];
  res.json({ token: signCustomerToken(row), customer: row });
}));

router.post("/:slug/auth/login", resolveStore, asyncH(async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: "email and password required" });
  const em = String(email).toLowerCase().trim();

  // THIS store's own owner signing in with their portal credentials? Send them
  // to the portal instead of a customer session. Scoped to the enrollment's
  // owner (user_id) — a different store's owner or the platform admin who does
  // NOT own this store never gets bounced here; they're treated as a shopper.
  // Same bcryptjs scheme as portal/auth.js, so this hash compare is valid.
  const owner = (await query(
    `select password_hash from users where id=$1 and lower(email)=$2`,
    [req.storeEnrollment.user_id, em]
  )).rows[0];
  if (owner && owner.password_hash && (await comparePassword(password, owner.password_hash)))
    return res.json({ redirect_to_portal: true });

  const { rows } = await query(
    `select id, enrollment_id, email, name, phone, password_hash from customers
      where enrollment_id=$1 and email=$2`,
    [req.storeEnrollment.id, em]
  );
  const customer = rows[0];
  // an unclaimed guest account (auto-created at checkout) has no password yet
  if (customer && !customer.password_hash)
    return res.status(409).json({ error: "You checked out as a guest with this email. Sign up to set a password and claim your account." });
  if (!customer || !(await comparePassword(password, customer.password_hash)))
    return res.status(401).json({ error: "Invalid credentials" });
  delete customer.password_hash;
  res.json({ token: signCustomerToken(customer), customer });
}));

// ============================================================ account: profile + addresses

router.get("/:slug/me", resolveStore, identifyCustomer, requireCustomer, asyncH(async (req, res) => {
  const customer = (await query(`select id, email, name, phone from customers where id=$1`, [req.customer.sub])).rows[0];
  const addresses = (await query(
    `select * from customer_addresses where customer_id=$1 order by is_default desc, created_at desc`,
    [req.customer.sub]
  )).rows;
  res.json({ customer, addresses });
}));

router.post("/:slug/me/addresses", resolveStore, identifyCustomer, requireCustomer, asyncH(async (req, res) => {
  const { label, name, phone, line1, line2, city, state, pincode, is_default } = req.body || {};
  if (!name || !phone || !line1 || !city || !state || !pincode)
    return res.status(400).json({ error: "name, phone, line1, city, state, pincode required" });
  if (is_default) await query(`update customer_addresses set is_default=false where customer_id=$1`, [req.customer.sub]);
  const { rows } = await query(
    `insert into customer_addresses (customer_id,label,name,phone,line1,line2,city,state,pincode,is_default)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning *`,
    [req.customer.sub, label || null, name, phone, line1, line2 || null, city, state, pincode, !!is_default]
  );
  res.json({ address: rows[0] });
}));

router.put("/:slug/me/addresses/:id", resolveStore, identifyCustomer, requireCustomer, asyncH(async (req, res) => {
  const { label, name, phone, line1, line2, city, state, pincode, is_default } = req.body || {};
  if (is_default) await query(`update customer_addresses set is_default=false where customer_id=$1`, [req.customer.sub]);
  const { rowCount, rows } = await query(
    `update customer_addresses set label=$1,name=$2,phone=$3,line1=$4,line2=$5,city=$6,state=$7,pincode=$8,is_default=$9
      where id=$10 and customer_id=$11 returning *`,
    [label || null, name, phone, line1, line2 || null, city, state, pincode, !!is_default, req.params.id, req.customer.sub]
  );
  if (!rowCount) return res.status(404).json({ error: "Address not found" });
  res.json({ address: rows[0] });
}));

router.delete("/:slug/me/addresses/:id", resolveStore, identifyCustomer, requireCustomer, asyncH(async (req, res) => {
  await query(`delete from customer_addresses where id=$1 and customer_id=$2`, [req.params.id, req.customer.sub]);
  res.json({ ok: true });
}));

// ============================================================ orders (WhatsApp checkout)

// POST /store/:slug/orders  — guest or logged-in. Body:
//   { items:[{product_id,db_name,qty,size?,box_id?}], address | address_id, buyer_name?, buyer_phone?, buyer_email?, note? }
// Re-fetches every item from its category DB and prices it here — the client's
// displayed price is never trusted for the charge. Saves the order, then hands
// back a prefilled WhatsApp link to the vendor's own number for the buyer to send.
router.post("/:slug/orders", resolveStore, identifyCustomer, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const { items, address, address_id, buyer_name, buyer_phone, buyer_email, note } = req.body || {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: "items required" });

  let shipTo = address;
  if (!shipTo && address_id && req.customer) {
    shipTo = (await query(
      `select * from customer_addresses where id=$1 and customer_id=$2`,
      [address_id, req.customer.sub]
    )).rows[0];
  }
  if (!shipTo || !shipTo.line1 || !shipTo.city || !shipTo.pincode)
    return res.status(400).json({ error: "A shipping address is required" });

  const name = buyer_name || shipTo.name;
  const phone = buyer_phone || shipTo.phone;
  if (!name || !phone) return res.status(400).json({ error: "Buyer name and phone required" });
  // fall back to the signed-in shopper's own address so the confirmation email
  // actually has somewhere to go (the storefront doesn't collect it separately)
  const email = buyer_email || (req.customer && req.customer.email) || null;

  const site = await loadSiteSettings(enr.id);
  if (!site.whatsapp) return res.status(400).json({ error: "This store hasn't set up WhatsApp checkout yet" });

  // The cart arrives from the browser, so every line has to be re-validated here:
  // the product must exist, be sold BY THIS VENDOR, and still be in stock. Without
  // the ownership gate this endpoint would price and sell any product in any
  // category file on the box — and an arbitrary db_name would reach path.join()
  // inside runReadonly(). Sources are grouped by db so this costs one query total.
  const allSources = await loadVendorSources(enr.id);
  const sourcesByDb = new Map();
  for (const s of allSources) {
    if (!sourcesByDb.has(s.db_name)) sourcesByDb.set(s.db_name, []);
    sourcesByDb.get(s.db_name).push(s);
  }

  const lineItems = [];
  for (const it of items) {
    const dbName = String(it.db_name || "");
    const productId = parseInt(it.product_id, 10);
    const qty = Math.max(1, parseInt(it.qty, 10) || 1);
    if (!dbName || !productId) return res.status(400).json({ error: "That cart contains an invalid item." });

    const catSources = sourcesByDb.get(dbName);
    if (!catSources) return res.status(400).json({ error: "This store doesn't sell one of those products." });

    // no .catch here on purpose: a DB error must fail the order loudly rather
    // than silently dropping a line and charging the shopper less than they saw.
    const rows = await runReadonly(dbName, `SELECT * FROM PRODUCTS WHERE productId=?`, [productId]);
    const row = rows[0];
    if (!row || !rowBelongsToSources(row, catSources))
      return res.status(400).json({ error: "This store doesn't sell one of those products." });
    if (!isInStock(row))
      return res.status(409).json({ error: `"${row.productName}" just went out of stock.` });

    const priced = priceProduct(row.productOriginalPrice, site.pricing);
    if (!priced.price || priced.price <= 0)
      return res.status(409).json({ error: `"${row.productName}" is not available to order right now.` });

    // Paid box: only the id comes from the browser. It must be one this store offers
    // on THIS product, and its price is read from the store's settings.
    let box = null;
    if (it.box_id) {
      const shown = applyCatMap({ ...row }, catSources);
      await applyBrandToRows([shown]);
      box = findBox(site.product_page, { category: dbName, brand: shown.productBrand, subcat: shown.catName }, it.box_id);
      if (!box) return res.status(409).json({ error: `The box you picked for "${row.productName}" is no longer available. Remove that item from your cart and add it again.` });
    }
    const unitPrice = round2(priced.price + (box ? box.price : 0));

    const images = parseImages(row);
    // Wholesale items carry their supplier + wholesale cost so payment-verify can
    // split the money (wholesaler gets cost, retailer gets the margin). A full
    // snapshot is frozen onto the order so later price/supplier changes never
    // rewrite history.
    const isWholesale = dbName === "wholesale";
    let sku = null; if (isWholesale) { try { sku = JSON.parse(row.wholesaleMeta || "{}").sku || null; } catch { /* ignore */ } }
    const costPrice = isWholesale ? (Number(row.productOriginalPrice) || null) : null;
    lineItems.push({
      product_id: String(productId), db_name: dbName,
      product_name: box ? `${row.productName} + ${box.title}` : row.productName, // shown by every order screen, email and label
      size: it.size ? String(it.size).slice(0, 40) : null,
      image_url: row.featuredimg || images[0] || null,
      page_url: productPageUrl(enr, dbName, productId), // storefront product page (not the supplier URL)
      unit_price: unitPrice, qty, line_total: round2(unitPrice * qty),
      supplier_enrollment_id: isWholesale ? (row.ownerEnrollmentId || null) : null,
      cost_price: costPrice,
      snapshot: {
        product_id: String(productId), db_name: dbName, name: row.productName, brand: row.productBrand || null,
        size: it.size || null, primary_cat: row.primaryCat || null, sub: row.catName || null, sku,
        mrp: row.productPriceWithoutDiscount || null, images, thumbnail: row.featuredimg || images[0] || null,
        sell_price: unitPrice, cost_price: costPrice, qty, line_total: round2(unitPrice * qty),
        margin: costPrice != null ? round2((unitPrice - costPrice) * qty) : null,
        box: box ? { id: box.id, title: box.title, price: box.price, image: box.image, url: box.url } : null,
        supplier_enrollment_id: isWholesale ? (row.ownerEnrollmentId || null) : null,
        supplier_source: row.productFetchedFrom || null, source_url: row.productUrl || null,
        description: row.productShortDescription || null,
      },
    });
  }
  if (!lineItems.length) return res.status(400).json({ error: "No valid items to order" });

  const subtotal = round2(lineItems.reduce((s, li) => s + li.line_total, 0));
  // Payment method (prepaid / cod / semicod) + the money split, from the vendor's
  // checkout config. resolveMethod guards against a disabled or unknown method.
  // WhatsApp-only stores collect nothing online here, so no COD fee / prepaid
  // discount applies — the order is a plain subtotal handed off to WhatsApp.
  const whatsappOnly = !!enr.payment_locked || site.payment_mode === "whatsapp";
  const checkoutCfg = whatsappOnly ? {} : (site.checkout || {});
  const method = whatsappOnly ? "prepaid" : resolveMethod(req.body?.payment_method, checkoutCfg);
  const pay = computeCheckout(subtotal, method, checkoutCfg);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Auto-create (or reuse) a customer account for guest checkouts so the order
    // is tracked under an account, and LOG THE BUYER IN afterwards by handing back
    // a session token. A guest account has no password ("unclaimed") until the
    // buyer signs up with the same email and sets one.
    //   - new email            -> create the account + issue a login token
    //   - existing UNCLAIMED    -> reuse it + issue a login token (they're a guest)
    //   - existing CLAIMED      -> attach the order, but NEVER issue a token on an
    //                              email alone (that would hijack a password-
    //                              protected account); the buyer must log in.
    let customerId = req.customer ? req.customer.sub : null;
    let loginToken = null;      // set when we can safely log the buyer in
    let accountExists = false;  // a password-protected account already owns this email
    const cleanEmail = email ? String(email).toLowerCase().trim() : null;
    if (!customerId && cleanEmail) {
      const existing = (await client.query(
        `select id, password_hash from customers where enrollment_id=$1 and lower(email)=lower($2)`, [enr.id, cleanEmail]
      )).rows[0];
      if (existing) {
        customerId = existing.id;
        if (existing.password_hash) accountExists = true;
        else loginToken = signCustomerToken({ id: existing.id, enrollment_id: enr.id, email: cleanEmail });
      } else {
        customerId = (await client.query(
          `insert into customers (enrollment_id, email, password_hash, name, phone)
           values ($1,$2,null,$3,$4) returning id`,
          [enr.id, cleanEmail, name, phone]
        )).rows[0].id;
        loginToken = signCustomerToken({ id: customerId, enrollment_id: enr.id, email: cleanEmail });
      }
    }

    const order = (await client.query(
      `insert into orders (enrollment_id, customer_id, buyer_name, buyer_phone, buyer_email, address, subtotal, total, note,
                           payment_method, online_amount, cod_due, cod_fee, prepaid_discount, fulfilment_mode)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, coalesce((select fulfilment_mode from enrollments where id=$1),'via_retailer'))
       returning id, order_no`,
      [enr.id, customerId, name, phone, email,
       JSON.stringify(shipTo), subtotal, pay.total, note || null,
       pay.method, pay.online_amount, pay.cod_due, pay.cod_fee, pay.prepaid_discount]
    )).rows[0];

    for (const li of lineItems) {
      await client.query(
        `insert into order_items (order_id, product_id, db_name, product_name, size, image_url, unit_price, qty, line_total, supplier_enrollment_id, cost_price, snapshot)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [order.id, li.product_id, li.db_name, li.product_name, li.size, li.image_url, li.unit_price, li.qty, li.line_total,
         li.supplier_enrollment_id || null, li.cost_price, JSON.stringify(li.snapshot || {})]
      );
    }
    await client.query("COMMIT");

    // Save a freshly-typed address to the buyer's address book so it prefills
    // next time. Only when they typed one (not a saved address_id) and we have a
    // customer; first address becomes the default. Best-effort — never blocks.
    if (customerId && !address_id && shipTo && shipTo.line1) {
      try {
        const existing = (await query(`select count(*)::int n from customer_addresses where customer_id=$1`, [customerId])).rows[0].n;
        const dupe = (await query(
          `select 1 from customer_addresses where customer_id=$1 and line1=$2 and city=$3 and pincode=$4`,
          [customerId, shipTo.line1, shipTo.city || "", shipTo.pincode || ""]
        )).rows.length;
        if (!dupe) await query(
          `insert into customer_addresses (customer_id, name, phone, line1, line2, city, state, pincode, is_default)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [customerId, name, phone, shipTo.line1, shipTo.line2 || null, shipTo.city || "", shipTo.state || "", shipTo.pincode || "", existing === 0]
        );
      } catch (e) { console.error("[order] save address book failed:", e.message); }
    }

    const wa_url = buildWhatsAppUrl(site.whatsapp, order.order_no, lineItems, pay.total, { ...shipTo, phone }, site.store_name || enr.slug);

    // Fire-and-forget order emails (WooCommerce-style). Never break checkout.
    const storeName = site.store_name || enr.slug;
    const storeContact = { name: storeName, email: site.email, phone: site.phone, whatsapp: site.whatsapp, address: site.address };
    const emailOrder = {
      order_no: order.order_no, total: pay.total, subtotal,
      payment_method: pay.method, online_amount: pay.online_amount, cod_due: pay.cod_due,
      address: { ...shipTo, phone }, buyer_name: name, buyer_phone: phone, buyer_email: email,
      payment_status: "unpaid",
    };
    if (email) sendCustomerOrderEmail({ to: email, brand: storeName, order: emailOrder, items: lineItems, kind: "placed", contact: storeContact });
    (async () => {
      try {
        // Vendor/admin new-order alert → the storefront's own email (site.email)
        // when set; otherwise the vendor account email.
        let notifyTo = site.email && String(site.email).trim();
        if (!notifyTo) {
          const vendor = (await query(`select u.email from users u join enrollments e on e.user_id=u.id where e.id=$1`, [enr.id])).rows[0];
          notifyTo = vendor?.email;
        }
        if (notifyTo) sendVendorOrderEmail({ to: notifyTo, brand: storeName, order: emailOrder, items: lineItems, storeName, contact: storeContact });
      } catch (e) { console.error("[order-email vendor] lookup failed:", e.message); }
    })();

    // Hand back a session when we could safely create/reuse an unclaimed account,
    // so the buyer is logged in right after checkout. account_exists tells the
    // storefront to invite them to log in to their existing (password) account.
    const loginCustomer = loginToken ? { id: customerId, email: cleanEmail, name, phone } : null;
    res.json({
      order_no: order.order_no, total: pay.total,
      payment_method: pay.method, online_amount: pay.online_amount, cod_due: pay.cod_due,
      cod_fee: pay.cod_fee, prepaid_discount: pay.prepaid_discount,
      order_token: signOrderToken(order.id), // unlocks the public order-view link
      wa_url, token: loginToken, customer: loginCustomer, account_exists: accountExists,
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}));

// Buyer marks an order as paid (tapped "send screenshot on WhatsApp"). This is a
// CLAIM, not verification — it flips payment_status unpaid->claimed so the pay
// page stops nagging on refresh, and pings whoever verifies (admin for platform
// -held stores, the vendor for direct). The real 'verified' is set later.
router.post("/:slug/orders/:orderNo/claim", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const o = (await query(
    `update orders set payment_status='claimed', updated_at=now()
      where enrollment_id=$1 and order_no=$2 and payment_status='unpaid' returning id, order_no`,
    [enr.id, req.params.orderNo]
  )).rows[0];
  // already claimed/verified is fine — just report success (idempotent for the UI)
  if (!o) return res.json({ ok: true, already: true });

  const site = await loadSiteSettings(enr.id);
  const mode = (await query(`select payout_mode, user_id from enrollments where id=$1`, [enr.id])).rows[0] || {};
  const label = `Payment claimed for ${o.order_no} (${site.store_name || enr.slug}) — verify it.`;
  if (mode.payout_mode === "platform") notifyFeed({ audience: "admin", type: "payment", title: label }).catch(() => {});
  else if (mode.user_id) notifyFeed({ user_id: mode.user_id, type: "payment", title: label }).catch(() => {});
  res.json({ ok: true });
}));

// A vendor's OWN Pay0 creds when their plan allows it and they've configured
// them; otherwise null → the platform's Pay0 account collects (and takes the fee).
async function gatewayCredsFor(enrId) {
  const r = (await query(
    `select e.gateway_config, (p.limits->>'allow_own_gateway')::boolean as allow_own
       from enrollments e left join plans p on p.id = e.plan_id where e.id=$1`, [enrId]
  )).rows[0] || {};
  if (r.allow_own && r.gateway_config && r.gateway_config.user_token) return r.gateway_config;
  return null;
}

// Resolve which gateway + creds collect for a store: a vendor's own (legacy Pay0)
// creds if configured, else the platform's active provider (pay0 OR razorpay).
// Returns { id, creds, isOwn }. Keeps the pay routes provider-agnostic.
async function gatewayFor(enrId) {
  const own = await gatewayCredsFor(enrId);
  if (own) return { id: "pay0", creds: own, isOwn: true };     // vendor's own Pay0 account
  const a = await getActiveProvider();
  if (a.id === "razorpay") return { id: "razorpay", creds: { key_id: a.api_key, key_secret: a.secret, base_url: a.base_url }, isOwn: false };
  return { id: "pay0", creds: null, isOwn: false };            // platform Pay0 (adapter falls back to active config)
}
const gwCreate = (id) => (id === "razorpay" ? rzpCreateOrder : pay0CreateOrder);
const gwCheck = (id) => (id === "razorpay" ? rzpCheckStatus : pay0CheckStatus);

// Start a Pay0 gateway payment for an order → { payment_url } to redirect to.
router.post("/:slug/orders/:orderNo/pay-start", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const o = (await query(
    `select id, order_no, total, online_amount, payment_method, buyer_phone, payment_status from orders where enrollment_id=$1 and order_no=$2`,
    [enr.id, req.params.orderNo]
  )).rows[0];
  if (!o) return res.status(404).json({ error: "Order not found" });
  if (["claimed", "verified"].includes(o.payment_status)) return res.status(400).json({ error: "This order is already paid." });
  // prepaid/semicod pay their online slice; a pure-COD order has nothing to collect online.
  const amount = Number(o.online_amount != null ? o.online_amount : o.total);
  if (!(amount > 0)) return res.status(400).json({ error: "This is a cash-on-delivery order — nothing to pay online." });
  const SELF = (process.env.SELF_URL || process.env.SERVER_URL || `https://${req.get("host")}`).replace(/\/+$/, "");
  const gw = await gatewayFor(enr.id);
  const r = await gwCreate(gw.id)({
    amount, orderId: `SO-${o.id}`, customerMobile: o.buyer_phone || "",
    redirectUrl: `${SELF}/store/pay0/callback?order=${o.id}`, remark: `${enr.slug} ${o.order_no}`,
    creds: gw.creds,
  });
  if (!r.ok || !r.payment_url) return res.status(502).json({ error: r.message || "Could not start the payment." });
  await query(`update orders set gateway_order_id=$2, gateway_payment_url=$3, channel='gateway' where id=$1`, [o.id, r.order_id, r.payment_url]);
  res.json({ payment_url: r.payment_url });
}));

// SPA poll after returning from the gateway: verify on success.
router.get("/:slug/orders/:orderNo/pay-verify", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const o = (await query(`select id, gateway_order_id, payment_status from orders where enrollment_id=$1 and order_no=$2`, [enr.id, req.params.orderNo])).rows[0];
  if (!o) return res.status(404).json({ error: "Order not found" });
  if (o.payment_status === "verified") return res.json({ paid: true });
  if (!o.gateway_order_id) return res.json({ paid: false });
  const gw = await gatewayFor(enr.id);
  const st = await gwCheck(gw.id)(o.gateway_order_id, gw.creds);
  if (st.paid) { await verifyOrderPayment(o.id, { utr: st.utr }); return res.json({ paid: true }); }
  res.json({ paid: false });
}));

// Public read-only order view — the "view your order" link in the buyer's
// payment WhatsApp. No login: the ?t= token (signed, bound to the order id)
// gates it so sequential order numbers can't be enumerated. Never returns
// supplier cost or source URLs — only buyer-facing fields.
router.get("/:slug/o/:orderNo", resolveStore, asyncH(async (req, res) => {
  const enr = req.storeEnrollment;
  const o = (await query(
    `select id, order_no, status, payment_status, created_at, buyer_name, buyer_phone,
            address, subtotal, total, payment_method, online_amount, cod_due, cod_fee, prepaid_discount
       from orders where enrollment_id=$1 and order_no=$2`,
    [enr.id, req.params.orderNo]
  )).rows[0];
  if (!o || !verifyOrderToken(req.query.t, o.id)) return res.status(404).json({ error: "Order not found" });
  const rawItems = (await query(
    `select product_id, db_name, product_name, size, image_url, unit_price, qty, line_total
       from order_items where order_id=$1`, [o.id]
  )).rows;
  const items = rawItems.map((it) => ({ ...it, page_url: productPageUrl(enr, it.db_name, it.product_id) }));
  res.json({ order: o, items });
}));

router.get("/:slug/me/orders", resolveStore, identifyCustomer, requireCustomer, asyncH(async (req, res) => {
  const { rows } = await query(
    `select id, order_no, status, payment_status, subtotal, total, payment_method, online_amount, cod_due, created_at from orders
      where enrollment_id=$1 and customer_id=$2 order by created_at desc`,
    [req.storeEnrollment.id, req.customer.sub]
  );
  res.json({ orders: rows });
}));

router.get("/:slug/me/orders/:orderNo", resolveStore, identifyCustomer, requireCustomer, asyncH(async (req, res) => {
  const order = (await query(
    `select * from orders where enrollment_id=$1 and customer_id=$2 and order_no=$3`,
    [req.storeEnrollment.id, req.customer.sub, req.params.orderNo]
  )).rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  // named columns, not *: the snapshot holds supplier cost and links the buyer must not see
  const items = (await query(
    `select id, product_id, db_name, product_name, size, image_url, unit_price, qty, line_total
       from order_items where order_id=$1`, [order.id]
  )).rows;
  // Only the leg that ends at the buyer, and never the parcel photos — those are
  // internal payout proof. A rejected proof isn't a shipment the buyer should see.
  const rawShip = (await query(
    `select courier, tracking_no, tracking_url, carrier_status, carrier_status_at, created_at from shipments
      where order_id=$1 and leg in ('retailer_to_customer','wholesaler_to_customer')
        and status <> 'rejected'
        and (tracking_no is not null or tracking_url is not null or carrier_status is not null)
      order by created_at`,
    [order.id]
  )).rows;
  // Carriers speak in codes ('ofd', 'rto'); the buyer gets the plain words.
  const shipments = rawShip.map((s) => ({ ...s, status_label: jdStatusLabel(s.carrier_status) }));
  res.json({ order, items, shipments });
}));

// The gateway (Pay0 or Razorpay) redirects the buyer here after payment; verify
// via the right adapter + bounce back to the store. Path kept as /pay0/callback
// for back-compat — it serves whichever gateway is active.
gatewayRouter.get("/pay0/callback", asyncH(async (req, res) => {
  const id = req.query.order;
  const o = id ? (await query(
    `select o.id, o.order_no, o.gateway_order_id, o.payment_status, o.enrollment_id, e.slug
       from orders o join enrollments e on e.id = o.enrollment_id where o.id=$1`, [id]
  )).rows[0] : null;
  if (!o) return res.redirect("/");
  if (o.payment_status !== "verified" && o.gateway_order_id) {
    try { const gw = await gatewayFor(o.enrollment_id); const st = await gwCheck(gw.id)(o.gateway_order_id, gw.creds); if (st.paid) await verifyOrderPayment(o.id, { utr: st.utr }); }
    catch (e) { console.error("[pay callback]", e.message); }
  }
  res.redirect(storePayUrl({ slug: o.slug }, o.order_no));
}));

export { gatewayRouter };
// --- Cache warming (precompute menu/facets so the FIRST hit is fast too) --------
// The in-memory cache makes repeat hits fast; these populate it ahead of the first
// visitor — after a scrape, and on boot — so nobody ever pays the cold recompute.
// A source is shared by only a handful of stores, so this is cheap.

// Populate the cache for one store: the menu plus the facets the home + category
// tabs hit (per category, "all", and the default no-category). Sub-category
// facets stay lazy (hit on drill-down, cached on first use). Never throws.
export async function warmStore(enr) {
  const id = typeof enr === "string" ? enr : enr.id;
  try {
    // config needs slug + payment_locked, so fetch the full row unless given it.
    const full = (typeof enr === "object" && enr.slug) ? enr
      : (await query(`select id, slug, payment_locked from enrollments where id=$1`, [id])).rows[0];
    if (!full) return;
    const dbs = [...new Set((await loadVendorSources(id)).map((s) => s.db_name))];
    await cached(`${id}:config`, () => computeConfig(full));
    await cached(`${id}:menu`, () => computeMenu(full));
    await cached(`${id}:facets::`, () => computeFacets(full, "", ""));
    await cached(`${id}:facets:all:`, () => computeFacets(full, "all", ""));
    for (const db of dbs) await cached(`${id}:facets:${db}:`, () => computeFacets(full, db, ""));
  } catch (err) { console.error("[warm] store", id, err.message); }
}

// After a source is scraped: drop and re-warm only the stores that use it (≤ a
// few). Warming runs in the background so the scrape's finally hook doesn't wait.
export async function warmAffectedByScrape(sourceId) {
  try {
    const { rows } = await query(`select enrollment_id from enrollment_sources where source_id=$1`, [sourceId]);
    for (const r of rows) { clearStoreCache(r.enrollment_id); warmStore(r.enrollment_id); }
  } catch (err) { console.error("[warm] affected", sourceId, err.message); }
}

// On boot: warm every live store (sequential — boot isn't latency-critical and
// this avoids a thundering herd of scans on a cold process). Never throws.
export async function warmActiveStores() {
  try {
    const { rows } = await query(`select id from enrollments where type='hosted' and status='active'`);
    for (const r of rows) await warmStore(r.id);
    console.log(`[warm] warmed ${rows.length} active store(s) on boot`);
  } catch (err) { console.error("[warm] boot", err.message); }
}

export default router;
