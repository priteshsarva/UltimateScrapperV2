// Owner reports over WhatsApp: "stats", "clients this week", "payments pending", "store shoe-hub".
// Read-only. The bot sends any owner text that isn't another command to askReport(), which
// returns the message to send, or null when it isn't a report question.
// Days are IST calendar days. A query that fails shows as "n/a", never as a zero.
import { query } from "./db.js";
import { findStore, demoUrl } from "./waDemo.js";

const DAY = 864e5, IST = 5.5 * 36e5;
const TOPICS = {
  pending: /\b(pendings?|unpaid|dues?|baa?ki|outstanding|waiting)\b/i,
  analytics: /\b(ann?all?[iy]?t\w*|visit\w*|traffic|views?)\b/i,
  payments: /\b(payments?|paid|revenue|income|earnings?|kamai|invoices?|paisa|paise)\b/i,
  orders: /\b(orders?|sales?)\b/i,
  numbers: /\b(numbers?|chats?|leads?|connected|connections?)\b/i,
  clients: /\b(cli?e?i?nts?|customers?|users?|sign ?ups?)\b/i,
  stores: /\b(stores?|shops?|sites?|websites?|demos?)\b/i,
  overview: /\b(stats?|reports?|summary|overview|dashboard|hisaa?b|everything|sab ?kuch)\b/i,
};
const PERIODS = [
  [/\b(yesterday|kal)\b/i, () => ({ days: 1, back: 1, label: "yesterday" })],
  [/\b(?:last |past )?(\d{1,3}) ?(?:days?|din)\b/i, (m) => ({ days: Math.max(1, +m[1]), label: `last ${Math.max(1, +m[1])} days` })],
  [/\b(week|hafte|hafta|weekly)\b/i, () => ({ days: 7, label: "last 7 days" })],
  [/\b(month|mahin[ae]|monthly)\b/i, () => ({ days: 30, label: "last 30 days" })],
  [/\b(today|aaj|todays|today's)\b/i, () => ({ days: 1, label: "today" })],
  [/\b(all time|all|total|ever|ab tak)\b/i, () => ({ days: 36500, label: "all time" })],
];
// A longer line is only a report question if it asks for something: "order kal ho jayega" is an
// answer the owner forgot to quote, and must get the help text, not an order report.
const ASKING = /\b(how|what'?s?|show|give|get|list|new|naye|nay[ai]|kitn[aeiy]|dikha\w*|bata\w*|total|my|mere|mera)\b/i;

// "site chalu kar de", "store delete kar do": asks for something to be DONE, so never a report.
const DOING = /\b(kar|karo|kr|kardo|karna|do|de|dedo|daal\w*|dal\w*|laga\w*|bana\w*|bol\w*|bhej\w*|hata\w*|make|create|build|add|put|move|delete|remove|change|update|activate|pause|stop|start|send|tell|cancel|refund)\b/i;
// Short and plainly a report ("stats", "new clients this week"): answered without the AI.
export const isQuickReport = (text) => String(text || "").trim().split(/\s+/).length <= 5 && !DOING.test(text);
export const isAction = (text) => DOING.test(String(text || ""));

export function parseReport(raw) {
  let text = String(raw || "").trim();
  if (!text || text.length > 200) return null;
  let period = null;
  for (const [re, make] of PERIODS) {
    const m = text.match(re);
    if (m) { period = make(m); text = text.replace(re, " ").trim(); break; }
  }
  const one = text.match(/^(?:store|shop|site)\s+(\+?[\d\s]{10,15}|[a-z0-9][a-z0-9-]*)$/i);
  if (one && !Object.values(TOPICS).some((re) => re.test(one[1])) && !ASKING.test(one[1]))
    return { topic: "store", target: one[1].trim(), period };
  const hits = Object.keys(TOPICS).filter((k) => TOPICS[k].test(text));
  if (!hits.length) return period && !text.replace(/[^\p{L}\p{N}]/gu, "") ? { topic: "overview", period } : null;
  if (text.split(/\s+/).length > 4 && !ASKING.test(text)) return null;
  // Asked for a whole list of things at once: that's the overview.
  return { topic: hits.length >= 3 ? "overview" : hits[0], period };
}

export function rangeOf(period, now = Date.now()) {
  const midnight = Math.floor((now + IST) / DAY) * DAY - IST;
  const end = midnight + DAY - (period.back || 0) * DAY;
  return [new Date(end - period.days * DAY), new Date(end)];
}

const rs = (n) => "₹" + Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 0 });
const day = (d) => d ? new Date(d).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }) : "-";
const rows = (sql, p = []) => query(sql, p).then((r) => r.rows).catch((e) => { console.error("[wa-report]", e.message); return null; });
const one = async (sql, p) => (await rows(sql, p))?.[0] ?? null;
const v = (r, k, f = (x) => x) => r ? f(r[k] ?? 0) : "n/a";
const LIMIT = 15;
const list = (rs_, line) => !rs_ ? ["n/a"] : !rs_.length ? ["None"]
  : [...rs_.slice(0, LIMIT).map(line), ...(rs_.length > LIMIT ? [`…and ${rs_.length - LIMIT} more`] : [])];

