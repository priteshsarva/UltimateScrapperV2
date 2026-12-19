// Admin: browse JD Web & Ship wholesalers and add any ONE as its own METHOD_D
// source (so a store can enrol a single wholesaler, not the whole network).
//   app.use("/portal/admin/jd", jdWholesalerRoutes)
//
// Each added source:
//   method    = METHOD_D
//   category  = 'jd'                         (one shared jd.db; products are
//                                             partitioned per source by search_key)
//   base_url  = <API>?wholesaler_id=wid_..   (METHOD_D reads the filter from here)
//   search_key= <sub>.jdwebconnect.com       (matches productFetchedFrom, so
//                                             sync-feed serves only this wholesaler)
import { Router } from "express";
import { requireAuth, requireAdmin } from "./auth.js";
import { listSources, upsertSource } from "./sources.js";
import { enqueueScrape } from "./scrapeQueue.js";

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
const widOf = (base) => { try { return new URL(base).searchParams.get("wholesaler_id"); } catch { return null; } };

// GET /portal/admin/jd/wholesalers -> every JD wholesaler + whether it's already a source
router.get("/wholesalers", async (_req, res) => {
  try {
    const wl = await jdGet("/products/wholesalers?limit=1000");
    const srcs = await listSources();
    const added = new Set(srcs.filter((s) => s.method === "METHOD_D").map((s) => widOf(s.base_url)).filter(Boolean));
    res.json({
      wholesalers: (Array.isArray(wl) ? wl : []).map((w) => ({
        wholesaler_id: w.wholesaler_id, store_name: w.store_name, added: added.has(w.wholesaler_id),
      })),
    });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// POST /portal/admin/jd/wholesalers/add { wholesaler_id, store_name? } -> create the source
router.post("/wholesalers/add", async (req, res) => {
  const wid = String((req.body && req.body.wholesaler_id) || "").trim();
  if (!wid) return res.status(400).json({ error: "wholesaler_id required" });
  try {
    // one product resolves the wholesaler's real subdomain + name
    const d = await jdGet(`/products/search?wholesaler_id=${encodeURIComponent(wid)}&page=1`);
    const first = Array.isArray(d) && d[0];
    if (!first) return res.status(404).json({ error: "wholesaler has no products" });
    const sub = String(first.subdomain_v2 || "").replace(/^https?:\/\//, "").replace(/\/+$/, ""); // host only
    if (!sub) return res.status(502).json({ error: "could not resolve wholesaler subdomain" });
    const name = String((req.body && req.body.store_name) || first.store_name || wid).trim();
    const id = "jd-" + (slug(sub.split(".")[0]) || slug(name));
    const source = await upsertSource({
      id, name, category: "jd", method: "METHOD_D",
      base_url: `${API}?wholesaler_id=${wid}`, search_key: sub, status: "active",
    });
    enqueueScrape(source); // crawl this wholesaler's products right away (fire-and-forget)
    res.json({ ok: true, source, scraping: true });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

export default router;
