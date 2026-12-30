// Free 7-day demo storefronts, built from a WhatsApp chat.
//
// The assistant collects a store name and what they sell, and this creates a REAL
// hosted store on the platform, live immediately, in the prospect's own name. It runs
// for DEMO_DAYS and then pauses itself unless they verify their mobile and buy a plan.
//
// Two deliberate choices, both to stay clear of the billing/scheduler machinery:
//   * plan_id stays NULL  -> portal/scheduler.js never invoices it (billingTick filters
//     on `plan_id is not null`).
//   * expiry_date stays NULL -> hostedExpiryTick, which does NOT filter on plan_id, never
//     sees it, so no "renew your store" emails or 5-day auto-pause. The 7 days are ours
//     to enforce, in expireDemos() below.
// The account is pre-created against their mobile the same way the OTP login does it, so
// when they later sign in with an OTP the row matches on the last 10 digits and the store
// is already theirs — no claiming step to build.
import crypto from "crypto";
import { query } from "./db.js";
import { generateEnrollmentKey } from "./keys.js";
import { PRESETS } from "./storefrontPresets.js";
import { sanitizeCategory } from "./sources.js";
import { listPlans } from "./plans.js";
import { putStorefrontImage } from "./storage.js";
import { generateInvoiceForEnrollment, markInvoicePaid } from "./billing.js";

const PLATFORM_HOST = (process.env.PLATFORM_HOST || "thekartify.com").toLowerCase().replace(/^\.+|\.+$/g, "");
export const DEMO_DAYS = Number(process.env.WA_DEMO_DAYS || 7);

const digits = (p) => String(p || "").replace(/\D/g, "");
// same shape the OTP login stores, so a later login finds this row: 10 digits -> 91XXXXXXXXXX
const canonMobile = (m) => { const d = digits(m); return d.length === 10 ? "91" + d : d; };

const slugify = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "").slice(0, 40) || "store";

// The storefront's full-page designs (site/src/pages/store/StoreHome.jsx) and what each is for.
export const LAYOUTS = {
  original: "a mix of categories", atelier: "clothes and fashion", velocity: "sports shoes", drip: "sneakers and streetwear",
  chrono: "watches", carry: "bags and travel", haven: "furniture and home", redline: "car parts and gadgets",
};
// The design that suits what they sell. Nothing clear, or several things: null (the standard home).
export function layoutFor(sells) {
  const t = String(sells || "").toLowerCase();
  const hits = [[/watch|ghadi/, "chrono"], [/sneaker|streetwear/, "drip"], [/shoe|footwear|juta|joot/, "velocity"], [/\bbags?\b|purse|luggage/, "carry"],
    [/cloth|kapd|kapad|shirt|jersey|jeans|kurt|saree|dress|garment|fashion/, "atelier"], [/furnitur|decor/, "haven"], [/\bcar\b|gadget|automotive/, "redline"]]
    .filter(([re]) => re.test(t)).map(([, id]) => id);
  if (hits.length === 2 && hits.includes("drip") && hits.includes("velocity")) return "drip";   // "sneaker shoes"
  return hits.length === 1 ? hits[0] : null;
}
// Hand-built designs are applied as { sections: [], preset: id }, the same way the portal does it.
async function applyLayout(enrollmentId, id) {
  await query(`update site_settings set preset=$2, sections='[]'::jsonb, updated_at=now() where enrollment_id=$1`, [enrollmentId, id]);
}
// A client's demo, for the assistant: what it looks like now and what it still needs.
export async function demoStatus(phone) {
  const demo = await openDemo(phone);
  if (!demo) return null;
  const s = (await query(
    `select s.preset, s.logo_url, s.address->>'city' as city, l.whatsapp_for_orders from site_settings s
       join wa_leads l on l.demo_enrollment_id=s.enrollment_id where s.enrollment_id=$1 limit 1`, [demo.id])).rows[0] || {};
  return { url: demoUrl(demo.slug), layout: LAYOUTS[s.preset] ? s.preset : "standard",
           missing: [!s.logo_url && "logo", !s.city && "city", !s.whatsapp_for_orders && "WhatsApp number for orders"].filter(Boolean) };
}
// Preview links on their OWN store: ?preset= shows a design without saving it.
export const layoutLinks = (url, sells, current) =>
  [...new Set([layoutFor(sells), "atelier", "drip", "original", "velocity"])].filter((id) => id && id !== current).slice(0, 3)
    .map((id) => ({ id, url: `${url}?preset=${id}&palette=default` }));
