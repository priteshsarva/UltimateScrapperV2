// /portal/admin/sources/*  — admin control over the scrape registry.
import { Router } from "express";
import { requireAuth, requireAdmin } from "./auth.js";
import { listSources, getSource, upsertSource, setSourceStatus, deleteSource, deleteSourceProducts } from "./sources.js";
import { enqueueScrape, scrapeQueue, scrapeQueueDepth, scrapeState } from "./scrapeQueue.js";
import { changeSourceLinks, auditCartpeLinks } from "./sourceLink.js";

const router = Router();
router.use(requireAuth, requireAdmin);

// GET /portal/admin/sources?status=active
router.get("/", async (req, res) => {
  res.json({ sources: await listSources({ status: req.query.status }) });
});

// GET /portal/admin/sources/scrape-status  -> is the big update running, + queue depth
// (must be declared before any "/:id" route so it isn't captured as an id).
router.get("/scrape-status", (_req, res) => {
  res.json({ batchRunning: !!scrapeState.batchRunning, depth: scrapeQueueDepth() });
});

// POST /portal/admin/sources/change-link  { from, to, ids?, apply? }
// Wholesaler moved to a new site link (x.cartpe.in -> x.cartpe.shop). Without
// apply it only previews. `from` may be one full host or a domain shared by many
// sources; `ids` limits it to the ticked ones. Applying runs inside the scrape
// queue and is refused while a scrape is in flight, so a crawl can't be writing
// products under the old link at the same moment.
router.post("/change-link", async (req, res) => {
  const { from, to, ids, apply } = req.body || {};
  try {
    if (apply && (scrapeState.batchRunning || scrapeQueueDepth() > 0))
      return res.status(409).json({ error: "A scrape is running — try again once it finishes." });
    const job = () => changeSourceLinks({ from, to, ids: Array.isArray(ids) ? ids : null, apply: !!apply });
    res.json(await (apply ? scrapeQueue.add(job) : job()));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// POST /portal/admin/sources/cartpe-audit  { apply? }
// Check every cartpe source: existing link loads -> keep; existing dead but the
// other TLD (.in<->.shop) loads -> switch + rewrite products; both dead -> pause
// the source and set all its products out of stock. Without apply it only reports.
// Slow (probes ~80 live sites), so give it room; applying runs in the scrape queue.
router.post("/cartpe-audit", async (req, res) => {
  const apply = !!(req.body && req.body.apply);
  try {
    if (apply && (scrapeState.batchRunning || scrapeQueueDepth() > 0))
      return res.status(409).json({ error: "A scrape is running — try again once it finishes." });
    const job = () => auditCartpeLinks({ apply });
    res.json(await (apply ? scrapeQueue.add(job) : job()));
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// POST /portal/admin/sources/:id/scrape  -> scrape this one source now (on-demand).
// Goes through the shared single-runner queue, so it never collides with the rotator.
// Refused while the /devproductupdates batch is running.
router.post("/:id/scrape", async (req, res) => {
  if (scrapeState.batchRunning)
    return res.status(409).json({ error: "A full product update is running — try again once it finishes." });
  const source = await getSource(req.params.id);
  if (!source) return res.status(404).json({ error: "Source not found" });
  if (source.method === "MANUAL")
    return res.status(400).json({ error: "This source is MANUAL (not auto-scraped)." });
  enqueueScrape(source);   // fire-and-forget; resolves in the background
  res.json({ queued: true, depth: scrapeQueueDepth() });
});

// POST /portal/admin/sources   { id, name, category, method, base_url, search_key }
router.post("/", async (req, res) => {
  const { id, name, category, method, base_url, search_key } = req.body || {};
  if (!id || !category || !method)
    return res.status(400).json({ error: "id, category, method required" });
  try {
    res.json({ source: await upsertSource({ id, name, category, method, base_url, search_key }) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /portal/admin/sources/:id/products  — purge all of this source's scraped
// products from SQLite (live + archive). Leaves the source registry row intact.
router.delete("/:id/products", async (req, res) => {
  try {
    const out = await deleteSourceProducts(req.params.id);
    res.json({ ok: true, ...out });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// PATCH /portal/admin/sources/:id   (edit any field, or { status:'paused'|'active' })
router.patch("/:id", async (req, res) => {
  try {
    const cur = await getSource(req.params.id);
    if (!cur) return res.status(404).json({ error: "Not found" });
    if (req.body.status) await setSourceStatus(req.params.id, req.body.status);
    const merged = { ...cur, ...req.body, id: req.params.id };
    res.json({ source: await upsertSource(merged) });
  } catch (e) {
    // e.g. an invalid method hits the sources_method_check constraint — return a
    // clear error instead of an unhandled rejection that crash-loops the server.
    res.status(400).json({ error: e.message });
  }
});

// DELETE /portal/admin/sources/:id  — remove from the registry (blocked if in use)
router.delete("/:id", async (req, res) => {
  const cur = await getSource(req.params.id);
  if (!cur) return res.status(404).json({ error: "Not found" });
  try {
    await deleteSource(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

export default router;
