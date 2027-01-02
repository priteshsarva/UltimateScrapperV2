// Hosted storefronts: vendor self-serve (clientRouter) + admin overview (adminRouter).
//   app.use("/portal", clientRouter)         -> /portal/hosted-sites...
//   app.use("/portal/admin", adminRouter)    -> /portal/admin/hosted-sites, /portal/admin/orders
//
// A hosted site IS an enrollment (type='hosted'); approval/activation/expiry
// reuse the EXISTING /portal/admin/enrollments/:id/approve + /activate routes
// in adminRoutes.js untouched — this file only adds what's new: branding
// (site_settings) and orders. site_settings is created eagerly at request time
// (not on approve) so there's nothing to backfill when an admin approves.
import { Router } from "express";
import crypto from "crypto";
import dns from "dns/promises";
import { query } from "./db.js";
import { requireAuth, requireAdmin } from "./auth.js";
import { generateEnrollmentKey } from "./keys.js";
import { PRESETS } from "./storefrontPresets.js";
import { listSiteBrands, listSiteSubcategories, listSiteSubBrands, categoryOriginalUrls, productPageUrl, productSourceUrls } from "./storeRoutes.js";
import { listSiteRawCategories, saveSiteCategoryMapping } from "./categoryMap.js";
import { suggestCategoryMappings, applyCategoryMappings, applyDefaultCategoryMappings } from "./categoryAutoMap.js";
import { computeAudience, sessionFilterSql } from "./analyticsAudience.js";
import { clearStoreCache } from "./storeCache.js";
import { sendMail } from "./mailer.js";
import { sendCustomerOrderEmail } from "./orderEmails.js";
import { cfConfigured, createCustomHostname, getCustomHostname, deleteCustomHostname, dnsRecordsFor, isActive, statusOf, ensureWorkerRoute, deleteWorkerRoute } from "./cloudflareSaas.js";

// The platform's own wildcard base (e.g. "yourplatform.com"). Vendors reach
// their stores at <slug>.PLATFORM_HOST; a custom domain is anything else. Used
// to (a) refuse a vendor claiming a platform-owned name and (b) let resolveStore
// tell a platform subdomain from a real custom domain. Empty in local dev.
const PLATFORM_HOST = (process.env.PLATFORM_HOST || "").toLowerCase().replace(/^\.+|\.+$/g, "");
// Where a vendor points their own domain. Defaults to PLATFORM_HOST; set
// CUSTOM_DOMAIN_TARGET_IP for a clean apex A-record.
const CUSTOM_DOMAIN_TARGET = (process.env.CUSTOM_DOMAIN_TARGET || PLATFORM_HOST || "").toLowerCase().replace(/^\.+|\.+$/g, "");
const CUSTOM_DOMAIN_TARGET_IP = process.env.CUSTOM_DOMAIN_TARGET_IP || "";

// The copy-paste DNS records a vendor adds at their registrar to connect a domain.
function dnsRecords(domain, token) {
  const target = CUSTOM_DOMAIN_TARGET;
  let ip = CUSTOM_DOMAIN_TARGET_IP;
  if (!ip) { const m = /^(\d{1,3}(?:\.\d{1,3}){3})\./.exec(target); if (m) ip = m[1]; } // e.g. 43.204.135.214.sslip.io
  const recs = [
    { type: "TXT", host: `_spp-verify.${domain}`, value: token, note: "Verifies you own this domain" },
    { type: "CNAME", host: "www", value: target, note: "Points www.<domain> at your storefront" },
  ];
  recs.push(ip
    ? { type: "A", host: "@", value: ip, note: "Points the root domain at your storefront" }
    : { type: "CNAME", host: "@", value: target, note: "Root domain — use an ALIAS/ANAME record if your DNS supports it" });
  return recs;
}

function normalizeDomain(d) {
  if (!d) return null;
  let h = String(d).trim().toLowerCase();
  h = h.replace(/^https?:\/\//, "").replace(/^www\./, "");
  h = h.split("/")[0].split(":")[0].replace(/\.+$/, "").trim(); // strip path/port/trailing-dot
  return h || null;
}

// a real hostname, at least one dot, no spaces
const isHostname = (h) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h || "");

// is this domain the platform's own (its apex or any subdomain of it)?
const isPlatformDomain = (h) => !!PLATFORM_HOST && (h === PLATFORM_HOST || h.endsWith("." + PLATFORM_HOST));

function slugify(s) {
  return (String(s || "").toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)) || "store";
}

async function uniqueSlug(base) {
  let slug = base, n = 1;
  while ((await query(`select 1 from enrollments where slug=$1`, [slug])).rowCount) {
    slug = `${base}-${++n}`;
  }
  return slug;
}