// They picked one (or said "you pick"). -> { url } once it is really on the store, else null.
export async function setDemoLayout(phone, id) {
  const demo = LAYOUTS[id] ? await openDemo(phone) : null;
  if (!demo) return null;
  await applyLayout(demo.id, id);
  return { url: demoUrl(demo.slug) };
}

async function uniqueSlug(base) {
  let slug = base, n = 1;
  while ((await query(`select 1 from enrollments where slug=$1`, [slug])).rowCount) slug = `${base}-${++n}`;
  return slug;
}

export const demoUrl = (slug) => `https://${slug}.${PLATFORM_HOST}`;

// Their account, by mobile. If they already have one (email signup or an earlier OTP
// login) we reuse it — never a second row for the same person.
async function userForPhone(phone, name) {
  const last10 = digits(phone).slice(-10);
  if (last10.length < 10) throw Object.assign(new Error("a 10-digit mobile is needed"), { status: 400 });
  const found = (await query(
    `select id from users where regexp_replace(coalesce(mobile,''), '[^0-9]', '', 'g') like $1
      order by created_at limit 1`, ["%" + last10])).rows[0];
  if (found) return found.id;
  // mobile_verified stays FALSE: they haven't proved this number yet. That is exactly what
  // they must do (OTP login) to keep the store past the demo window.
  return (await query(
    `insert into users (email, password_hash, name, role, mobile, status, mobile_verified, profile_complete)
     values (null, '', $1, 'client', $2, 'active', false, false) returning id`,
    [String(name || "").slice(0, 80) || null, canonMobile(phone)])).rows[0].id;
}

// Which suppliers a demo store carries. categories '{}' means "all of this source's categories".
//
// First choice is always the wholesaler THEY named. Their own supplier's goods on their own
// store is the whole hook, so the assistant asks for that link (knowledge/15-demo.md, detail 6)
// and it is kept in wa_leads.supplier_links. We can only attach a site we already crawl —
// one we've never seen has to be added and scraped first, so it comes back as `missing` and
// becomes a source request for the owner rather than a promise nobody actioned.
//
// No supplier named (or we don't have theirs): PER_CATEGORY at random from every category.
// Not all of them — a store carrying every supplier we have looks like a scrape, not a shop —
// and random so two demos built the same afternoon don't look like the same shop.
// ponytail: every category gets a share. If the catalogue grows past a handful of niches,
// narrow this to the categories their `sells` mentions.
const PER_CATEGORY = Number(process.env.WA_DEMO_SOURCES_PER_CATEGORY || 4);

const hostOf = (s) => String(s || "").trim().toLowerCase()
  .replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[/?#:]/)[0];
// treat shop.x.com and x.com as the same wholesaler
const sameHost = (a, b) => !!a && !!b && (a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`));

// `fill` is off when the store already exists: a supplier link that arrives two messages after
// the build still gets attached, but the random ones must NOT be added a second time.
async function attachSources(enrollmentId, { supplierLinks, userId, sells, fill = true }) {
  const wanted = [...new Set(String(supplierLinks || "").split(/[\s,;|]+/)
    .map(hostOf).filter((h) => /\.[a-z]{2,}$/.test(h)))];

  const theirs = wanted.length
    ? (await query(`select id, name, base_url from sources where status='active'`)).rows
        .filter((s) => wanted.some((w) => sameHost(hostOf(s.base_url), w)))
    : [];
  const missing = wanted.filter((w) => !theirs.some((s) => sameHost(hostOf(s.base_url), w)));

  const chosen = theirs.length ? theirs : !fill ? [] : (await query(
    `select id from (
       select id, row_number() over (partition by category order by random()) as rn
         from sources where status='active') s
      where rn <= $1`, [PER_CATEGORY])).rows;

  for (const s of chosen) {
    await query(
      `insert into enrollment_sources (enrollment_id, source_id, categories) values ($1,$2,'{}')
       on conflict (enrollment_id, source_id) do nothing`, [enrollmentId, s.id]);
  }
  // A wholesaler we don't crawl yet goes into the owner's existing source-approval queue.
  // "Site ka link bhej do, add kar dete hain" is a promise the platform can keep — but only
  // if it gets queued instead of sitting in a chat nobody re-reads. on conflict: the same
  // link mentioned twice in one conversation must not become two requests.
  for (const site of missing) {
    await query(
      `insert into scrape_requests (user_id, site_url, category)
       select $1,$2,$3 where not exists (
         select 1 from scrape_requests where user_id=$1 and site_url=$2 and status='pending')`,
      [userId, `https://${site}`, sanitizeCategory(sells) || "other"]
    ).catch((e) => console.error("[wa-demo] source request", site, e.message));
  }
  return { attached: chosen.length, theirs: theirs.map((s) => s.name), missing };
}

