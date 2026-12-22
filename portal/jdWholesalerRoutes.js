// Admin: fold JD Web & Ship wholesalers into our source registry.
//   app.use("/portal/admin/jd", jdWholesalerRoutes)
//
// Each JD wholesaler becomes its OWN source (like the old per-site sources), so a
// single wholesaler can be attached to any store:
//   method    = METHOD_D
//   category  = 'jd'                         (one shared jd.db; partitioned by search_key)
//   base_url  = <API>?wholesaler_id=wid_..   (METHOD_D crawls just this wholesaler)
//   search_key= <sub>.jdwebconnect.com       (its NEW domain; matches productFetchedFrom)
//
// jdwebconnect.com is JD's NEW domain for every wholesaler. The OLD domain was
// jdwebnship.com (our existing METHOD_B sources). Adding a wholesaler SUPERSEDES
// its old jdwebnship source: re-point any stores onto the new source, delete the
// old source's products (no duplicates), then remove the old source.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Router } from "express";
import { requireAuth, requireAdmin } from "./auth.js";
import { query } from "./db.js";
import { listSources, upsertSource } from "./sources.js";
import { enqueueScrape } from "./scrapeQueue.js";
import { dbManager } from "../models/dbManager.js";

const DB_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../databases");
const dbCategories = () => { try { return fs.readdirSync(DB_FOLDER).filter((f) => f.endsWith(".db") && !f.endsWith("_archive.db")).map((f) => f.slice(0, -3)); } catch { return []; } };

const API = "https://productsearchapi.jdwebnship.in/api";
const router = Router();
router.use(requireAuth, requireAdmin);

