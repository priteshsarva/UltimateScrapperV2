// Change a product source's site link (e.g. x.cartpe.in -> x.cartpe.shop) and
// rewrite it everywhere it is stored: the source row, its category links, and
// every product of that source in SQLite (live + archive).
//
// Why products must be rewritten too: the scrapers recognise an existing product
// by productUrl. Change only the source link and the next crawl inserts every
// product again under the new link, leaving the old copies stale.
//
// Only the HOST changes; product paths are kept. A wholesaler who moved to a
// different platform (different product paths) needs a fresh scrape instead.
import fs from "fs";
import path from "path";
import { query } from "./db.js";
import { listSources } from "./sources.js";
import { dbManager } from "../models/dbManager.js";

const hostOf = (u) => String(u || "").trim().toLowerCase()
  .replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

// "4foxindia.cartpe.in" with from "cartpe.in" to "cartpe.shop" -> "4foxindia.cartpe.shop".
// `from` matches a whole host or a dot-bounded suffix, never a partial label.
export function mapHost(host, from, to) {
  if (host === from) return to;
  return host.endsWith("." + from) ? host.slice(0, -from.length) + to : null;
}

const get = (DB, sql, p) => new Promise((res, rej) => DB.get(sql, p, (e, r) => (e ? rej(e) : res(r))));
const run = (DB, sql, p) => new Promise((res, rej) => DB.run(sql, p, function (e) { e ? rej(e) : res(this.changes); }));

// Every column a source link can appear in.
const LINK_COLS = ["productUrl", "productFetchedFrom", "featuredimg", "imageUrl", "videoUrl", "productShortDescription", "productDescription"];
// instr on "<col>/" so "https://host" (no trailing slash) and "https://host/..." both
// match "://host/" while "://host.evil.com" and "://hostx" do not. No LIKE wildcards.
const IN_SCOPE = `(instr(productUrl || '/', ?) > 0 OR instr(productFetchedFrom || '/', ?) > 0)`;
// An old-link row whose rewritten URL already exists (the product was already
// re-scraped under the new link) — the new copy is the fresher one, so drop the old.
const IS_DUP = `instr(productUrl || '/', ?) > 0 AND replace(productUrl, ?, ?) IN
  (SELECT productUrl FROM PRODUCTS WHERE instr(productUrl || '/', ?) > 0)`;

// Count (and with apply=true, rewrite) one SQLite db. Returns { products, duplicates }.
export async function rewriteDbLinks(DB, oldHost, newHost, apply) {
  const oldN = `://${oldHost}/`, newN = `://${newHost}/`, oldP = `://${oldHost}`, newP = `://${newHost}`;
  const products = (await get(DB, `SELECT COUNT(*) n FROM PRODUCTS WHERE ${IN_SCOPE}`, [oldN, oldN])).n;
  const duplicates = (await get(DB, `SELECT COUNT(*) n FROM PRODUCTS WHERE ${IS_DUP}`, [oldN, oldP, newP, newN])).n;
  if (apply && products) {
    // Only delete when there's actually a collision. These per-category dbs have
    // a malformed ProductSizes->PRODUCTS foreign key, so with foreign_keys=ON any
    // DELETE on PRODUCTS is rejected at prepare time ("foreign key mismatch") even
    // for 0 matches — so skip the statement entirely when duplicates=0, and turn
    // enforcement off around it when we must run it.
    // ponytail: the few deleted dups leave orphan junction rows (ProductSizes etc.);
    // harmless (listings read PRODUCTS directly) — a cleanup pass can reap them.
    if (duplicates) {
      await run(DB, `PRAGMA foreign_keys=OFF`);
      try {
        await run(DB, `DELETE FROM PRODUCTS WHERE ${IS_DUP}`, [oldN, oldP, newP, newN]);
      } finally {
        await run(DB, `PRAGMA foreign_keys=ON`);
      }
    }
    const set = LINK_COLS.map((c) => `${c} = replace(${c}, ?, ?)`).join(", ");
    await run(DB, `UPDATE PRODUCTS SET ${set} WHERE ${IN_SCOPE}`, [...LINK_COLS.flatMap(() => [oldP, newP]), oldN, oldN]);
  }
  return { products, duplicates };
}