// -> { url, slug, expires_at, enrollment_id, user_id, sources, their_suppliers, pending_suppliers, reused }
export async function createDemoStore({ phone, name, store_name, sells, whatsapp, city, logo_url, supplier_links }) {
  const storeName = String(store_name || name || "").trim().slice(0, 60);
  if (!storeName) throw Object.assign(new Error("store_name required"), { status: 400 });

  // One live demo per number: a second "bana do" returns the same link instead of a new store.
  const existing = (await query(
    `select l.demo_slug, l.demo_expires_at, l.demo_enrollment_id, l.demo_user_id, e.status
       from wa_leads l join enrollments e on e.id = l.demo_enrollment_id
      where right(l.phone,10) = $1 and l.demo_expires_at > now() and e.status = 'active'`,
    [digits(phone).slice(-10)])).rows[0];
  if (existing) {
    // The demo is usually built as soon as the store name and what they sell are known, so
    // their wholesaler often arrives afterwards. Attach it now (or queue it) rather than drop
    // it on the floor just because the store is already live.
    const late = supplier_links
      ? await attachSources(existing.demo_enrollment_id,
          { supplierLinks: supplier_links, userId: existing.demo_user_id, sells, fill: false })
      : {};
    return {
      url: demoUrl(existing.demo_slug), slug: existing.demo_slug, reused: true,
      expires_at: existing.demo_expires_at, enrollment_id: existing.demo_enrollment_id,
      their_suppliers: late.theirs || [], pending_suppliers: late.missing || [],
    };
  }

  const userId = await userForPhone(phone, name);
  const slug = await uniqueSlug(slugify(storeName));
  // status 'active' is the ONLY value the storefront serves publicly (resolveStore).
  const enr = (await query(
    `insert into enrollments (user_id, domain, type, slug, enrollment_key, status, categories)
     values ($1,$2,'hosted',$3,$4,'active','{}') returning id`,
    [userId, `${slug}.hosted`, slug, generateEnrollmentKey()])).rows[0];

  const expiresAt = new Date(Date.now() + DEMO_DAYS * 864e5);
  await query(
    `insert into site_settings (enrollment_id, store_name, preview_password, whatsapp, logo_url, address, announcement, sections, preset)
     values ($1,$2,$3,$4,$5,$6,$7,$8,'commerce')`,
    [enr.id, storeName, crypto.randomBytes(3).toString("hex"),
     digits(whatsapp || phone) || null, String(logo_url || "").trim() || null,
     JSON.stringify(city ? { city: String(city).slice(0, 60) } : {}),
     `Demo store — ${DEMO_DAYS} din ke liye. Apna banane ke liye account verify karke plan lijiye.`,
     JSON.stringify(PRESETS.commerce?.sections || [])]);

  const layout = layoutFor(sells);
  if (layout) await applyLayout(enr.id, layout);

  const { attached, theirs, missing } = await attachSources(enr.id, { supplierLinks: supplier_links, userId, sells });

  await query(
    `update wa_leads set demo_enrollment_id=$2, demo_slug=$3, demo_expires_at=$4, demo_user_id=$5,
            stage = case when stage in ('ready','details') then stage else 'details' end, updated_at=now()
      where right(phone,10) = $1`,
    [digits(phone).slice(-10), enr.id, slug, expiresAt, userId]);

  // What they gave us before the store existed: their logo, email and social links.
  // (.catch: a store without its logo beats no store)
  const known = (await query(`select logo_url, email, socials from wa_leads where right(phone,10)=$1 order by updated_at desc limit 1`,
    [digits(phone).slice(-10)]).catch((e) => { console.error("[wa-demo] lead details", e.message); return { rows: [] }; })).rows[0];
  if (known) await applyDetails(enr.id, { logo_url: logo_url ? "" : known.logo_url, email: known.email, ...socialLinks(known.socials) });

  return { url: demoUrl(slug), slug, expires_at: expiresAt, enrollment_id: enr.id, user_id: userId,
           sources: attached, their_suppliers: theirs, pending_suppliers: missing, reused: false };
}