async function jdGet(path) {
  const r = await fetch(API + path, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error("JD API HTTP " + r.status);
  const j = await r.json();
  return j && Object.prototype.hasOwnProperty.call(j, "data") ? j.data : j;
}
const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const widOf = (base) => { try { return new URL(base).searchParams.get("wholesaler_id"); } catch { return null; } };
const run = (DB, sql, p = []) => new Promise((res) => DB.run(sql, p, function () { res(this ? this.changes : 0); }));

// An OLD jdwebnship source for the same wholesaler, matched by subdomain label.
function oldMatch(label, srcs) {
  const L = norm(label);
  if (L.length < 4) return null;
  return srcs.find((s) => {
    const isOld = /jdwebnship/i.test(s.base_url || "") || /jdwebnship/i.test(s.search_key || "") || s.method === "METHOD_B";
    if (!isOld) return null;
    const key = norm(s.search_key) || norm(s.id);
    return key && (key === L || key.includes(L) || L.includes(key));
  }) || null;
}

// Supersede an old jdwebnship source: move its stores to newId, delete its
// products, delete the source. Best-effort; never throws.
async function supersede(old, newId) {
  try {
    // re-point multi-source enrolments (skip where the store already has the new one)
    await query(
      `update enrollment_sources es set source_id=$1
         where es.source_id=$2
           and not exists (select 1 from enrollment_sources e2
                            where e2.enrollment_id=es.enrollment_id and e2.source_id=$1)`,
      [newId, old.id]
    ).catch(() => {});
    await query(`delete from enrollment_sources where source_id=$1`, [old.id]).catch(() => {});
    await query(`update enrollments set source_id=$1 where source_id=$2`, [newId, old.id]).catch(() => {});
    // delete the old source's products from its db
    if (old.category && old.search_key) {
      try { const DB = await dbManager.getDb(old.category); await run(DB, `DELETE FROM PRODUCTS WHERE productFetchedFrom LIKE ?`, [`%${old.search_key}%`]); } catch {}
    }
    await query(`delete from sources where id=$1`, [old.id]).catch(() => {});
    return old.id;
  } catch { return null; }
}

// create the per-wholesaler source (+ supersede its old jdwebnship twin). Returns {source, superseded}
async function addWholesaler(wid, srcs, storeNameHint) {
  const d = await jdGet(`/products/search?wholesaler_id=${encodeURIComponent(wid)}&page=1`);
  const first = Array.isArray(d) && d[0];
  if (!first) return { error: "wholesaler has no products" };
  const sub = String(first.subdomain_v2 || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (!sub) return { error: "could not resolve subdomain" };
  const label = sub.split(".")[0];
  const name = String(storeNameHint || first.store_name || wid).trim();
  const source = await upsertSource({
    id: "jd-" + (slug(label) || slug(name)), name, category: "jd", method: "METHOD_D",
    base_url: `${API}?wholesaler_id=${wid}`, search_key: sub, status: "active",
  });
  const old = oldMatch(label, srcs);
  const superseded = old ? await supersede(old, source.id) : null;
  enqueueScrape(source); // crawl this wholesaler now
  return { source, superseded };
}

// GET /portal/admin/jd/wholesalers -> every JD wholesaler + flags
router.get("/wholesalers", async (_req, res) => {
  try {
    const wl = await jdGet("/products/wholesalers?limit=1000");
    const srcs = await listSources();
    const addedWids = new Set(srcs.filter((s) => s.method === "METHOD_D").map((s) => widOf(s.base_url)).filter(Boolean));
    res.json({
      wholesalers: (Array.isArray(wl) ? wl : []).map((w) => ({
        wholesaler_id: w.wholesaler_id,
        store_name: w.store_name,
        added: addedWids.has(w.wholesaler_id),
        old_source: (oldMatch(norm(w.store_name), srcs) || {}).id || null, // heuristic hint
      })),
    });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// POST /portal/admin/jd/rebuild -> wipe every JD (jdwebconnect) product across all
// category DBs, then re-crawl every METHOD_D source. Needed after the product-URL
// format changed (old rows keyed on the SKU-url would duplicate against new slug-urls).
router.post("/rebuild", async (_req, res) => {
  try {
    let deleted = 0;
    for (const cat of dbCategories()) {
      try { const DB = await dbManager.getDb(cat); deleted += await run(DB, `DELETE FROM PRODUCTS WHERE productFetchedFrom LIKE ?`, [`%jdwebconnect%`]); } catch {}
    }
    const srcs = (await listSources()).filter((s) => s.method === "METHOD_D");
    for (const s of srcs) enqueueScrape(s);
    res.json({ ok: true, deleted, recrawling: srcs.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /portal/admin/jd/wholesalers/add { wholesaler_id, store_name? }
router.post("/wholesalers/add", async (req, res) => {
  const wid = String((req.body && req.body.wholesaler_id) || "").trim();
  if (!wid) return res.status(400).json({ error: "wholesaler_id required" });
  try {
    const srcs = await listSources();
    const r = await addWholesaler(wid, srcs, req.body && req.body.store_name);
    if (r.error) return res.status(502).json(r);
    res.json({ ok: true, ...r, scraping: true });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// GET  /portal/admin/jd/aggregate -> is the old "all wholesalers" source still around?
// DELETE same path -> remove it + its jdsearch.db products (refused if a store uses it).
// The aggregate is the METHOD_D source with NO wholesaler_id in its base_url (it crawled
// everything into jdsearch.db). Per-wholesaler sources (category 'jd') replace it.
function findAggregate(srcs) {
  return srcs.find((s) => s.method === "METHOD_D" && s.category === "jdsearch" && !widOf(s.base_url)) || null;
}
router.get("/aggregate", async (_req, res) => {
  try { res.json({ aggregate: findAggregate(await listSources()) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
router.delete("/aggregate", async (_req, res) => {
  try {
    const agg = findAggregate(await listSources());
    if (!agg) return res.json({ ok: true, removed: 0 });
    const uses = Number((await query(
      `select (select count(*) from enrollment_sources where source_id=$1)
            + (select count(*) from enrollments where source_id=$1) as n`, [agg.id]
    )).rows[0]?.n || 0);
    if (uses > 0) return res.status(409).json({ error: `Attached to ${uses} storefront(s) — detach it first.` });
    let products = 0;
    try { const DB = await dbManager.getDb(agg.category); products = await run(DB, `DELETE FROM PRODUCTS`); } catch {}
    await query(`delete from sources where id=$1`, [agg.id]).catch(() => {});
    res.json({ ok: true, removed: 1, id: agg.id, products });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// POST /portal/admin/jd/wholesalers/add-all -> add every not-yet-added wholesaler
router.post("/wholesalers/add-all", async (_req, res) => {
  try {
    const wl = await jdGet("/products/wholesalers?limit=1000");
    let srcs = await listSources();
    const addedWids = new Set(srcs.filter((s) => s.method === "METHOD_D").map((s) => widOf(s.base_url)).filter(Boolean));
    let added = 0, superseded = 0, failed = 0;
    for (const w of (Array.isArray(wl) ? wl : [])) {
      if (addedWids.has(w.wholesaler_id)) continue;
      try {
        const r = await addWholesaler(w.wholesaler_id, srcs, w.store_name);
        if (r.error) { failed++; continue; }
        added++; if (r.superseded) superseded++;
        srcs = await listSources(); // refresh so the next iteration sees new/removed
      } catch { failed++; }
    }
    res.json({ ok: true, added, superseded, failed });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

export default router;