// Preview (apply=false) or apply a host change to every source whose host is `from`
// or ends in ".from", optionally limited to `ids`. Safe to re-run.
export async function changeSourceLinks({ from, to, ids = null, apply = false }) {
  from = hostOf(from); to = hostOf(to);
  if (!HOST_RE.test(from) || !HOST_RE.test(to) || from === to) {
    const e = new Error("Enter two different site links, e.g. cartpe.in and cartpe.shop"); e.status = 400; throw e;
  }
  const out = [];
  for (const src of await listSources()) {
    if (ids && !ids.includes(src.id)) continue;
    if (String(src.base_url || "").includes("?")) continue; // JD API sources: the link is an API query, not a site
    const oldHost = hostOf(src.base_url);
    const newHost = mapHost(oldHost, from, to);
    if (!newHost) continue;

    let products = 0, duplicates = 0;
    for (const cat of [src.category, `${src.category}_archive`]) {
      // getDb would CREATE a missing file — never do that just to look.
      if (!cat || !fs.existsSync(path.join(dbManager.dbFolder, `${String(cat).toLowerCase()}.db`))) continue;
      const r = await rewriteDbLinks(await dbManager.getDb(cat), oldHost, newHost, apply);
      products += r.products; duplicates += r.duplicates;
    }

    // Stores find a source's products by "search_key appears in the product's site
    // link". If the key lived in the old host but not the new one, move it too.
    const key = String(src.search_key || "").toLowerCase();
    const searchKey = key && oldHost.includes(key) && !newHost.includes(key) ? newHost : src.search_key;
    const newUrl = String(src.base_url).replace(new RegExp(oldHost.replace(/[.]/g, "\\."), "i"), newHost);

    if (apply) {
      await query(`update sources set base_url=$1, search_key=$2 where id=$3`, [newUrl, searchKey, src.id]);
      await query(
        `update source_categories set url = replace(url, $1, $2) where source_id=$3 and url is not null`,
        [`://${oldHost}`, `://${newHost}`, src.id]
      ).catch(() => {}); // column is optional on older schemas
    }
    out.push({ id: src.id, name: src.name, status: src.status, old_url: src.base_url, new_url: newUrl,
      products, duplicates, search_key_changed: searchKey !== src.search_key ? searchKey : null });
  }
  return { applied: !!apply, from, to, sources: out };
}

// Mark every product of one host out of stock (availability=0). Host-boundary
// match so famwatch never touches famwatch1. Returns rows changed.
export async function zeroAvailabilityForHost(DB, host) {
  const n = `://${host}/`;
  return run(DB, `UPDATE PRODUCTS SET availability=0 WHERE ${IN_SCOPE} AND availability NOT IN (0,'0')`, [n, n]);
}

// Swap cartpe.in <-> cartpe.shop in a host. Returns null if neither TLD present.
export function altCartpeHost(host) {
  if (host.endsWith(".cartpe.in")) return host.slice(0, -3) + ".shop";
  if (host.endsWith(".cartpe.shop")) return host.slice(0, -5) + ".in";
  return null;
}

// A store is alive if POST /api/all-category returns 200 (cartpe's SPA shell and
// even nonexistent subdomains return 200 on the homepage, but the API 500s when
// the store does not exist). Lenient: one 200 in `tries` attempts = alive, so a
// transient blip can't condemn a store.
export async function cartpeAlive(host, { tries = 3, timeoutMs = 15000 } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), timeoutMs);
      const r = await fetch(`https://${host}/api/all-category`, {
        method: "POST", signal: c.signal,
        headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0" },
      });
      clearTimeout(t);
      if (r.status === 200) return true;
    } catch { /* network error — retry */ }
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