// Past its 7 days and still nobody has bought a plan -> pause it. Paused stores are
// preview-locked, so the link stops working for shoppers but nothing is deleted: assign a
// plan and it comes back. Runs from the bot's tick; safe to call as often as you like.
export async function expireDemos() {
  const { rows } = await query(
    `update enrollments e set status='paused'
       from wa_leads l
      where l.demo_enrollment_id = e.id
        and l.demo_expires_at < now()
        and e.status = 'active' and e.plan_id is null and e.type = 'hosted'
      returning e.id, e.slug, l.phone`);
  if (rows.length) console.log(`[wa-demo] paused ${rows.length} expired demo store(s)`);
  return rows;
}

// "insta @shoehub" / a pasted link -> the links the storefront footer uses.
export function socialLinks(text) {
  const t = String(text || ""), out = {};
  const ig = t.match(/instagram\.com\/([a-z0-9_.]+)/i) || t.match(/(?:^|[\s:,])@([a-z0-9_.]{2,30})/i);
  const fb = t.match(/(?:facebook|fb)\.com\/([a-z0-9_.\-]+)/i);
  if (ig) out.instagram = `https://instagram.com/${ig[1].replace(/\.+$/, "")}`;
  if (fb) out.facebook = `https://facebook.com/${fb[1]}`;
  return out;
}

// Put details on a store. Blank or invalid values are skipped, so nothing is ever wiped.
// -> the names of the fields that were written
export async function applyDetails(enrollmentId, d) {
  const clean = {
    store_name: String(d.store_name || "").trim().slice(0, 60),
    whatsapp: /^\d{10,13}$/.test(digits(d.whatsapp)) ? canonMobile(d.whatsapp) : "",
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(d.email || "").trim()) ? String(d.email).trim().slice(0, 120) : "",
    logo_url: String(d.logo_url || "").trim(),
    city: String(d.city || "").trim().slice(0, 60),
    instagram: d.instagram || "", facebook: d.facebook || "",
  };
  const done = Object.keys(clean).filter((k) => clean[k]);
  if (!done.length) return [];
  const pick = (...ks) => JSON.stringify(Object.fromEntries(ks.filter((k) => clean[k]).map((k) => [k, clean[k]])));
  const r = await query(
    `update site_settings set store_name=coalesce(nullif($2,''),store_name), whatsapp=coalesce(nullif($3,''),whatsapp),
            email=coalesce(nullif($4,''),email), logo_url=coalesce(nullif($5,''),logo_url),
            address=coalesce(address,'{}'::jsonb) || $6::jsonb, social_urls=coalesce(social_urls,'{}'::jsonb) || $7::jsonb, updated_at=now()
      where enrollment_id=$1`,
    [enrollmentId, clean.store_name, clean.whatsapp, clean.email, clean.logo_url, pick("city"), pick("instagram", "facebook")]);
  return r.rowCount ? done : [];
}

// A client changes details in chat after their demo is live ("naam Shoe Palace kar do").
// Only what is NEW in this message is written, so a value they edited in the portal isn't
// overwritten every time the assistant repeats back what it knows. Demo stores only: once
// they are on a plan, the portal (or the owner) changes it. Their UPI id is never applied
// from chat — it decides where shoppers' money goes.
export async function applyLeadChanges(phone, before, after) {
  const changed = (k) => { const n = String(after?.[k] || "").trim(); return n && n !== String(before?.[k] || "").trim() ? n : ""; };
  const d = { store_name: changed("store_name"), city: changed("city"), whatsapp: changed("whatsapp_for_orders"),
              email: changed("email"), ...socialLinks(changed("socials")) };
  if (!Object.values(d).some(Boolean)) return [];
  const demo = await openDemo(phone);
  return demo ? applyDetails(demo.id, d) : [];
}
const openDemo = async (phone) => (await query(
  `select e.id, e.slug from wa_leads l join enrollments e on e.id=l.demo_enrollment_id
    where right(l.phone,10)=$1 and e.plan_id is null and e.status in ('active','paused') limit 1`, [digits(phone).slice(-10)])).rows[0];