const asyncH = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((e) => {
    console.error("hostedSiteRoutes error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: e.message });
  });

async function ownedSite(id, userId) {
  const r = (await query(`select id, user_id, slug from enrollments where id=$1 and type='hosted'`, [id])).rows[0];
  return r && r.user_id === userId ? r : null;
}

// Email the customer when an order's status changes (WooCommerce-style).
async function emailOrderStatus(orderId, status) {
  try {
    const order = (await query(`select * from orders where id=$1`, [orderId])).rows[0];
    if (!order || !order.buyer_email) return;
    const items = (await query(`select product_name, size, qty, unit_price, line_total from order_items where order_id=$1`, [orderId])).rows;
    const ss = (await query(`select store_name, email, phone, whatsapp, address from site_settings where enrollment_id=$1`, [order.enrollment_id])).rows[0] || {};
    const contact = { name: ss.store_name, email: ss.email, phone: ss.phone, whatsapp: ss.whatsapp, address: ss.address };
    sendCustomerOrderEmail({ to: order.buyer_email, brand: ss.store_name, order, items, kind: status, contact });
  } catch (e) { console.error("[order status email]", e.message); }
}

// Everything that has to happen when an order's status changes, from either the
// vendor's or the admin's screen. Both call this, so a cancellation can't reach the
// customer's inbox without also reaching the courier.
function onOrderStatusChanged(orderId, status) {
  emailOrderStatus(orderId, status);
  if (status === "cancelled") {
    // Fire-and-forget: a courier that is down must not block the status change.
    import("./jdwebship.js")
      .then(({ cancelOrderAtJd }) => cancelOrderAtJd(orderId))
      .then((r) => r?.ok && !r.nothing_to_cancel && console.log("[jd] cancelled shipments for order", orderId))
      .catch((e) => console.error("[jd] cancel:", e.message));
  }
}

// ============================================================ vendor

const clientRouter = Router();
clientRouter.use(requireAuth);

// POST /portal/hosted-sites  { store_name, slug? }  -> DRAFT hosted enrollment.
// Stays a draft (invisible to the admin queue) while the owner sets it up; the
// Submit endpoint below flips it to 'pending' for review.
clientRouter.post("/hosted-sites", asyncH(async (req, res) => {
  const { store_name, slug } = req.body || {};
  if (!store_name) return res.status(400).json({ error: "store_name required" });

  const finalSlug = await uniqueSlug(slugify(slug || store_name));
  const enr = (await query(
    `insert into enrollments (user_id, domain, type, slug, enrollment_key, status)
     values ($1,$2,'hosted',$3,$4,'draft')
     returning id, slug, status, created_at`,
    [req.user.sub, `${finalSlug}.hosted`, finalSlug, generateEnrollmentKey()]
  )).rows[0];

  // A shareable preview password so the owner can view/share the store before it
  // goes live (see /store/:slug/preview-unlock). Readable, not high-security.
  const previewPw = Math.random().toString(36).slice(2, 8);
  await query(
    `insert into site_settings (enrollment_id, store_name, preview_password) values ($1,$2,$3)`,
    [enr.id, store_name, previewPw]
  );
  res.json({ site: enr });
}));

// POST /portal/setup-requests  { message? }  -> "have your team set up my store (₹499)"
// lead. Emails the platform admin and drops the requester a confirmation note.
clientRouter.post("/setup-requests", asyncH(async (req, res) => {
  const u = (await query(`select email, name, mobile from users where id=$1`, [req.user.sub])).rows[0] || {};
  const message = String(req.body?.message || "").slice(0, 1000);
  const admin = process.env.ADMIN_EMAIL;
  if (admin) {
    await sendMail({
      to: admin,
      subject: "Professional store setup request (₹499)",
      text: `${u.name || "A client"} (${u.email || "?"}${u.mobile ? ", " + u.mobile : ""}) wants the team to set up their store for ₹499.\n\n${message || "(no message)"}`,
    }).catch((e) => console.error("setup-request mail failed:", e.message));
  }
  await query(
    `insert into notifications (user_id, type, text) values ($1,'system',$2)`,
    [req.user.sub, "Thanks! We got your request for professional store setup (₹499). Our team will reach out shortly."]
  ).catch(() => {});
  res.json({ ok: true });
}));

// POST /portal/hosted-sites/:id/submit  { plan_id? } -> draft -> pending
// (Submit for review). Stores the chosen plan on the enrollment so the admin
// approval → invoice flow bills the right tier.
clientRouter.post("/hosted-sites/:id/submit", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const planId = req.body?.plan_id || null;
  const row = (await query(
    `update enrollments set status='pending', plan_id=coalesce($2, plan_id)
      where id=$1 and status='draft' returning id, slug, status`,
    [req.params.id, planId]
  )).rows[0];
  if (!row) return res.status(409).json({ error: "Only a draft store can be submitted for review." });
  res.json({ site: row });
}));

// GET /portal/hosted-sites  -> my storefronts (+ custom domain state)
clientRouter.get("/hosted-sites", asyncH(async (req, res) => {
  const { rows } = await query(
    `select e.id, e.slug, e.status, e.expiry_date, e.created_at,
            e.custom_domain, e.custom_domain_verified_at, e.domain_verify_token, e.plan_id,
            e.payout_mode, e.fulfilment_mode, e.store_gateway, e.payment_locked,
            s.payment_mode,
            p.name as plan_name, p.limits as plan_limits,
            (p.limits->>'allow_payout_routing')::boolean as allow_payout_routing,
            (p.limits->>'allow_own_gateway')::boolean as allow_own_gateway,
            (exists (select 1 from enrollment_sources es where es.enrollment_id=e.id and es.source_id like 'ws_%')) as has_wholesale,
            s.store_name, s.logo_url, s.preview_password
       from enrollments e
       left join site_settings s on s.enrollment_id = e.id
       left join plans p on p.id = e.plan_id
      where (e.user_id=$1 or e.id=$2) and e.type='hosted'
      order by e.created_at desc`,
    // ?site=<id> — admin only: also return that store (any owner) so the admin
    // Storefronts screen can open its full editor.
    [req.user.sub, req.user.role === "admin" && /^[0-9a-f-]{36}$/i.test(String(req.query.site || "")) ? req.query.site : null]
  );
  // Attach the copy-paste DNS records for any unverified custom domain.
  for (const r of rows) {
    r.dns_records = (r.custom_domain && !r.custom_domain_verified_at && r.domain_verify_token)
      ? dnsRecords(r.custom_domain, r.domain_verify_token) : null;
    delete r.domain_verify_token;
  }
  res.json({ sites: rows });
}));

// GET /portal/hosted-orders?status=&site=  -> ALL orders across the client's
// hosted storefronts (shop-wise), each tagged with its store name + slug.
clientRouter.get("/hosted-orders", asyncH(async (req, res) => {
  const { status, site } = req.query;
  const params = [req.user.sub];
  let sql = `select o.*, e.slug, coalesce(s.store_name, e.slug) as store_name
               from orders o
               join enrollments e on e.id = o.enrollment_id
               left join site_settings s on s.enrollment_id = e.id
              where e.user_id = $1 and e.type = 'hosted'`;
  if (status) { params.push(status); sql += ` and o.status = $${params.length}`; }
  if (site) { params.push(site); sql += ` and e.id = $${params.length}`; }
  sql += ` order by o.created_at desc limit 500`;
  res.json({ orders: (await query(sql, params)).rows });
}));

// GET /portal/hosted-analytics  -> dashboard KPIs + a 30-day sales series across
// all the client's hosted storefronts.
clientRouter.get("/hosted-analytics", asyncH(async (req, res) => {
  const uid = req.user.sub;
  const totals = (await query(
    `select count(*)::int as orders,
            coalesce(sum(o.total),0) as sales,
            coalesce(sum(o.total) filter (where o.created_at::date = current_date),0) as today_sales,
            count(*) filter (where o.created_at::date = current_date)::int as today_orders,
            coalesce(sum(o.total) filter (where o.status <> 'cancelled'),0) as net_sales
       from orders o join enrollments e on e.id = o.enrollment_id
      where e.user_id = $1 and e.type = 'hosted'`,
    [uid]
  )).rows[0];
  const series = (await query(
    `select o.created_at::date as d, coalesce(sum(o.total),0) as sales, count(*)::int as orders
       from orders o join enrollments e on e.id = o.enrollment_id
      where e.user_id = $1 and e.type = 'hosted' and o.created_at >= current_date - interval '29 days'
      group by 1 order by 1`,
    [uid]
  )).rows;
  const sites = (await query(
    `select e.id, e.slug, e.status, coalesce(s.store_name, e.slug) as store_name,
            count(o.*)::int as order_count, coalesce(sum(o.total),0) as sales
       from enrollments e
       left join site_settings s on s.enrollment_id = e.id
       left join orders o on o.enrollment_id = e.id
      where e.user_id = $1 and e.type = 'hosted'
      group by e.id, e.slug, e.status, s.store_name
      order by e.created_at desc`,
    [uid]
  )).rows;
  res.json({ totals, series, sites });
}));