// Check every cartpe source and (with apply) fix it, per the owner's rule:
//   existing link loads            -> keep, no change
//   existing dead, .shop/.in loads -> switch to the working link + rewrite products
//   both dead                      -> pause the source + set all its products out of stock
// `probe` is injectable for the self-check. JD API sources (base_url has "?") are skipped.
// Run async fn over items with at most `n` in flight. No dep; keeps the probe
// phase from taking minutes when done one-at-a-time over ~80 live sites.
async function pool(items, n, fn) {
  const res = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; res[k] = await fn(items[k], k); }
  }));
  return res;
}

export async function auditCartpeLinks({ apply = false, probe = cartpeAlive, sources = null, move = changeSourceLinks } = {}) {
  const all = (sources || await listSources()).filter(
    (s) => hostOf(s.base_url).includes("cartpe.") && !String(s.base_url || "").includes("?")
  );
  // Phase 1: probe liveness concurrently (pure network, safe to parallelize).
  const live = await pool(all, 10, async (s) => {
    const host = hostOf(s.base_url);
    if (await probe(host)) return { existing: true };
    const alt = altCartpeHost(host);
    return { existing: false, altAlive: alt ? await probe(alt) : false };
  });

  // Phase 2: act on the result sequentially (DB writes one at a time).
  const out = [];
  for (let k = 0; k < all.length; k++) {
    const src = all[k], host = hostOf(src.base_url), alt = altCartpeHost(host);
    if (live[k].existing) { out.push({ id: src.id, name: src.name, host, action: "keep" }); continue; }

    if (live[k].altAlive) {
      const r = await move({
        from: host.endsWith(".in") ? "cartpe.in" : "cartpe.shop",
        to: alt.endsWith(".in") ? "cartpe.in" : "cartpe.shop",
        ids: [src.id], apply,
      });
      out.push({ id: src.id, name: src.name, host, action: "moved", new_host: alt, products: r.sources[0]?.products || 0 });
      continue;
    }

    // both dead
    let zeroed = 0, available = 0;
    for (const cat of [src.category, `${src.category}_archive`]) {
      if (!cat || !fs.existsSync(path.join(dbManager.dbFolder, `${String(cat).toLowerCase()}.db`))) continue;
      const DB = await dbManager.getDb(cat);
      const n = `://${host}/`;
      available += (await get(DB, `SELECT COUNT(*) c FROM PRODUCTS WHERE ${IN_SCOPE} AND availability NOT IN (0,'0')`, [n, n])).c;
      if (apply) zeroed += await zeroAvailabilityForHost(DB, host);
    }
    if (apply) await query(`update sources set status='paused' where id=$1`, [src.id]).catch(() => {});
    out.push({ id: src.id, name: src.name, host, action: "deactivated", was: src.status, in_stock: available, zeroed });
  }
  const tally = (a) => out.filter((x) => x.action === a).length;
  return { applied: !!apply, keep: tally("keep"), moved: tally("moved"), deactivated: tally("deactivated"), sources: out };
}