// An image from a client: their logo, or something else (a product photo, a payment slip)?
// It's the logo when they are getting a demo AND either wrote "logo" with it or we just asked.
// -> { used:false } means "not a logo", and the bot hands the image to the owner as before.
const LOGO = /\blogo\b|लोगो/i;
export async function clientLogo({ phone, jid, caption = "", buffer }) {
  const last10 = digits(phone).slice(-10);
  if (last10.length < 10 || !jid || /\?|kitn|price|available/i.test(caption)) return { used: false };
  const lead = (await query(
    `select phone from wa_leads where right(phone,10)=$1
        and (demo_enrollment_id is not null or stage in ('demo_offered','demo_yes','details','ready')) limit 1`, [last10])).rows[0];
  if (!lead) return { used: false };
  if (!LOGO.test(caption)) {
    const asked = (await query(
      `select text from wa_messages where jid=$1 and role='us' and created_at > now() - interval '20 hours' order by id desc limit 2`, [jid])).rows;
    if (!asked.some((m) => LOGO.test(m.text))) return { used: false };
  }
  const { url } = await putStorefrontImage(buffer);
  await query(`update wa_leads set logo_url=$2, updated_at=now() where phone=$1`, [lead.phone, url]);
  const demo = await openDemo(phone);
  if (demo) await applyDetails(demo.id, { logo_url: url });
  return { used: true, store_url: demo ? demoUrl(demo.slug) : null };
}

// The owner names a store by its slug or its owner's mobile. A mobile with several stores
// means the WhatsApp demo if there is one, otherwise we ask rather than guess.
export async function findStore(target) {
  const t = String(target || "").trim().toLowerCase(), d = digits(t);
  const byPhone = d.length >= 10 && !/[a-z]/.test(t);
  const found = (await query(
    `select e.id, e.slug, e.status, e.expiry_date, s.store_name, p.name as plan_name, l.demo_expires_at,
            u.name as owner_name, u.email as owner_email, u.mobile as owner_mobile
       from enrollments e join users u on u.id=e.user_id
       left join site_settings s on s.enrollment_id=e.id
       left join plans p on p.id=e.plan_id
       left join wa_leads l on l.demo_enrollment_id=e.id
      where e.type='hosted' and e.status <> 'rejected' and ${byPhone
        ? "right(regexp_replace(coalesce(u.mobile,''), '[^0-9]', '', 'g'), 10) = $1" : "e.slug = $1"}`, [byPhone ? d.slice(-10) : t])).rows;
  if (!found.length) throw fail(404, `No store found for ${target}`);
  const demos = found.filter((s) => s.demo_expires_at);
  if (found.length > 1 && demos.length !== 1)
    throw fail(409, `That number has ${found.length} stores. Use the store's name instead: ${found.map((s) => s.slug).join(", ")}`);
  return found.length > 1 ? demos[0] : found[0];
}