// Range: default last 30 days (inclusive); 'to' counts the whole end day.
function analyticsRange(q) {
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? q.to : new Date().toISOString().slice(0, 10);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? q.from : new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10);
  return { from, to };
}

// Robust analytics for ONE store (enrollmentId set) or ALL hosted stores combined
// (enrollmentId = null): KPIs, funnel, daily series, status breakdown, top
// products. Orders drive money (authoritative); store_events drive traffic/funnel.
async function computeSiteAnalytics(enrollmentId, from, to) {
  const P = [from, to];
  if (enrollmentId) P.push(enrollmentId); // $3
  // scope a column to the one store, or to every hosted store
  const scope = (col) => enrollmentId ? `${col} = $3` : `${col} in (select id from enrollments where type='hosted')`;
  const inRange = (col) => `${col} >= $1::date and ${col} < ($2::date + 1)`;

  const kpis = (await query(
    `select coalesce(sum(o.total),0) as revenue,
            coalesce(sum(o.total) filter (where o.status <> 'cancelled'),0) as net_revenue,
            count(*)::int as orders,
            count(*) filter (where o.status = 'cancelled')::int as cancelled,
            coalesce((select sum(oi.qty) from order_items oi join orders o2 on o2.id=oi.order_id
                       where ${scope("o2.enrollment_id")} and ${inRange("o2.created_at")}),0)::int as units
       from orders o where ${scope("o.enrollment_id")} and ${inRange("o.created_at")}`, P
  )).rows[0];

  const ev = (await query(
    `select event, count(*)::int as n from store_events
      where ${scope("enrollment_id")} and ${inRange("created_at")} group by event`, P
  )).rows;
  const evCount = (e) => (ev.find((r) => r.event === e) || {}).n || 0;
  const sessions = (await query(
    `select count(distinct session_id)::int as s from store_events
      where ${scope("enrollment_id")} and event='page_view' and ${inRange("created_at")}`, P
  )).rows[0].s;

  kpis.aov = kpis.orders ? +(kpis.revenue / kpis.orders).toFixed(2) : 0;
  kpis.sessions = sessions;
  kpis.pageviews = evCount("page_view");
  kpis.conversion_rate = sessions ? +((kpis.orders / sessions) * 100).toFixed(2) : 0;

  const funnel = {
    impression: evCount("impression"),
    view_item: evCount("view_item"),
    add_to_cart: evCount("add_to_cart"),
    begin_checkout: evCount("begin_checkout"),
    purchase: kpis.orders,
  };

  const oSeries = (await query(
    `select o.created_at::date as d, coalesce(sum(o.total),0) as revenue, count(*)::int as orders
       from orders o where ${scope("o.enrollment_id")} and ${inRange("o.created_at")} group by 1`, P
  )).rows;
  const sSeries = (await query(
    `select created_at::date as d, count(distinct session_id)::int as sessions from store_events
      where ${scope("enrollment_id")} and event='page_view' and ${inRange("created_at")} group by 1`, P
  )).rows;
  const byDay = new Map();
  for (const r of oSeries) byDay.set(String(r.d).slice(0, 10), { d: String(r.d).slice(0, 10), revenue: Number(r.revenue), orders: r.orders, sessions: 0 });
  for (const r of sSeries) {
    const k = String(r.d).slice(0, 10);
    byDay.set(k, { ...(byDay.get(k) || { d: k, revenue: 0, orders: 0 }), sessions: r.sessions });
  }
  const series = [...byDay.values()].sort((a, b) => a.d.localeCompare(b.d));

  const status_breakdown = (await query(
    `select status, count(*)::int as count, coalesce(sum(total),0) as total
       from orders where ${scope("enrollment_id")} and ${inRange("created_at")} group by status`, P
  )).rows;

  const top_products = (await query(
    `select oi.product_id, oi.db_name, max(oi.product_name) as name,
            sum(oi.qty)::int as units, coalesce(sum(oi.line_total),0) as revenue,
            count(distinct oi.order_id)::int as orders
       from order_items oi join orders o on o.id=oi.order_id
      where ${scope("o.enrollment_id")} and o.status <> 'cancelled' and ${inRange("o.created_at")}
      group by oi.product_id, oi.db_name order by revenue desc limit 15`, P
  )).rows;

  // What shoppers searched for (behaviour) — the query is stored in the event's
  // meta.q by the storefront search box.
  const top_searches = (await query(
    `select lower(trim(meta->>'q')) as q, count(*)::int as n
       from store_events
      where ${scope("enrollment_id")} and event='search' and ${inRange("created_at")}
        and coalesce(trim(meta->>'q'),'') <> ''
      group by 1 order by n desc limit 15`, P
  )).rows;

  // --- detailed behaviour rollups ---
  // Most-visited pages (which links users went to).
  const top_pages = (await query(
    `select path, count(*)::int as views, count(distinct session_id)::int as visitors
       from store_events
      where ${scope("enrollment_id")} and event='page_view' and ${inRange("created_at")}
        and coalesce(path,'') <> ''
      group by path order by views desc limit 15`, P
  )).rows;
  // Most-clicked things (which buttons/links users clicked).
  const top_clicks = (await query(
    `select trim(meta->>'label') as label, count(*)::int as n
       from store_events
      where ${scope("enrollment_id")} and event='click' and ${inRange("created_at")}
        and coalesce(trim(meta->>'label'),'') <> ''
      group by 1 order by n desc limit 15`, P
  )).rows;
  // Most-shown products (impressions), deduped per session.
  const top_impressions = (await query(
    `select product_id, db_name, max(meta->>'name') as name, count(distinct session_id)::int as impressions
       from store_events
      where ${scope("enrollment_id")} and event='impression' and ${inRange("created_at")}
        and product_id is not null
      group by product_id, db_name order by impressions desc limit 15`, P
  )).rows;
  // Engagement: avg session length, bounce rate (single-page sessions), avg time on page.
  const eng = (await query(
    `with s as (
       select session_id,
              extract(epoch from (max(created_at) - min(created_at)))::int as dur,
              count(*) filter (where event='page_view')::int as pv
         from store_events
        where ${scope("enrollment_id")} and ${inRange("created_at")} and session_id is not null
        group by session_id)
     select coalesce(round(avg(dur))::int,0) as avg_session_sec,
            coalesce(round(100.0*count(*) filter (where pv<=1)/nullif(count(*),0))::int,0) as bounce_pct
       from s`, P
  )).rows[0] || {};
  const tope = (await query(
    `select coalesce(round(avg((meta->>'duration_ms')::numeric)/1000)::int,0) as avg_page_sec
       from store_events
      where ${scope("enrollment_id")} and event='page_leave' and ${inRange("created_at")}
        and (meta->>'duration_ms') ~ '^[0-9]+$'`, P
  )).rows[0] || {};
  const engagement = {
    avg_session_sec: eng.avg_session_sec || 0,
    bounce_pct: eng.bounce_pct || 0,
    avg_page_sec: tope.avg_page_sec || 0,
  };

  return {
    range: { from, to }, kpis, funnel, series, status_breakdown, top_products, top_searches,
    top_pages, top_clicks, top_impressions, engagement,
  };
}