// Self-check: node portal/sourceLink.js
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("portal/sourceLink.js")) {
  const assert = (await import("assert")).default;
  const sqlite3 = (await import("sqlite3")).default;
  assert.equal(mapHost("4foxindia.cartpe.in", "cartpe.in", "cartpe.shop"), "4foxindia.cartpe.shop");
  assert.equal(mapHost("a.cartpe.in", "a.cartpe.in", "b.cartpe.shop"), "b.cartpe.shop");
  assert.equal(mapHost("xcartpe.in", "cartpe.in", "cartpe.shop"), null);       // partial label
  assert.equal(mapHost("a.jdwebconnect.com", "cartpe.in", "cartpe.shop"), null);

  const DB = new sqlite3.Database(":memory:");
  await run(DB, `CREATE TABLE PRODUCTS (productId INTEGER PRIMARY KEY, ${LINK_COLS.join(" TEXT, ")} TEXT)`, []);
  const ins = (url, from, img = "https://cdn.cartpe.in/images/a.jpg") =>
    run(DB, `INSERT INTO PRODUCTS (productUrl, productFetchedFrom, featuredimg) VALUES (?,?,?)`, [url, from, img]);
  await ins("https://fam.cartpe.in/product-detail/a-fam", "https://fam.cartpe.in");
  await ins("https://fam.cartpe.in/product-detail/b-fam", "https://fam.cartpe.in");
  await ins("https://fam.cartpe.shop/product-detail/b-fam", "https://fam.cartpe.shop"); // already re-scraped
  await ins("https://fam1.cartpe.in/product-detail/c", "https://fam1.cartpe.in");       // different store
  await ins("https://fam.cartpe.info/product-detail/d", "https://fam.cartpe.info");     // look-alike host

  assert.deepEqual(await rewriteDbLinks(DB, "fam.cartpe.in", "fam.cartpe.shop", false), { products: 2, duplicates: 1 });
  assert.equal((await get(DB, `SELECT COUNT(*) n FROM PRODUCTS WHERE productUrl LIKE '%cartpe.shop%'`, [])).n, 1, "preview changes nothing");
  await rewriteDbLinks(DB, "fam.cartpe.in", "fam.cartpe.shop", true);
  const rows = await new Promise((res) => DB.all(`SELECT productUrl u, productFetchedFrom f, featuredimg i FROM PRODUCTS ORDER BY u`, (e, r) => res(r)));
  assert.deepEqual(rows.map((r) => r.u), [
    "https://fam.cartpe.info/product-detail/d",
    "https://fam.cartpe.shop/product-detail/a-fam",
    "https://fam.cartpe.shop/product-detail/b-fam",
    "https://fam1.cartpe.in/product-detail/c",
  ]);
  assert.equal(rows[1].f, "https://fam.cartpe.shop");
  assert.ok(rows.every((r) => r.i === "https://cdn.cartpe.in/images/a.jpg"), "image host untouched");
  assert.deepEqual(await rewriteDbLinks(DB, "fam.cartpe.in", "fam.cartpe.shop", true), { products: 0, duplicates: 0 }, "re-run is a no-op");

  // altCartpeHost
  assert.equal(altCartpeHost("4fox.cartpe.in"), "4fox.cartpe.shop");
  assert.equal(altCartpeHost("4fox.cartpe.shop"), "4fox.cartpe.in");
  assert.equal(altCartpeHost("x.jdwebconnect.com"), null);

  // zeroAvailabilityForHost: host-boundary, never touches the look-alike sibling
  const DB2 = new sqlite3.Database(":memory:");
  await run(DB2, `CREATE TABLE PRODUCTS (productId INTEGER PRIMARY KEY, productUrl TEXT, productFetchedFrom TEXT, availability INTEGER)`, []);
  const insA = (url, av) => run(DB2, `INSERT INTO PRODUCTS (productUrl, productFetchedFrom, availability) VALUES (?,?,?)`, [url, url.replace(/\/product.*/, ""), av]);
  await insA("https://famwatch.cartpe.in/product-detail/a", 1);
  await insA("https://famwatch.cartpe.in/product-detail/b", 0);
  await insA("https://famwatch1.cartpe.in/product-detail/c", 1); // sibling — must stay
  assert.equal(await zeroAvailabilityForHost(DB2, "famwatch.cartpe.in"), 1, "only the in-stock famwatch row flips");
  const av = await new Promise((res) => DB2.all(`SELECT productUrl u, availability a FROM PRODUCTS ORDER BY u`, (e, r) => res(r)));
  assert.deepEqual(av.map((r) => r.a), [0, 0, 1], "sibling famwatch1 untouched");

  // auditCartpeLinks classify (apply:false, injected probe + source list, no network/db).
  // "alive" set: classyslide (.in works -> keep), movedstore (.in dead, .shop works -> moved).
  const probe = async (h) => new Set(["classyslide.cartpe.in", "movedstore.cartpe.shop"]).has(h);
  const sources = [
    { id: "classyslide", name: "A", base_url: "https://classyslide.cartpe.in/", category: "nope", search_key: "classyslide", status: "active" },
    { id: "movedstore", name: "B", base_url: "https://movedstore.cartpe.in/", category: "nope", search_key: "movedstore", status: "active" },
    { id: "deadstore", name: "C", base_url: "https://deadstore.cartpe.in/", category: "nope", search_key: "deadstore", status: "active" },
    { id: "jd1", name: "D", base_url: "https://x/api?wholesaler_id=wid_1", category: "jd", search_key: "x", status: "active" }, // skipped
  ];
  const move = async (o) => ({ sources: [{ products: 7 }], ...o }); // stub: no DB
  const rep = await auditCartpeLinks({ apply: false, probe, sources, move }); // category "nope" has no .db -> deactivated counts 0
  assert.deepEqual([rep.keep, rep.moved, rep.deactivated], [1, 1, 1]);
  assert.equal(rep.sources.find((s) => s.id === "classyslide").action, "keep");
  assert.equal(rep.sources.find((s) => s.id === "movedstore").action, "moved");
  assert.equal(rep.sources.find((s) => s.id === "movedstore").new_host, "movedstore.cartpe.shop");
  assert.equal(rep.sources.find((s) => s.id === "deadstore").action, "deactivated");
  assert.ok(!rep.sources.some((s) => s.id === "jd1"), "JD API source skipped");

  // FK-mismatch regression: real per-category dbs have a malformed ProductSizes
  // FK, so with foreign_keys=ON any DELETE on PRODUCTS throws "foreign key
  // mismatch". Reproduce it (child FK -> a non-unique parent column we don't
  // update) and prove rewriteDbLinks still dedups+rewrites without throwing.
  const DB3 = new sqlite3.Database(":memory:");
  await run(DB3, `CREATE TABLE PRODUCTS (productId INTEGER PRIMARY KEY AUTOINCREMENT, catName TEXT, ${LINK_COLS.join(" TEXT, ")} TEXT)`, []);
  await run(DB3, `CREATE TABLE ProductSizes (ProductId INTEGER, SizeId INTEGER, FOREIGN KEY (ProductId) REFERENCES PRODUCTS(catName) ON DELETE CASCADE)`, []);
  await run(DB3, `PRAGMA foreign_keys=ON`, []);
  const ins3 = (url) => run(DB3, `INSERT INTO PRODUCTS (productUrl, productFetchedFrom) VALUES (?,?)`, [url, url.replace(/\/product.*/, "")]);
  await ins3("https://z.cartpe.in/product-detail/a");
  await ins3("https://z.cartpe.in/product-detail/b");
  await ins3("https://z.cartpe.shop/product-detail/b"); // dup of b, already under new link
  let threw = false;
  try { await run(DB3, `DELETE FROM PRODUCTS WHERE productId=1`, []); }
  catch (e) { threw = /foreign key mismatch/i.test(e.message); }
  assert.ok(threw, "plain DELETE on PRODUCTS must fail with FK on (reproduces the bug)");
  assert.deepEqual(await rewriteDbLinks(DB3, "z.cartpe.in", "z.cartpe.shop", true), { products: 2, duplicates: 1 });
  const urls3 = (await new Promise((res) => DB3.all(`SELECT productUrl u FROM PRODUCTS ORDER BY u`, (e, r) => res(r)))).map((x) => x.u);
  assert.deepEqual(urls3, ["https://z.cartpe.shop/product-detail/a", "https://z.cartpe.shop/product-detail/b"], "dup dropped, links rewritten, no throw");

  console.log("sourceLink OK");
  process.exit(0);
}