// Owner: "logo shoe-hub" with an image, and "set shoe-hub city Surat". Works on any store.
export async function ownerLogo(target, buffer) {
  const s = await findStore(target);
  const { url } = await putStorefrontImage(buffer);
  await applyDetails(s.id, { logo_url: url });
  await audit("Changed store logo", s.slug, { url });
  return { slug: s.slug, url: demoUrl(s.slug) };
}
const SET_FIELDS = { name: "store_name", city: "city", whatsapp: "whatsapp", email: "email", instagram: "instagram", facebook: "facebook", layout: "layout" };
export async function ownerSet(target, field, value) {
  const key = SET_FIELDS[String(field || "").toLowerCase()];
  if (!key) throw fail(400, `I can set: ${Object.keys(SET_FIELDS).join(", ")}`);
  const s = await findStore(target);
  const v = String(value || "").trim();
  if (key === "layout") {
    if (!LAYOUTS[v.toLowerCase()]) throw fail(400, `Layouts: ${Object.entries(LAYOUTS).map(([k, x]) => `${k} (${x})`).join(", ")}`);
    await applyLayout(s.id, v.toLowerCase());
    await audit("Changed store layout", s.slug, { layout: v.toLowerCase() });
    return { slug: s.slug, url: demoUrl(s.slug), value: v.toLowerCase() };
  }
  const link = key === "instagram" ? socialLinks(/instagram\.com|^@/i.test(v) ? v : "@" + v)
    : key === "facebook" ? socialLinks(/(facebook|fb)\.com/i.test(v) ? v : "facebook.com/" + v) : { [key]: v };
  if (!(await applyDetails(s.id, link)).length) throw fail(400, `"${v}" doesn't look like a valid ${field}`);
  await audit(`Changed store ${field}`, s.slug, link);
  return { slug: s.slug, url: demoUrl(s.slug), value: link[key] };
}
const audit = (action, target, meta) => query(
  `insert into audit_log (actor, action, target, meta) values ('Owner (WhatsApp)', $1, $2, $3)`, [action, target, JSON.stringify(meta)])
  .catch((e) => console.error("[wa-demo] audit", e.message));

// Exact name wins, otherwise a part of the name — but only if it fits ONE plan.
export function matchPlan(plans, text) {
  const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const want = norm(text);
  if (!want) return null;
  const exact = plans.filter((p) => norm(p.name) === want);
  const hits = exact.length ? exact : plans.filter((p) => norm(p.name).includes(want));
  return hits.length === 1 ? hits[0] : null;
}

const fail = (status, message) => Object.assign(new Error(message), { status });
const planAmount = (p) => Number(p.discount_price != null && p.discount_price !== "" ? p.discount_price : p.price);

// Owner's "plan 98xxxxxxxx Starter [paid]": put a plan on that number's demo store.
// Without `expect` this only previews. The preview's token comes back as `expect`, so what
// gets applied is exactly the store, plan, amount and paid/unpaid the owner confirmed.
//
// The first period starts when the demo ends (free days are kept), and an unpaid invoice is
// due that same day: the store stays live until then, and billingTick expires it afterwards.
// NOT the portal's approve route: that sets 'approved', which takes a live store offline.
export async function assignDemoPlan({ phone, plan: planText, paid = false, expect }) {
  const last10 = digits(phone).slice(-10);
  if (last10.length < 10) throw fail(400, "a 10-digit mobile is needed");

  const plans = (await listPlans({ activeOnly: true })).filter((p) => !p.show_on_search && p.kind !== "wholesale");
  const plan = matchPlan(plans, planText);
  if (!plan) throw fail(400, `No single plan matches "${String(planText || "").trim()}". Plans: ` +
    (plans.map((p) => `${p.name} (₹${planAmount(p)})`).join(", ") || "none active"));

  const stores = (await query(
    `select e.id, e.slug, e.status, e.plan_id, p.name as plan_name, l.demo_expires_at is not null as is_demo,
            greatest(now(), coalesce(l.demo_expires_at, e.created_at + $2 * interval '1 day')) as starts_at
       from enrollments e
       join users u on u.id = e.user_id
       left join plans p on p.id = e.plan_id
       left join wa_leads l on l.demo_enrollment_id = e.id
      where e.type = 'hosted' and e.status in ('active','paused')
        and right(regexp_replace(coalesce(u.mobile,''), '[^0-9]', '', 'g'), 10) = $1`, [last10, DEMO_DAYS])).rows;
  const open = stores.filter((s) => !s.plan_id);
  const demos = open.filter((s) => s.is_demo);
  const pick = demos.length ? demos : open;
  if (!pick.length) throw fail(404, stores.length
    ? `${stores[0].slug} is already on ${stores[0].plan_name}. Change it in the portal`
    : `No demo store found for ${last10}`);
  if (pick.length > 1) throw fail(409, `That number has ${pick.length} stores without a plan (${pick.map((s) => s.slug).join(", ")}). Use the portal`);

  const store = pick[0];
  const amount = planAmount(plan);
  paid = !!paid || amount <= 0;   // nothing to collect on a free plan
  const token = [store.id, plan.id, amount, paid].join(":");
  const out = { url: demoUrl(store.slug), slug: store.slug, status: store.status, plan: plan.name, amount, paid,
                starts_at: store.starts_at, token };
  if (!expect) return { ...out, preview: true };
  if (expect !== token) throw fail(409, "The store or plan changed since you were asked. Send the plan command again");

  // `plan_id is null` in the update is the lock: a double confirm can't bill twice.
  const set = await query(`update enrollments set plan_id=$2 where id=$1 and plan_id is null`, [store.id, plan.id]);
  if (!set.rowCount) throw fail(409, `${store.slug} already has a plan`);
  let invoice;
  try {
    invoice = await generateInvoiceForEnrollment(store.id, { periodStart: store.starts_at });
    if (!invoice) throw new Error("Could not create the invoice");
  } catch (e) {
    await query(`update enrollments set plan_id=null where id=$1`, [store.id]);
    throw e;
  }
  if (paid) invoice = await markInvoicePaid(invoice.id);
  // it's their shop now, not a 7-day demo
  await query(`update site_settings set announcement='' where enrollment_id=$1 and announcement like 'Demo store %'`, [store.id]);
  await query(`insert into audit_log (actor, action, target, meta) values ('Owner (WhatsApp)', $1, $2, $3)`,
    [paid ? "Assigned plan + marked paid" : "Assigned plan + issued invoice", store.slug,
     JSON.stringify({ plan: plan.name, amount, invoice_no: invoice.invoice_no })])
    .catch((e) => console.error("[wa-demo] audit", e.message));
  return { ...out, invoice };
}

