// Catalogue scan: keep the platform's view of what's in the product DBs current.
//   - categories: refresh per-source counts + auto enable/disable (categories.js)
//   - brands: extract every distinct scraped brand; when a genuinely NEW brand
//     appears that isn't in the global brand map yet, record it and notify the
//     super-admin so they can map it.
// Runs on server start and on a daily schedule.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";
import { query } from "./db.js";
import { notify } from "./notifications.js";
import { refreshAllSourceCategoriesFromDB } from "./categories.js";
import { autoMapBrands } from "./brandAutoMap.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FOLDER = path.resolve(__dirname, "../databases");
const CATEGORIES = ["watches", "shoes"];

const readAll = (dbName, sql) => new Promise((resolve) => {
  const db = new sqlite3.Database(path.join(DB_FOLDER, `${dbName}.db`), sqlite3.OPEN_READONLY, (e) => {
    if (e) return resolve([]);
    db.all(sql, [], (err, rows) => { db.close(); resolve(err ? [] : rows || []); });
  });
});

// Extract distinct brands across the product DBs; add newly-seen ones to
// known_brands; notify the admin about new brands that still need a mapping.
export async function refreshKnownBrands() {
  // scan every category .db in the folder plus any source category — so every
  // scraped catalogue's brands reach the brand map + filters, not just watches/shoes.
  const dbCats = (() => { try { return fs.readdirSync(DB_FOLDER).filter((f) => f.endsWith(".db") && !f.endsWith("_archive.db")).map((f) => f.slice(0, -3)); } catch { return []; } })();
  const srcCats = (await query(`select distinct category from sources`)).rows.map((r) => r.category).filter(Boolean);
  const scanList = [...new Set([...dbCats, ...srcCats])];
  if (!scanList.length) scanList.push(...CATEGORIES);
  const scanned = new Map(); // lower -> original spelling
  for (const cat of scanList) {
    // same sanity filter the mapping UI uses: real brands appear on ≥2 products
    // and are short — this excludes SKU-junk that pollutes the productBrand field.
    const rows = await readAll(cat, `SELECT productBrand AS b, COUNT(*) n FROM PRODUCTS
      WHERE productBrand IS NOT NULL AND TRIM(productBrand) != ''
      GROUP BY LOWER(productBrand) HAVING n >= 2 AND LENGTH(productBrand) <= 40`);
    for (const r of rows) {
      const orig = String(r.b).trim();
      if (orig) scanned.set(orig.toLowerCase(), orig);
    }
  }

  const known = new Set((await query(`select raw_lower from known_brands`)).rows.map((r) => r.raw_lower));
  const mapped = new Set((await query(`select raw from brand_map`)).rows.map((r) => String(r.raw).toLowerCase()));

  const fresh = [...scanned].filter(([lw]) => !known.has(lw));
  if (fresh.length) {
    // bulk insert the newly-seen brands
    const vals = fresh.map((_, i) => `($${i * 2 + 1},$${i * 2 + 2})`).join(",");
    const params = fresh.flatMap(([lw, orig]) => [lw, orig]);
    await query(`insert into known_brands (raw_lower, raw) values ${vals} on conflict (raw_lower) do nothing`, params);
  }

  // First-ever run seeds the table silently (everything is "new") — don't dump a
  // notification listing hundreds of brands. Only notify on later runs.
  const firstRun = known.size === 0;
  let newUnmapped = fresh.filter(([lw]) => !mapped.has(lw)).map(([, orig]) => orig);

  // Auto-map the new brands that are ≥90% similar to an already-mapped brand, so
  // the admin only has to deal with genuinely-new ones. Skipped on the first run
  // (no mappings exist yet to match against).
  let autoMapped = [];
  if (!firstRun && newUnmapped.length) {
    try {
      const r = await autoMapBrands({ candidates: newUnmapped });
      autoMapped = r.mapped || [];
      if (autoMapped.length) {
        const done = new Set(autoMapped.map((m) => m.raw));
        newUnmapped = newUnmapped.filter((orig) => !done.has(String(orig).toLowerCase()));
        const shownA = autoMapped.slice(0, 40).map((m) => `${m.raw} → ${m.canonical}${m.secondary ? " · " + m.secondary : ""}`);
        await notify({
          audience: "admin",
          type: "brands_automapped",
          title: `${autoMapped.length} new brand${autoMapped.length === 1 ? "" : "s"} auto-mapped (≥90% match)`,
          body: `Auto-mapped to existing brands: ${shownA.join(", ")}${autoMapped.length > shownA.length ? "…" : ""}. Review or undo any in Brand mapping.`,
          meta: { automapped: autoMapped.slice(0, 200) },
        }).catch(() => {});
      }
    } catch (e) { console.error("[scan] auto-map brands:", e.message); }
  }

  if (!firstRun && newUnmapped.length) {
    const shown = newUnmapped.slice(0, 40);
    await notify({
      audience: "admin",
      type: "new_brands",
      title: `${newUnmapped.length} new brand${newUnmapped.length === 1 ? "" : "s"} need mapping`,
      body: `New scraped brand${newUnmapped.length === 1 ? "" : "s"} with no global mapping yet: ${shown.join(", ")}${newUnmapped.length > shown.length ? "…" : ""}. Map them in Brand mapping.`,
      meta: { brands: newUnmapped.slice(0, 200) },
    }).catch(() => {});
  }

  return { scanned: scanned.size, new: fresh.length, autoMapped: autoMapped.length, unmapped: newUnmapped.length, firstRun };
}

// Both scans together: categories + brands from the product DBs.
export async function runCatalogueScan() {
  const out = {};
  try { out.categories = await refreshAllSourceCategoriesFromDB(); }
  catch (e) { console.error("[scan] categories:", e.message); out.categories = null; }
  try { out.brands = await refreshKnownBrands(); }
  catch (e) { console.error("[scan] brands:", e.message); out.brands = null; }
  return out;
}
