// Audience analytics — "who visited": per-VISITOR (persistent anonymous id),
// per-USER (logged-in storefront customer) and per-LOCATION (map) rollups over
// store_events. Needs the columns from portal/analytics_visitors.sql; until that
// migration is applied everything here degrades gracefully (tracking keeps writing
// the old columns, reports return { needs_migration: true }).
//
// Self-check (pure helpers):  node portal/analyticsAudience.js
import { query } from "./db.js";

// Does store_events have the audience columns yet? Cached; re-checked every 5 min
// while missing so applying the migration needs no restart.
let cols = { ok: false, at: 0 };
export async function hasAudienceCols() {
  if (cols.ok || Date.now() - cols.at < 5 * 60000) return cols.ok;
  cols.at = Date.now();
  try {
    cols.ok = (await query(
      `select 1 from information_schema.columns where table_name='store_events' and column_name='visitor_id'`
    )).rowCount > 0;
  } catch { cols.ok = false; }
  return cols.ok;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const str = (v, n) => { const s = v == null ? "" : String(v).trim(); return s ? s.slice(0, n) : null; };
const coord = (v, lim) => { if (v == null || v === "") return null; const x = Number(v); return Number.isFinite(x) && Math.abs(x) <= lim ? x : null; };
export const deviceOf = (ua) => (/ipad|tablet/i.test(ua || "") ? "tablet" : /mobi|android|iphone/i.test(ua || "") ? "mobile" : "desktop");

// The who/where of one tracking request. `body` is the beacon payload
// ({ visitor_id, geo:{country,region,city,lat,lon} } — client-supplied, so every
// field is clamped), `customerId` comes from the verified customer token.
export function audienceOf(body, userAgent, customerId) {
  const g = body && typeof body.geo === "object" && body.geo ? body.geo : {};
  return {
    visitor_id: str(body?.visitor_id, 64),
    customer_id: UUID.test(String(customerId || "")) ? customerId : null,
    country: str(g.country, 8), region: str(g.region, 80), city: str(g.city, 80),
    lat: coord(g.lat, 90), lon: coord(g.lon, 180),
    device: deviceOf(userAgent),
  };
}
// Column list + positional values to append to a store_events insert, starting at
// parameter index `start` (so the caller keeps its own params in front).
export const AUDIENCE_COLS = "visitor_id, customer_id, country, region, city, lat, lon, device";
export function audienceParams(a, start) {
  const types = ["text", "uuid", "text", "text", "text", "numeric", "numeric", "text"];
  return {
    placeholders: types.map((t, i) => `$${start + i}::${t}`).join(", "),
    values: [a.visitor_id, a.customer_id, a.country, a.region, a.city, a.lat, a.lon, a.device],
  };
}

// Visitors / users / locations for ONE store (enrollmentId) or every hosted store
// combined (null). A "visitor" is a visitor_id; rows recorded before visitor ids
// existed fall back to their session id (one visitor per tab).
export async function computeAudience(enrollmentId, from, to) {
  const empty = { range: { from, to }, kpis: { visitors: 0, new_visitors: 0, returning_visitors: 0, users: 0, devices: [] }, visitors: [], users: [], geo: [] };
  if (!(await hasAudienceCols())) return { ...empty, needs_migration: true };

  const P = [from, to];
  if (enrollmentId) P.push(enrollmentId); // $3
  const scope = (col) => enrollmentId ? `${col} = $3` : `${col} in (select id from enrollments where type='hosted')`;
  const inRange = (col) => `${col} >= $1::date and ${col} < ($2::date + 1)`;
  const VKEY = "coalesce(visitor_id, session_id)";
  const last = (col) => `(array_agg(${col} order by created_at desc) filter (where ${col} is not null))[1]`;

  const visitors = (await query(
    `with v as (
       select enrollment_id, ${VKEY} as vkey,
              bool_or(visitor_id is not null) as tracked,
              min(created_at) as first_seen, max(created_at) as last_seen,
              count(distinct session_id)::int as sessions,
              count(*) filter (where event='page_view')::int as pageviews,
              count(*) filter (where event='view_item')::int as product_views,
              count(*) filter (where event='add_to_cart')::int as carts,
              count(*) filter (where event='purchase')::int as purchases,
              ${last("customer_id")} as customer_id,
              ${last("city")} as city, ${last("region")} as region, ${last("country")} as country,
              ${last("device")} as device
         from store_events
        where ${scope("enrollment_id")} and ${inRange("created_at")} and ${VKEY} is not null
        group by enrollment_id, ${VKEY}
        order by max(created_at) desc limit 200)
     select v.*, c.name as customer_name, c.email as customer_email, c.phone as customer_phone,
            coalesce(s.store_name, e.slug) as store_name,
            (v.tracked and exists (select 1 from store_events p
                      where p.enrollment_id = v.enrollment_id and p.visitor_id = v.vkey and p.created_at < $1::date)) as returning
       from v
       join enrollments e on e.id = v.enrollment_id
       left join site_settings s on s.enrollment_id = v.enrollment_id
       left join customers c on c.id = v.customer_id
      order by v.last_seen desc`, P
  )).rows;

  const k = (await query(
    `with r as (
       select enrollment_id, ${VKEY} as vkey, bool_or(visitor_id is not null) as tracked,
              bool_or(customer_id is not null) as logged_in
         from store_events
        where ${scope("enrollment_id")} and ${inRange("created_at")} and ${VKEY} is not null
        group by enrollment_id, ${VKEY})
     select count(*)::int as visitors,
            count(*) filter (where logged_in)::int as logged_in_visitors,
            count(*) filter (where tracked and exists (select 1 from store_events p
                      where p.enrollment_id = r.enrollment_id and p.visitor_id = r.vkey and p.created_at < $1::date))::int as returning_visitors
       from r`, P
  )).rows[0];
  const devices = (await query(
    `select coalesce(device,'unknown') as device, count(distinct ${VKEY})::int as visitors
       from store_events where ${scope("enrollment_id")} and ${inRange("created_at")} and ${VKEY} is not null
      group by 1 order by 2 desc`, P
  )).rows;

  // Logged-in customers: browsing from events, money from orders (authoritative).
  const users = (await query(
    `with a as (
       select customer_id, count(distinct session_id)::int as sessions,
              count(*) filter (where event='page_view')::int as pageviews,
              count(*) filter (where event='view_item')::int as product_views,
              count(*) filter (where event='add_to_cart')::int as carts,
              max(created_at) as last_seen,
              ${last("city")} as city, ${last("region")} as region, ${last("country")} as country, ${last("device")} as device
         from store_events
        where ${scope("enrollment_id")} and ${inRange("created_at")} and customer_id is not null
        group by customer_id),
     o as (
       select customer_id, count(*)::int as orders,
              coalesce(sum(total) filter (where status <> 'cancelled'),0) as revenue, max(created_at) as last_order
         from orders
        where ${scope("enrollment_id")} and ${inRange("created_at")} and customer_id is not null
        group by customer_id)
     select c.id as customer_id, c.enrollment_id, c.name, c.email, c.phone, c.created_at as joined_at,
            coalesce(s.store_name, e.slug) as store_name,
            coalesce(a.sessions,0) as sessions, coalesce(a.pageviews,0) as pageviews,
            coalesce(a.product_views,0) as product_views, coalesce(a.carts,0) as carts,
            coalesce(o.orders,0) as orders, coalesce(o.revenue,0) as revenue,
            greatest(a.last_seen, o.last_order) as last_seen, a.city, a.region, a.country, a.device
       from customers c
       join enrollments e on e.id = c.enrollment_id
       left join site_settings s on s.enrollment_id = c.enrollment_id
       left join a on a.customer_id = c.id
       left join o on o.customer_id = c.id
      where ${scope("c.enrollment_id")} and (a.customer_id is not null or o.customer_id is not null)
      order by coalesce(o.revenue,0) desc, greatest(a.last_seen, o.last_order) desc nulls last
      limit 200`, P
  )).rows;

  // Where visitors are: one row per city, with a map point.
  const geo = (await query(
    `select country, region, city, round(avg(lat),3)::float as lat, round(avg(lon),3)::float as lon,
            count(distinct ${VKEY})::int as visitors,
            count(*) filter (where event='page_view')::int as pageviews,
            count(*) filter (where event='purchase')::int as orders
       from store_events
      where ${scope("enrollment_id")} and ${inRange("created_at")} and country is not null
      group by country, region, city order by visitors desc limit 300`, P
  )).rows;

  return {
    range: { from, to },
    kpis: {
      visitors: k.visitors, returning_visitors: k.returning_visitors,
      new_visitors: k.visitors - k.returning_visitors, logged_in_visitors: k.logged_in_visitors,
      users: users.length, devices,
    },
    visitors, users, geo,
  };
}

// Extra WHERE for the session list when drilling into one visitor / one customer.
// Returns "" when no filter (so it is safe before the migration is applied).
export function sessionFilterSql(filter, params) {
  let sql = "";
  if (filter?.visitor) { params.push(String(filter.visitor).slice(0, 64)); sql += ` and coalesce(visitor_id, session_id) = $${params.length}`; }
  if (filter?.customer && UUID.test(String(filter.customer))) { params.push(filter.customer); sql += ` and customer_id = $${params.length}::uuid`; }
  return sql;
}

// ---- self-check (pure helpers; no DB) ----
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("portal/analyticsAudience.js")) {
  const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } };
  const a = audienceOf({ visitor_id: "v".repeat(100), geo: { country: "IN", region: "Gujarat", city: "Surat", lat: "21.17", lon: 72.83 } },
    "Mozilla/5.0 (Linux; Android 14) Mobile", "3f0e6c1a-1111-4222-8333-444455556666");
  ok(a.visitor_id.length === 64, "visitor id clamped");
  ok(a.city === "Surat" && a.lat === 21.17 && a.lon === 72.83, "geo parsed");
  ok(a.device === "mobile", "device mobile");
  ok(a.customer_id, "customer id kept");
  const b = audienceOf({ geo: { lat: 500, lon: "abc", city: "" } }, "Mozilla/5.0 (Windows NT 10.0)", "not-a-uuid");
  ok(b.lat === null && b.lon === null && b.city === null, "bad geo dropped");
  ok(b.customer_id === null && b.visitor_id === null && b.device === "desktop", "bad customer/visitor dropped");
  ok(audienceOf(null, "", null).device === "desktop", "null body safe");
  const p = audienceParams(a, 4);
  ok(p.placeholders.startsWith("$4::text, $5::uuid") && p.values.length === 8, "params positional");
  const ps = [1, 2, 3];
  ok(sessionFilterSql({ visitor: "abc", customer: "nope" }, ps) === " and coalesce(visitor_id, session_id) = $4" && ps.length === 4, "session filter");
  ok(sessionFilterSql({}, []) === "", "no filter -> empty");
  console.log("analyticsAudience OK");
}