// For the owner's report: demos still running, and how long each has left.
export async function liveDemos() {
  return (await query(
    `select l.phone, l.name, l.demo_slug, l.demo_expires_at, e.status, e.plan_id is not null as has_plan,
            u.mobile_verified
       from wa_leads l join enrollments e on e.id = l.demo_enrollment_id
       left join users u on u.id = l.demo_user_id
      where l.demo_enrollment_id is not null
      order by l.demo_expires_at desc limit 25`)).rows;
}

// Which supplier a demo store gets built from is the whole hook, and it turns on host
// matching — run `node portal/waDemo.js` after touching hostOf/sameHost.
if (import.meta.url === (await import("url")).pathToFileURL(process.argv[1] || "").href) {
  const assert = (await import("assert")).strict;
  assert.equal(hostOf("https://www.Shoemartt.in/collections/nike?page=2"), "shoemartt.in");
  assert.equal(hostOf("shoemartt.in"), "shoemartt.in");
  assert.equal(hostOf("http://srtrendyhub.cartpe.in:443/"), "srtrendyhub.cartpe.in");
  assert.equal(sameHost("shoemartt.in", "shoemartt.in"), true);
  assert.equal(sameHost("shop.shoemartt.in", "shoemartt.in"), true);   // their subdomain, our site
  assert.equal(sameHost("shoemartt.in", "shoemartt.com"), false);      // different TLD, different shop
  assert.equal(sameHost("myshoemartt.in", "shoemartt.in"), false);     // not a subdomain, just a suffix
  assert.equal(sameHost("", "shoemartt.in"), false);
  assert.deepEqual(socialLinks("insta @shoe.hub_01"), { instagram: "https://instagram.com/shoe.hub_01" });
  assert.deepEqual(socialLinks("https://www.facebook.com/shoehub, https://instagram.com/shoehub?x=1"),
    { instagram: "https://instagram.com/shoehub", facebook: "https://facebook.com/shoehub" });
  assert.deepEqual(socialLinks("me@gmail.com"), {});                   // an email is not a handle
  assert.equal(layoutFor("Jerseys"), "atelier"); assert.equal(layoutFor("watches"), "chrono");
  assert.equal(layoutFor("sneakers, shoes"), "drip"); assert.equal(layoutFor("shoes and watches"), null); assert.equal(layoutFor(""), null);
  // the wrong plan here is the wrong bill
  const plans = [{ name: "Starter" }, { name: "Starter Plus" }, { name: "Pro Yearly" }];
  assert.equal(matchPlan(plans, " starter ").name, "Starter");         // exact beats partial
  assert.equal(matchPlan(plans, "yearly").name, "Pro Yearly");
  assert.equal(matchPlan(plans, "start"), null);                       // fits two: never guess
  assert.equal(matchPlan(plans, ""), null);
  console.log("waDemo ok");
}