// --- visitor session explorer (per-visitor click-by-click timeline) ---
// Recent sessions with their shape: when, how long, how many events/clicks,
// where they landed. One row per anonymous session (tab).
// filter = { visitor?, customer? } narrows to one visitor's / one customer's sessions.
async function listSessions(enrollmentId, from, to, limit = 60, filter = null) {
  const params = [enrollmentId, from, to, limit];
  const extra = sessionFilterSql(filter, params);
  const { rows } = await query(
    `with ev as (
       select session_id, event, path, created_at,
              row_number() over (partition by session_id order by created_at) as rn
         from store_events
        where enrollment_id=$1 and session_id is not null
          and created_at >= $2::date and created_at < ($3::date + 1)${extra})
     select session_id,
            min(created_at) as started_at,
            max(created_at) as last_at,
            extract(epoch from (max(created_at)-min(created_at)))::int as duration_sec,
            count(*)::int as events,
            count(*) filter (where event='page_view')::int as pageviews,
            count(*) filter (where event='click')::int as clicks,
            bool_or(event='purchase') as converted,
            max(path) filter (where rn=1) as entry_path
       from ev group by session_id
      order by started_at desc limit $4`,
    params
  );
  return rows;
}
// The full ordered event stream for one session.
async function sessionTimeline(enrollmentId, sid, limit = 500) {
  const { rows } = await query(
    `select event, path, product_id, db_name, value, meta, created_at
       from store_events
      where enrollment_id=$1 and session_id=$2
      order by created_at asc limit $3`,
    [enrollmentId, String(sid), limit]
  );
  return rows;
}

// GET /portal/hosted-sites/:id/analytics?from=&to=  -> one store's report (owner).
clientRouter.get("/hosted-sites/:id/analytics", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const { from, to } = analyticsRange(req.query);
  res.json(await computeSiteAnalytics(req.params.id, from, to));
}));

// Owner: recent visitor sessions + one session's timeline.
clientRouter.get("/hosted-sites/:id/sessions", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const { from, to } = analyticsRange(req.query);
  res.json({ sessions: await listSessions(req.params.id, from, to, 60, req.query) });
}));
// Owner: who visited — visitors, logged-in users, and where they are (map).
clientRouter.get("/hosted-sites/:id/audience", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const { from, to } = analyticsRange(req.query);
  res.json(await computeAudience(req.params.id, from, to));
}));
clientRouter.get("/hosted-sites/:id/sessions/:sid", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  res.json({ events: await sessionTimeline(req.params.id, req.params.sid) });
}));

// PUT /portal/hosted-sites/:id/custom-domain  { domain: 'aquawatch.com' | '' }
// Vendor sets/clears the domain. Setting it issues a fresh verify token and
// resets verification — the vendor must prove control of the domain (TXT record
// or well-known file, see the verify route) before shoppers resolve through it.
clientRouter.put("/hosted-sites/:id/custom-domain", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const domain = normalizeDomain(req.body?.domain);

  if (domain) {
    if (!isHostname(domain)) return res.status(400).json({ error: "That doesn't look like a valid domain." });
    if (isPlatformDomain(domain)) return res.status(400).json({ error: "You can't claim a platform domain." });
  }

  const cur = (await query(
    `select custom_domain, custom_hostname_id from enrollments where id=$1 and type='hosted'`,
    [req.params.id]
  )).rows[0] || {};

  // Retire the old Cloudflare Custom Hostname + Worker route when the domain
  // changes or is cleared.
  if (cfConfigured() && cur.custom_domain && (!domain || domain !== cur.custom_domain)) {
    if (cur.custom_hostname_id) await deleteCustomHostname(cur.custom_hostname_id);
    await deleteWorkerRoute(cur.custom_domain);
  }

  let dns_records = null, hostnameId = null, token = null, status = null, warning = null;
  if (domain) {
    if (cfConfigured()) {
      // reuse the existing Custom Hostname if the domain is unchanged, else create one
      let ch;
      if (domain === cur.custom_domain && cur.custom_hostname_id) {
        ch = await getCustomHostname(cur.custom_hostname_id).catch(() => null);
      }
      if (!ch) ch = await createCustomHostname(domain);
      hostnameId = ch.id;
      // Point the storefront Worker at this hostname so it serves (else 522).
      // Best-effort: a domain add shouldn't hard-fail if the token lacks the
      // Workers Routes scope — surface a warning instead.
      try { await ensureWorkerRoute(domain); }
      catch (e) { warning = `Domain saved, but auto-routing failed: ${e.message}. Add a Worker route ${domain}/* to the store Worker, or give the API token "Workers Routes: Edit".`; }
      dns_records = dnsRecordsFor(domain, ch);
      status = statusOf(ch);
    } else {
      // legacy self-verify fallback (dev / Cloudflare-for-SaaS not configured)
      token = "spp-verify-" + crypto.randomBytes(16).toString("hex");
      dns_records = dnsRecords(domain, token);
    }
  }

  try {
    await query(
      `update enrollments
          set custom_domain = $1, custom_domain_verified_at = null,
              custom_hostname_id = $2, domain_verify_token = $3
        where id = $4 and type = 'hosted'`,
      [domain, hostnameId, token, req.params.id]
    );
  } catch (err) {
    if (err.code === "23505") {
      if (hostnameId && cfConfigured()) await deleteCustomHostname(hostnameId); // roll back the CF record
      return res.status(409).json({ error: "That domain is already in use by another site" });
    }
    throw err;
  }
  res.json({ ok: true, custom_domain: domain, dns_records, status, warning });
}));

// POST /portal/hosted-sites/:id/verify-domain — check status (safe to poll).
// Returns 200 always with { verified, status, dns_records } so the portal can
// show progress (DNS → cert → live); flips custom_domain_verified_at once live.
clientRouter.post("/hosted-sites/:id/verify-domain", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const enr = (await query(
    `select id, custom_domain, custom_hostname_id, domain_verify_token from enrollments where id=$1`,
    [req.params.id]
  )).rows[0];
  if (!enr?.custom_domain) return res.json({ verified: false, note: "No domain set." });

  if (cfConfigured() && enr.custom_hostname_id) {
    // Self-heal the Worker route (idempotent) so re-checking after the token gets
    // the Workers Routes scope, or if the route was removed, restores serving.
    try { await ensureWorkerRoute(enr.custom_domain); } catch { /* surfaced on save */ }
    const ch = await getCustomHostname(enr.custom_hostname_id).catch(() => null);
    if (!ch) return res.json({ verified: false, note: "Domain record not found — re-save the domain." });
    const live = isActive(ch);
    await query(
      `update enrollments set custom_domain_verified_at = $1 where id=$2`,
      [live ? new Date() : null, enr.id]
    );
    return res.json({
      verified: live,
      status: statusOf(ch),
      dns_records: live ? null : dnsRecordsFor(enr.custom_domain, ch),
      note: live ? "Your domain is live." : `Waiting on DNS / certificate (${ch.status} · SSL ${ch.ssl?.status || "pending"}).`,
    });
  }

  // legacy self-verify fallback
  const { ok, note } = await verifyCustomDomain(enr);
  await query(`update enrollments set custom_domain_verified_at = $1 where id=$2`, [ok ? new Date() : null, enr.id]);
  res.json({ verified: ok, note });
}));