const visitors = (p) => one(
  `select count(distinct se.session_id)::int as visitors, count(*)::int as views
     from store_events se join enrollments e on e.id=se.enrollment_id
    where e.type='hosted' and se.event='page_view' and se.created_at >= $1 and se.created_at < $2`, p);
const orderTotals = (p) => one(
  `select count(*)::int as n, coalesce(sum(o.total),0) as amount
     from orders o join enrollments e on e.id=o.enrollment_id
    where e.type='hosted' and o.status <> 'cancelled' and o.created_at >= $1 and o.created_at < $2`, p);
const invoicesPaid = (p) => one(
  `select count(*)::int as n, coalesce(sum(amount),0) as amount from invoices
    where status='paid' and paid_at >= $1 and paid_at < $2`, p);
const searchPaid = (p) => one(
  `select count(*)::int as n, coalesce(sum(amount),0) as amount from search_plan_orders
    where status='paid' and paid_at >= $1 and paid_at < $2`, p);

// Everything waiting right now — pending is a state, not something that happened in a period.
async function pendingCounts() {
  const count = (sql) => one(sql);
  const [inv, claims, stores, orders, qs, src, ships, payouts] = await Promise.all([
    count(`select count(*)::int as n, coalesce(sum(amount),0) as amount from invoices where status in ('created','pending')`),
    count(`select (select count(*) from invoices where status='pending' and gateway='upi')::int
                + (select count(*) from search_plan_orders where status='claimed')::int as n`),
    count(`select count(*)::int as n from enrollments where status='pending'`),
    count(`select count(*)::int as n, coalesce(sum(total),0) as amount from orders where payment_status='claimed' and status <> 'cancelled'`),
    count(`select count(*)::int as n from wa_questions where status='pending'`),
    count(`select count(*)::int as n from scrape_requests where status='pending'`),
    count(`select count(*)::int as n from shipments where status='submitted'`),
    count(`select count(*)::int as n, coalesce(sum(amount),0) as amount from payout_requests where status='requested'`),
  ]);
  return [
    `🧾 Unpaid plan invoices: ${v(inv, "n")} (${v(inv, "amount", rs)})`,
    `🔎 UPI payments to verify: ${v(claims, "n")}`,
    `🛍 Order payments to verify: ${v(orders, "n")} (${v(orders, "amount", rs)})`,
    `🏪 Stores waiting for approval: ${v(stores, "n")}`,
    `📦 Shipments to review: ${v(ships, "n")}`,
    `💸 Payout requests: ${v(payouts, "n")} (${v(payouts, "amount", rs)})`,
    `🔗 Supplier requests: ${v(src, "n")}`,
    `💬 WhatsApp questions for you: ${v(qs, "n")}`,
  ];
}