// GET/PUT /portal/hosted-sites/:id/settings  -> the branding pack
clientRouter.get("/hosted-sites/:id/settings", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const { rows } = await query(`select * from site_settings where enrollment_id=$1`, [req.params.id]);
  res.json({ settings: rows[0] || {} });
}));

const SETTINGS_FIELDS = ["store_name", "logo_url", "favicon_url", "theme", "whatsapp", "upi_id", "upi_name", "payment_position", "payment_mode", "email", "phone",
  "address", "social_urls", "hero", "announcement", "about", "policies", "pricing", "sections", "analytics", "nav", "reviews", "preset", "checkout", "product_page", "offer_popup"];
const JSONB_FIELDS = new Set(["theme", "address", "social_urls", "hero", "policies", "pricing", "sections", "analytics", "nav", "reviews", "checkout", "product_page", "offer_popup"]);
// Payment settings the vendor may NOT touch once an admin has locked the store to
// WhatsApp-only. Enforced server-side so a direct API call can't bypass the UI.
const PAYMENT_FIELDS = new Set(["upi_id", "upi_name", "payment_position", "payment_mode", "checkout"]);

clientRouter.put("/hosted-sites/:id/settings", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });

  // Admin-locked stores: drop any payment-field edits before building the update.
  const locked = (await query(`select payment_locked from enrollments where id=$1`, [req.params.id])).rows[0]?.payment_locked;
  if (locked && req.body) for (const f of PAYMENT_FIELDS) delete req.body[f];

  const params = [req.params.id];
  const sets = [];
  for (const f of SETTINGS_FIELDS) {
    if (!(f in (req.body || {}))) continue;
    // product_page is edited from two panels (page blocks, paid boxes), so merge its
    // top-level keys: saving one panel must not wipe what the other one saved.
    if (f === "product_page") {
      params.push(JSON.stringify({ ...req.body[f] }));
      sets.push(`product_page = coalesce(product_page, '{}'::jsonb) || $${params.length}::jsonb`);
      continue;
    }
    params.push(JSONB_FIELDS.has(f) ? JSON.stringify(req.body[f]) : req.body[f]);
    sets.push(`${f} = $${params.length}`);
  }
  if (!sets.length) {
    // Locked store: the only fields sent were payment fields we stripped — treat
    // as a no-op (return current settings) rather than a confusing error.
    if (locked) {
      const cur = (await query(`select * from site_settings where enrollment_id=$1`, [req.params.id])).rows[0] || {};
      return res.json({ settings: cur });
    }
    return res.status(400).json({ error: "No fields to update" });
  }
  sets.push(`updated_at = now()`);

  const { rows } = await query(
    `update site_settings set ${sets.join(", ")} where enrollment_id=$1 returning *`,
    params
  );
  clearStoreCache(req.params.id); // store settings changed -> drop cached menu/facets
  res.json({ settings: rows[0] });
}));

// DELETE /portal/hosted-sites/:id — vendor deletes their OWN storefront. Blocked
// while it's live on an active plan (they'd cancel first). Cleans up any
// Cloudflare custom hostname + Worker route before removing the enrollment.
clientRouter.delete("/hosted-sites/:id", asyncH(async (req, res) => {
  const enr = (await query(
    `select id, status, custom_domain, custom_hostname_id from enrollments where id=$1 and user_id=$2 and type='hosted'`,
    [req.params.id, req.user.sub]
  )).rows[0];
  if (!enr) return res.status(404).json({ error: "Site not found" });
  if (enr.status === "active")
    return res.status(400).json({ error: "This store is live on an active plan — it can't be deleted. Contact support to cancel it first." });
  if (cfConfigured()) {
    if (enr.custom_hostname_id) await deleteCustomHostname(enr.custom_hostname_id);
    if (enr.custom_domain) await deleteWorkerRoute(enr.custom_domain);
  }
  await query(`delete from enrollments where id=$1`, [enr.id]);
  res.json({ ok: true });
}));

// Vendor (on an allow_own_gateway plan) picks their collection method:
// 'pay0' = platform Pay0 (default), 'upi' = collect to their own UPI (direct payout).
clientRouter.put("/hosted-sites/:id/store-gateway", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const gw = req.body?.store_gateway;
  if (!["pay0", "upi"].includes(gw)) return res.status(400).json({ error: "bad gateway" });
  const allowed = (await query(
    `select (p.limits->>'allow_own_gateway')::boolean as ok from enrollments e left join plans p on p.id=e.plan_id where e.id=$1`,
    [req.params.id]
  )).rows[0]?.ok;
  if (!allowed) return res.status(403).json({ error: "Your plan doesn't include using your own payment gateway." });
  const payout = gw === "upi" ? "direct" : "platform";
  await query(`update enrollments set store_gateway=$1, payout_mode=$2 where id=$3`, [gw, payout, req.params.id]);
  clearStoreCache(req.params.id); // gateway switch affects /config
  res.json({ ok: true, store_gateway: gw, payout_mode: payout });
}));

// GET /portal/hosted-sites/:id/sources -> the product sources feeding this site.
//   { available: [{id,name,category}], attached: [id...], categories: [db...] }
// `available` is every active source the vendor can pick from; `attached` is the
// current selection; `categories` = the distinct SQLite DBs those attached
// sources write to (what the storefront nav/home can group by).
clientRouter.get("/hosted-sites/:id/sources", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const available = (await query(
    `select id, name, category, base_url from sources where status='active' order by category, name`
  )).rows;
  const attached = (await query(
    `select source_id from enrollment_sources where enrollment_id=$1`, [req.params.id]
  )).rows.map((r) => r.source_id);
  const attachedSet = new Set(attached);
  const categories = [...new Set(available.filter((s) => attachedSet.has(s.id)).map((s) => s.category))];
  res.json({ available, attached, categories });
}));

// PUT /portal/hosted-sites/:id/sources  { source_ids: [...] }
// Replaces the site's whole source selection. Adds keep an empty category
// allow-list (= all of that source's categories). Ignores unknown/paused ids.
clientRouter.put("/hosted-sites/:id/sources", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const wanted = Array.isArray(req.body?.source_ids) ? [...new Set(req.body.source_ids.map(String))] : null;
  if (!wanted) return res.status(400).json({ error: "source_ids array required" });

  // keep only ids that are real + active — never trust the client's list blindly
  const valid = wanted.length
    ? (await query(`select id from sources where status='active' and id = any($1)`, [wanted])).rows.map((r) => r.id)
    : [];
  const validSet = new Set(valid);

  const current = (await query(
    `select source_id from enrollment_sources where enrollment_id=$1`, [req.params.id]
  )).rows.map((r) => r.source_id);
  const currentSet = new Set(current);

  const toAdd = valid.filter((id) => !currentSet.has(id));
  const toRemove = current.filter((id) => !validSet.has(id));

  for (const id of toAdd) {
    await query(
      `insert into enrollment_sources (enrollment_id, source_id, categories) values ($1,$2,'{}')
       on conflict (enrollment_id, source_id) do nothing`,
      [req.params.id, id]
    );
  }
  if (toRemove.length) {
    await query(
      `delete from enrollment_sources where enrollment_id=$1 and source_id = any($2)`,
      [req.params.id, toRemove]
    );
  }

  // A store carrying a wholesale source MUST be platform-mode: the money has to
  // be held by us so the wholesaler/retailer split can be released on shipment.
  // Otherwise a direct-mode store would collect the whole amount and the supplier
  // would never be paid.
  const hasWholesale = valid.some((id) => String(id).startsWith("ws_"));
  if (hasWholesale) await query(`update enrollments set payout_mode='platform' where id=$1`, [req.params.id]);
  clearStoreCache(req.params.id); // sources/payout changed -> drop cached config/menu/facets
  // New sources → pre-fill their categories from the platform default map (blanks
  // only; the vendor can edit any of them in Category mapping). Never blocks the save.
  const defaults = toAdd.length ? await applyDefaultCategoryMappings(req.params.id).catch(() => ({ applied: 0 })) : { applied: 0 };
  res.json({ ok: true, attached: valid, forced_platform: hasWholesale, default_mapped: defaults.applied });
}));

// GET /portal/hosted-sites/:id/brands?category=  -> in-stock brands the vendor
// can feature for that category (same list shoppers can filter by).
clientRouter.get("/hosted-sites/:id/brands", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const category = (req.query.category || "").toString();
  if (!category) return res.json({ brands: [] });
  res.json({ brands: await listSiteBrands(req.params.id, category) });
}));

// GET /portal/hosted-sites/:id/subcategories?category=  -> featurable sub-categories
clientRouter.get("/hosted-sites/:id/subcategories", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const category = (req.query.category || "").toString();
  if (!category) return res.json({ subcategories: [] });
  res.json({ subcategories: await listSiteSubcategories(req.params.id, category) });
}));

// GET /portal/hosted-sites/:id/subbrands?category=&brand=  -> featurable sub-brands of a brand
clientRouter.get("/hosted-sites/:id/subbrands", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const category = (req.query.category || "").toString();
  const brand = (req.query.brand || "").toString();
  if (!category || !brand) return res.json({ subbrands: [] });
  res.json({ subbrands: await listSiteSubBrands(req.params.id, category, brand) });
}));

// GET /portal/hosted-sites/:id/all-categories  -> this store's raw categories + current mapping
clientRouter.get("/hosted-sites/:id/all-categories", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const cats = await listSiteRawCategories(req.params.id);
  // attach each category's ORIGINAL supplier URL (from the scraped CATEGORIES table)
  const urlMaps = {};
  for (const db of [...new Set(cats.map((c) => c.db_name))]) urlMaps[db] = await categoryOriginalUrls(db);
  for (const c of cats) c.url = (urlMaps[c.db_name] && urlMaps[c.db_name].get(c.name)) || null;
  res.json({ categories: cats });
}));

// PUT /portal/hosted-sites/:id/category-map  { db_name, cat_name, canonical }  -> store-wide upsert
clientRouter.put("/hosted-sites/:id/category-map", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const cat_name = (req.body?.cat_name || "").toString();
  const db_name = (req.body?.db_name || "").toString() || null;
  const canonical = (req.body?.canonical || "").toString().trim();
  if (!cat_name) return res.status(400).json({ error: "cat_name required" });
  await saveSiteCategoryMapping(req.params.id, db_name, cat_name, canonical);
  res.json({ ok: true });
}));

// POST /portal/hosted-sites/:id/category-map/auto
//   { dryRun:true }           -> suggestions learned from previous data (editable in UI)
//   { items:[{db_name,cat_name,canonical}] } -> apply the vendor-reviewed list
//   { }                       -> apply all current suggestions as-is
clientRouter.post("/hosted-sites/:id/category-map/auto", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const threshold = req.body?.threshold != null ? Number(req.body.threshold) : undefined;
  if (req.body?.dryRun) {
    return res.json({ dryRun: true, suggestions: await suggestCategoryMappings(req.params.id, { threshold }) });
  }
  const items = Array.isArray(req.body?.items) ? req.body.items : null;
  const r = await applyCategoryMappings(req.params.id, items, { threshold });
  res.json({ ok: true, ...r });
}));

// GET /portal/hosted-sites/presets  -> shipped homepage presets
// Static list, no auth-per-site check needed — same set for every vendor.
clientRouter.get("/hosted-sites/presets", asyncH(async (req, res) => {
  res.json({
    presets: Object.entries(PRESETS).map(([id, p]) => ({
      id, name: p.name, description: p.description, section_count: p.sections.length,
    })),
  });
}));

// POST /portal/hosted-sites/:id/presets/:preset  -> apply preset to sections
clientRouter.post("/hosted-sites/:id/presets/:preset", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const preset = PRESETS[req.params.preset];
  if (!preset) return res.status(404).json({ error: "Unknown preset" });
  const { rows } = await query(
    `update site_settings set sections=$1, preset=$3, updated_at=now() where enrollment_id=$2 returning sections`,
    [JSON.stringify(preset.sections), req.params.id, req.params.preset]
  );
  clearStoreCache(req.params.id);
  res.json({ ok: true, sections: rows[0]?.sections || [] });
}));

// GET /portal/hosted-sites/:id/orders?status=
clientRouter.get("/hosted-sites/:id/orders", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const { status } = req.query;
  const params = [req.params.id];
  let sql = `select * from orders where enrollment_id=$1`;
  if (status) { params.push(status); sql += ` and status=$${params.length}`; }
  sql += ` order by created_at desc`;
  res.json({ orders: (await query(sql, params)).rows });
}));