const REPORTS = {
  async overview(p) {
    const [chats, users, stores, inv, search, ord, vis, pend] = await Promise.all([
      one(`select count(*)::int as n, count(*) filter (where started_by='owner')::int as ours from wa_chats
            where status <> 'legacy' and started_at >= $1 and started_at < $2`, p),
      one(`select count(*)::int as n, count(*) filter (where mobile_verified)::int as verified from users
            where role='client' and created_at >= $1 and created_at < $2`, p),
      one(`select count(*) filter (where e.type='hosted')::int as hosted, count(*) filter (where e.type is distinct from 'hosted')::int as other,
                  count(*) filter (where exists (select 1 from wa_leads l where l.demo_enrollment_id=e.id))::int as demos
             from enrollments e where e.created_at >= $1 and e.created_at < $2`, p),
      invoicesPaid(p), searchPaid(p), orderTotals(p), visitors(p), pendingCounts(),
    ]);
    return ["*New*",
      `📱 WhatsApp numbers: ${v(chats, "n")} (${v(chats, "ours")} started by us)`,
      `👤 Clients: ${v(users, "n")} (${v(users, "verified")} with a verified mobile)`,
      `🏪 Online stores: ${v(stores, "hosted")} (${v(stores, "demos")} WhatsApp demos) · other shops: ${v(stores, "other")}`,
      "", "*Money received by Kartify*",
      `💰 Plan payments: ${v(inv, "amount", rs)} from ${v(inv, "n")}`,
      `💰 Search plans: ${v(search, "amount", rs)} from ${v(search, "n")}`,
      "", "*Across all stores*",
      `👀 Visitors: ${v(vis, "visitors")} · page views: ${v(vis, "views")}`,
      `🛍 Orders placed: ${v(ord, "n")} worth ${v(ord, "amount", rs)}`,
      "", "*Pending right now*", ...pend];
  },
  async pending() {
    const inv = await rows(
      `select i.invoice_no, i.amount, i.due_date, i.gateway, i.status, coalesce(u.name, u.email, u.mobile) as who, coalesce(e.slug, e.domain) as shop
         from invoices i join users u on u.id=i.user_id left join enrollments e on e.id=i.enrollment_id
        where i.status in ('created','pending') order by i.due_date nulls last, i.created_at`);
    return [...await pendingCounts(), "", "*Unpaid invoices*",
      ...list(inv, (i) => `• ${i.invoice_no || "Invoice"} · ${rs(i.amount)} · ${i.shop || i.who || "-"} · due ${day(i.due_date)}` +
        (i.gateway === "upi" && i.status === "pending" ? " · says paid by UPI, please verify" : ""))];
  },
  async payments(p) {
    const [inv, search, all] = await Promise.all([invoicesPaid(p), searchPaid(p), rows(
      `select i.paid_at, i.amount, i.invoice_no as ref, coalesce(e.slug, e.domain, u.name, u.email, u.mobile) as who
         from invoices i join users u on u.id=i.user_id left join enrollments e on e.id=i.enrollment_id
        where i.status='paid' and i.paid_at >= $1 and i.paid_at < $2 order by i.paid_at desc`, p)]);
    return [`💰 Plan payments: ${v(inv, "amount", rs)} from ${v(inv, "n")}`, `💰 Search plans: ${v(search, "amount", rs)} from ${v(search, "n")}`,
      "", "*Plan payments*", ...list(all, (i) => `• ${day(i.paid_at)} · ${rs(i.amount)} · ${i.who || "-"} · ${i.ref || ""}`)];
  },
  async orders(p) {
    const [t, all] = await Promise.all([orderTotals(p), rows(
      `select o.order_no, o.total, o.status, o.payment_status, o.created_at, e.slug from orders o join enrollments e on e.id=o.enrollment_id
        where e.type='hosted' and o.created_at >= $1 and o.created_at < $2 order by o.created_at desc`, p)]);
    return [`🛍 ${v(t, "n")} orders worth ${v(t, "amount", rs)} (cancelled not counted)`, "",
      ...list(all, (o) => `• ${o.order_no} · ${rs(o.total)} · ${o.slug} · ${o.status}, ${o.payment_status}`)];
  },
  async numbers(p) {
    const all = await rows(
      `select c.phone, c.started_by, c.started_at, c.last_in_at, l.name, l.store_name, l.sells, l.score
         from wa_chats c left join wa_leads l on l.phone=c.phone and c.phone <> ''
        where c.status <> 'legacy' and c.started_at >= $1 and c.started_at < $2 order by c.started_at desc`, p);
    return [`📱 ${all ? all.length : "n/a"} new numbers · ${all ? all.filter((c) => c.last_in_at).length : "n/a"} have written to us`, "",
      ...list(all, (c) => `${c.score === "hot" ? "🔥" : c.score === "warm" ? "🙂" : "•"} ${c.name || c.store_name || "Unknown"}` +
        `${c.sells ? ` · ${c.sells.slice(0, 40)}` : ""} · ${c.phone ? `wa.me/${c.phone}` : "number hidden"}`)];
  },
  async clients(p) {
    const all = await rows(
      `select u.name, u.email, u.mobile, u.mobile_verified, u.created_at,
              (select count(*) from enrollments e where e.user_id=u.id)::int as shops
         from users u where u.role='client' and u.created_at >= $1 and u.created_at < $2 order by u.created_at desc`, p);
    return [`👤 ${all ? all.length : "n/a"} new clients`, "",
      ...list(all, (u) => `• ${u.name || u.email || "No name"} · ${u.mobile || u.email || "-"}${u.mobile_verified ? " ✅" : ""} · ${u.shops} shop(s) · ${day(u.created_at)}`),
      ...(all?.length ? ["", "✅ = mobile verified"] : [])];
  },
  async stores(p) {
    const all = await rows(
      `select coalesce(e.slug, e.domain) as shop, e.status, e.type, e.created_at, p.name as plan, l.demo_expires_at,
              coalesce(u.name, u.email, u.mobile) as who
         from enrollments e join users u on u.id=e.user_id left join plans p on p.id=e.plan_id
         left join wa_leads l on l.demo_enrollment_id=e.id
        where e.created_at >= $1 and e.created_at < $2 order by e.created_at desc`, p);
    return [`🏪 ${all ? all.length : "n/a"} new stores`, "",
      ...list(all, (s) => `• ${s.shop} · ${s.status} · ${s.plan || (s.demo_expires_at ? `demo till ${day(s.demo_expires_at)}` : "no plan")} · ${s.who || "-"}`)];
  },
  async analytics(p, store) {
    // One store ($3), or every hosted store together.
    const P = store ? [...p, store.id] : p;
    const scope = (c) => store ? `${c} = $3` : `${c} in (select id from enrollments where type='hosted')`;
    const [t, ev, ord, stores, products, searches] = await Promise.all([
      one(`select count(distinct session_id)::int as visitors, count(*)::int as views from store_events
            where ${scope("enrollment_id")} and event='page_view' and created_at >= $1 and created_at < $2`, P),
      one(`select count(*) filter (where event='view_item')::int as item, count(*) filter (where event='add_to_cart')::int as cart,
                  count(*) filter (where event='begin_checkout')::int as checkout
             from store_events where ${scope("enrollment_id")} and created_at >= $1 and created_at < $2`, P),
      one(`select count(*)::int as n, coalesce(sum(total),0) as amount from orders
            where ${scope("enrollment_id")} and status <> 'cancelled' and created_at >= $1 and created_at < $2`, P),
      store ? null : rows(
        `select e.slug, count(distinct se.session_id)::int as n from store_events se join enrollments e on e.id=se.enrollment_id
          where e.type='hosted' and se.event='page_view' and se.created_at >= $1 and se.created_at < $2
          group by e.slug order by n desc limit 5`, p),
      rows(`select max(oi.product_name) as name, sum(oi.qty)::int as n from order_items oi join orders o on o.id=oi.order_id
             where ${scope("o.enrollment_id")} and o.status <> 'cancelled' and o.created_at >= $1 and o.created_at < $2
             group by oi.product_id, oi.db_name order by n desc limit 5`, P),
      rows(`select lower(trim(meta->>'q')) as q, count(*)::int as n from store_events
             where ${scope("enrollment_id")} and event='search' and created_at >= $1 and created_at < $2
               and coalesce(trim(meta->>'q'),'') <> '' group by 1 order by n desc limit 5`, P),
    ]);
    return [
      `👀 Visitors: ${v(t, "visitors")} · page views: ${v(t, "views")}`,
      `👟 Product views: ${v(ev, "item")} → 🛒 cart: ${v(ev, "cart")} → checkout: ${v(ev, "checkout")}`,
      `🛍 Orders: ${v(ord, "n")} worth ${v(ord, "amount", rs)}` + (t?.visitors && ord ? ` · ${(ord.n / t.visitors * 100).toFixed(1)}% of visitors` : ""),
      ...(store ? [] : ["", "*Busiest stores*", ...list(stores, (s) => `• ${s.slug}: ${s.n} visitors`)]),
      "", "*Best sellers*", ...list(products, (x) => `• ${String(x.name).slice(0, 60)} × ${x.n}`),
      "", "*Top searches*", ...list(searches, (x) => `• ${x.q.slice(0, 40)} (${x.n})`)];
  },
};
const TITLE = { overview: "📊 *Business summary*", pending: "⏳ *Pending right now*", payments: "💰 *Payments received*", orders: "🛍 *Store orders*",
  numbers: "📱 *New WhatsApp numbers*", clients: "👤 *New clients*", stores: "🏪 *New stores*", analytics: "📈 *Store analytics*" };