// GET /portal/hosted-sites/:id/orders/:orderId
clientRouter.get("/hosted-sites/:id/orders/:orderId", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const order = (await query(
    `select o.*, e.payout_mode, (e.selloship_connected_at is not null) as selloship_connected,
            (e.jd_connected_at is not null) as jd_connected
       from orders o join enrollments e on e.id=o.enrollment_id where o.id=$1 and o.enrollment_id=$2`,
    [req.params.orderId, req.params.id]
  )).rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  const slug = (await query(`select slug from enrollments where id=$1`, [req.params.id])).rows[0]?.slug;
  const rawItems = (await query(`select * from order_items where order_id=$1`, [order.id])).rows;
  const srcUrls = await productSourceUrls(rawItems);
  const items = rawItems.map((it) => ({
    ...it,
    page_url: slug ? productPageUrl({ slug }, it.db_name, it.product_id) : null,
    product_url: srcUrls[`${it.db_name}:${it.product_id}`] || null, // original supplier URL
  }));
  const shipments = (await query(`select id, leg, courier, tracking_no, tracking_url, photos, status, created_at, reviewed_at, buyer_notified_at from shipments where order_id=$1 order by created_at`, [order.id])).rows;
  res.json({ order, items, shipments });
}));

// PATCH /portal/hosted-sites/:id/orders/:orderId  { status }
const ORDER_STATUSES = new Set(["pending", "processing", "on-hold", "completed", "cancelled", "refunded"]);
clientRouter.patch("/hosted-sites/:id/orders/:orderId", asyncH(async (req, res) => {
  if (!(await ownedSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const { status } = req.body || {};
  if (!ORDER_STATUSES.has(status)) return res.status(400).json({ error: "Invalid status" });
  const { rowCount, rows } = await query(
    `update orders set status=$1, updated_at=now() where id=$2 and enrollment_id=$3 returning *`,
    [status, req.params.orderId, req.params.id]
  );
  if (!rowCount) return res.status(404).json({ error: "Order not found" });
  onOrderStatusChanged(req.params.orderId, status);
  res.json({ order: rows[0] });
}));

// ============================================================ admin

const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

// GET /portal/admin/hosted-sites -> every storefront + owner + order count
adminRouter.get("/hosted-sites", asyncH(async (req, res) => {
  const { rows } = await query(
    `select e.id, e.slug, e.status, e.expiry_date, e.created_at, u.email as owner_email,
            e.custom_domain, e.custom_domain_verified_at, e.payout_mode, e.gateway_fee_pct, e.store_gateway, e.payment_locked,
            e.plan_id, p.name as plan_name, p.price as plan_price,
            (exists (select 1 from enrollment_sources es where es.enrollment_id=e.id and es.source_id like 'ws_%')) as has_wholesale,
            s.store_name, s.logo_url, s.payment_mode,
            (select count(*) from orders o where o.enrollment_id = e.id) as order_count
       from enrollments e
       join users u on u.id = e.user_id
       left join site_settings s on s.enrollment_id = e.id
       left join plans p on p.id = e.plan_id
      where e.type = 'hosted'
      order by e.created_at desc`
  );
  res.json({ sites: rows });
}));

// GET /portal/admin/analytics?from=&to=  -> combined report across ALL hosted
// stores + a per-store breakdown table (admin overview of the whole platform).
adminRouter.get("/analytics", asyncH(async (req, res) => {
  const { from, to } = analyticsRange(req.query);
  const combined = await computeSiteAnalytics(null, from, to); // null = every hosted store
  const P = [from, to];
  const inRange = (col) => `${col} >= $1::date and ${col} < ($2::date + 1)`;
  const stores = (await query(
    `select e.id, e.slug, e.status, coalesce(s.store_name, e.slug) as store_name,
            coalesce((select sum(o.total) from orders o where o.enrollment_id=e.id and ${inRange("o.created_at")}),0) as revenue,
            coalesce((select count(*) from orders o where o.enrollment_id=e.id and ${inRange("o.created_at")}),0)::int as orders,
            coalesce((select count(distinct session_id) from store_events se where se.enrollment_id=e.id and se.event='page_view' and ${inRange("se.created_at")}),0)::int as sessions
       from enrollments e left join site_settings s on s.enrollment_id=e.id
      where e.type='hosted'
      order by revenue desc`, P
  )).rows;
  res.json({ ...combined, stores });
}));

// GET /portal/admin/hosted-sites/:id/analytics -> one store's full report (admin,
// any store — no ownership check, unlike the vendor route).
adminRouter.get("/hosted-sites/:id/analytics", asyncH(async (req, res) => {
  const { from, to } = analyticsRange(req.query);
  res.json(await computeSiteAnalytics(req.params.id, from, to));
}));

// Admin: recent visitor sessions + one session's click-by-click timeline (any store).
adminRouter.get("/hosted-sites/:id/sessions", asyncH(async (req, res) => {
  const { from, to } = analyticsRange(req.query);
  res.json({ sessions: await listSessions(req.params.id, from, to, 60, req.query) });
}));
// Admin: who visited — every hosted store combined, or one store.
adminRouter.get("/audience", asyncH(async (req, res) => {
  const { from, to } = analyticsRange(req.query);
  res.json(await computeAudience(null, from, to));
}));
adminRouter.get("/hosted-sites/:id/audience", asyncH(async (req, res) => {
  const { from, to } = analyticsRange(req.query);
  res.json(await computeAudience(req.params.id, from, to));
}));
adminRouter.get("/hosted-sites/:id/sessions/:sid", asyncH(async (req, res) => {
  res.json({ events: await sessionTimeline(req.params.id, req.params.sid) });
}));

// Shared token-verification so an admin OR the owning vendor can verify a
// domain. Proves the claimant controls the domain by requiring the per-site
// secret token to appear in EITHER a DNS TXT record `_spp-verify.<domain>` OR
// the file `https://<domain>/.well-known/spp-verify`. A generic page marker
// (the old check) proved nothing — every React site returns it, so any vendor
// could verify any domain. Returns { ok, note }.
async function verifyCustomDomain(enr) {
  if (!enr.custom_domain) return { ok: false, note: "No custom domain set" };
  if (!enr.domain_verify_token) return { ok: false, note: "No verification token — re-save the domain to issue one" };
  const token = enr.domain_verify_token;

  // 1) DNS TXT — the robust check; doesn't require the domain to serve anything.
  try {
    const records = await dns.resolveTxt(`_spp-verify.${enr.custom_domain}`);
    if (records.flat().some((v) => v.trim() === token)) return { ok: true, note: "verified via DNS TXT" };
  } catch { /* no record / NXDOMAIN — fall through to the file check */ }

  // 2) well-known file — for hosts where the vendor can't easily add TXT.
  try {
    const r = await fetch(`https://${enr.custom_domain}/.well-known/spp-verify`, { redirect: "follow" });
    if (r.ok) {
      const body = (await r.text()).trim();
      if (body === token) return { ok: true, note: "verified via well-known file" };
    }
    return { ok: false, note: `token not found — add the DNS TXT record or the /.well-known/spp-verify file` };
  } catch (e) {
    return { ok: false, note: `could not verify ${enr.custom_domain}: no TXT record and the file couldn't be fetched (${e.message})` };
  }
}

// POST /portal/admin/hosted-sites/:id/verify-custom-domain
adminRouter.post("/hosted-sites/:id/verify-custom-domain", asyncH(async (req, res) => {
  const enr = (await query(
    `select id, custom_domain, custom_hostname_id, domain_verify_token from enrollments where id=$1 and type='hosted'`,
    [req.params.id]
  )).rows[0];
  if (!enr) return res.status(404).json({ error: "Site not found" });

  if (cfConfigured() && enr.custom_hostname_id) {
    const ch = await getCustomHostname(enr.custom_hostname_id).catch(() => null);
    if (!isActive(ch)) return res.status(400).json({ error: "Not live yet", note: ch ? `${ch.status} · SSL ${ch.ssl?.status}` : "no record" });
    await query(`update enrollments set custom_domain_verified_at = now() where id=$1`, [enr.id]);
    return res.json({ ok: true, note: "Live." });
  }
  const { ok, note } = await verifyCustomDomain(enr);
  if (!ok) return res.status(400).json({ error: "Verification failed", note });
  await query(`update enrollments set custom_domain_verified_at = now() where id=$1`, [enr.id]);
  res.json({ ok: true, note });
}));

// PATCH /portal/admin/hosted-sites/:id  { slug?, status? }  -> rename / pause
adminRouter.patch("/hosted-sites/:id", asyncH(async (req, res) => {
  const { slug, status } = req.body || {};
  const params = [req.params.id];
  const sets = [];
  if (slug) { params.push(await uniqueSlug(slugify(slug))); sets.push(`slug=$${params.length}`); }
  if (status) { params.push(status); sets.push(`status=$${params.length}`); }
  if (!sets.length) return res.status(400).json({ error: "Nothing to update" });

  const { rowCount, rows } = await query(
    `update enrollments set ${sets.join(", ")} where id=$1 and type='hosted' returning id, slug, status`,
    params
  );
  if (!rowCount) return res.status(404).json({ error: "Site not found" });
  res.json({ site: rows[0] });
}));

// PATCH /portal/admin/hosted-sites/:id/payment-lock  { locked }
// Superadmin force-switch: lock the store to WhatsApp-only selling AND freeze the
// vendor's payment settings (they can't change it back). Unlock hands control back.
adminRouter.patch("/hosted-sites/:id/payment-lock", asyncH(async (req, res) => {
  const locked = !!req.body?.locked;
  const { rowCount } = await query(
    `update enrollments set payment_locked=$1 where id=$2 and type='hosted'`,
    [locked, req.params.id]
  );
  if (!rowCount) return res.status(404).json({ error: "Site not found" });
  clearStoreCache(req.params.id); // payment lock affects /config
  res.json({ ok: true, payment_locked: locked });
}));

// DELETE /portal/admin/hosted-sites/:id  -> permanently remove a site (rejected
// signups, spam, test sites). Cascades to site_settings/enrollment_sources/
// customers/orders via FK ON DELETE CASCADE — use PATCH status='paused' instead
// if the intent is "hide, don't destroy".
adminRouter.delete("/hosted-sites/:id", asyncH(async (req, res) => {
  const { rowCount } = await query(`delete from enrollments where id=$1 and type='hosted'`, [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: "Site not found" });
  res.json({ ok: true });
}));

// POST /portal/admin/hosted-sites/:id/transfer  { email }  -> hand a store to a client.
// Lets an admin build a demo store under their own account, then transfer it to the
// real owner once it's finalised. Reassigns the enrollment's user_id; branding,
// orders and settings (keyed by enrollment_id) all follow the store.
adminRouter.post("/hosted-sites/:id/transfer", asyncH(async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "Client email required" });
  const user = (await query(`select id, email from users where lower(email)=$1`, [email])).rows[0];
  if (!user) return res.status(404).json({ error: `No account found for ${email}` });
  const { rowCount } = await query(
    `update enrollments set user_id=$1 where id=$2 and type='hosted'`, [user.id, req.params.id]);
  if (!rowCount) return res.status(404).json({ error: "Site not found" });
  res.json({ ok: true, owner_email: user.email });
}));