export async function askReport(text) {
  const q = parseReport(text);
  if (!q) return null;
  if (q.topic === "store") {
    const s = await findStore(q.target);
    const period = q.period || { days: 30, label: "last 30 days" };
    const inv = await rows(`select invoice_no, amount, due_date from invoices where enrollment_id=$1 and status in ('created','pending') order by due_date`, [s.id]);
    return [`🏪 *${s.store_name || s.slug}* · ${s.status}`, demoUrl(s.slug),
      `👤 ${s.owner_name || s.owner_email || "-"} · ${s.owner_mobile || "-"}`,
      `📦 ${s.plan_name || "No plan"}${s.expiry_date ? ` till ${day(s.expiry_date)}` : s.demo_expires_at && !s.plan_name ? `, demo till ${day(s.demo_expires_at)}` : ""}`,
      ...(inv?.length ? [`🧾 Unpaid: ${inv.map((i) => `${i.invoice_no} ${rs(i.amount)} due ${day(i.due_date)}`).join(", ")}`] : []),
      "", `📈 *${period.label}*`, ...await REPORTS.analytics(rangeOf(period), s)].join("\n");
  }
  const period = q.period || (q.topic === "overview" ? { days: 1, label: "today" } : { days: 7, label: "last 7 days" });
  const head = TITLE[q.topic] + (q.topic === "pending" ? "" : ` · ${period.label}`);
  return [head, "", ...await REPORTS[q.topic](rangeOf(period))].join("\n");
}

// Self-check: node portal/waReport.js
if (import.meta.url === (await import("url")).pathToFileURL(process.argv[1] || "").href) {
  const assert = (await import("assert")).strict;
  const is = (t, topic, days) => { const r = parseReport(t); assert.equal(r?.topic, topic, t); if (days) assert.equal(r.period?.days, days, t); };
  is("stats", "overview"); is("today", "overview", 1); is("stats month", "overview", 30);
  is("payments pending", "pending"); is("new clients this week", "clients", 7); is("new cleints", "clients");
  is("aaj kitne naye client aaye", "clients", 1); is("annaltics", "analytics"); is("store analytics last 15 days", "analytics", 15);
  is("how many new numbers connected", "numbers"); is("new stores", "stores"); is("payments", "payments");
  is("give me new numbers, analytics, new store and payments", "overview");
  is("store shoe-hub", "store"); is("store 98765 43210", "store"); is("store shoe-hub week", "store", 7); is("stores today", "stores", 1);
  // an answer meant for a client, sent without quoting: never a report
  for (const t of ["order kal tak dispatch ho jayega aapka", "haan bhai theek hai", "", "bol do kal ho jayega"]) assert.equal(parseReport(t), null, t);
  for (const t of ["stats", "new clients this week", "store shoe-hub"]) assert.ok(isQuickReport(t), t);
  for (const t of ["Visionaries naam se site chalu kar de", "store delete kar do", "make a store"]) assert.ok(!isQuickReport(t), t);
  // 29 Dec 01:00 IST is still 28 Dec in UTC: "today" must start at 29 Dec 00:00 IST
  const [a, b] = rangeOf({ days: 1 }, Date.parse("2026-12-28T19:30:00Z"));
  assert.equal(a.toISOString(), "2026-12-28T18:30:00.000Z"); assert.equal(b - a, DAY);
  assert.equal(rangeOf({ days: 1, back: 1 }, Date.parse("2026-12-28T19:30:00Z"))[1].getTime(), a.getTime());
  console.log("waReport ok");
  process.exit(0);
}