// GET /portal/admin/orders?enrollment_id=&status=  -> every order, every vendor
adminRouter.get("/orders", asyncH(async (req, res) => {
  const { enrollment_id, status } = req.query;
  const params = [];
  const where = [];
  if (enrollment_id) { params.push(enrollment_id); where.push(`o.enrollment_id=$${params.length}`); }
  if (status) { params.push(status); where.push(`o.status=$${params.length}`); }

  const { rows } = await query(
    `select o.*, e.slug, e.payout_mode, s.store_name
       from orders o
       join enrollments e on e.id = o.enrollment_id
       left join site_settings s on s.enrollment_id = e.id
      ${where.length ? "where " + where.join(" and ") : ""}
      order by o.created_at desc`,
    params
  );
  res.json({ orders: rows });
}));

// GET /portal/admin/orders/:id  -> one order + its items, any vendor (support/dispute lookups)
adminRouter.get("/orders/:id", asyncH(async (req, res) => {
  const order = (await query(
    `select o.*, e.slug, e.payout_mode, s.store_name
       from orders o
       join enrollments e on e.id = o.enrollment_id
       left join site_settings s on s.enrollment_id = e.id
      where o.id = $1`,
    [req.params.id]
  )).rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  const rawItems = (await query(`select * from order_items where order_id=$1`, [order.id])).rows;
  const srcUrls = await productSourceUrls(rawItems);
  const slug = order.slug;
  const items = rawItems.map((it) => ({
    ...it,
    page_url: slug ? productPageUrl({ slug }, it.db_name, it.product_id) : null,
    product_url: srcUrls[`${it.db_name}:${it.product_id}`] || null,
  }));
  const shipments = (await query(`select id, leg, courier, tracking_no, tracking_url, photos, status, created_at, reviewed_at, buyer_notified_at from shipments where order_id=$1 order by created_at`, [order.id])).rows;
  res.json({ order, items, shipments });
}));

// PATCH /portal/admin/orders/:id/status  { status } -> any vendor's order
adminRouter.patch("/orders/:id/status", asyncH(async (req, res) => {
  const { status } = req.body || {};
  if (!ORDER_STATUSES.has(status)) return res.status(400).json({ error: "Invalid status" });
  const row = (await query(`update orders set status=$1, updated_at=now() where id=$2 returning id, status`, [status, req.params.id])).rows[0];
  if (!row) return res.status(404).json({ error: "Order not found" });
  onOrderStatusChanged(req.params.id, status);
  res.json({ order: row });
}));

export { clientRouter, adminRouter };
