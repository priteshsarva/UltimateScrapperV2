// Shared catalogue search over the raw scraped SQLite category files.
// Used by the authed vendor tool (/portal/catalogue) AND the public search
// landing (/search/catalogue) — one query path, two front doors.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";
import { query } from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FOLDER = path.resolve(__dirname, "../databases");
export const CATEGORIES = ["watches", "shoes"];

// Every category .db sitting in the folder (strips .db; -wal/-shm don't end in .db).
const dbCategories = () => {
  try { return fs.readdirSync(DB_FOLDER).filter((f) => f.endsWith(".db") && !f.endsWith("_archive.db")).map((f) => f.slice(0, -3)); }
  catch { return []; }
};

function runReadonly(dbName, sql, params) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(path.join(DB_FOLDER, `${dbName}.db`), sqlite3.OPEN_READONLY, (e) => {
      if (e) return reject(e);
      db.all(sql, params, (err, rows) => { db.close(); if (err) reject(err); else resolve(rows || []); });
    });
  });
}
const parseImages = (row) => { try { const a = JSON.parse(row.imageUrl); return Array.isArray(a) ? a.filter(Boolean) : []; } catch { return row.imageUrl ? [row.imageUrl] : []; } };
const parseSizes = (row) => { try { const a = JSON.parse(row.sizeName); return Array.isArray(a) ? a.filter(Boolean) : []; } catch { return []; } };

// qs: { q, category, stock, size, brand, source, sort, price_min, price_max, page, limit }
export async function searchCatalogue(qs = {}) {
  const q = (qs.q || "").toString().trim().toLowerCase();
  const cat = (qs.category || "").toString();
  const stock = (qs.stock || "").toString();
  const size = (qs.size || "").toString().trim();
  const brand = (qs.brand || "").toString().trim().toLowerCase();
  const source = (qs.source || "").toString();
  const sort = (qs.sort || "").toString();
  const priceMin = parseFloat(qs.price_min);
  const priceMax = parseFloat(qs.price_max);
  const limit = Math.min(parseInt(qs.limit, 10) || 24, 60);
  const page = Math.max(1, parseInt(qs.page, 10) || 1);
  const offset = (page - 1) * limit;

  const sources = (await query(`select id, name, search_key, category, status from sources`)).rows;
  // Match the MOST SPECIFIC source (longest search_key) so a per-wholesaler source
  // (e.g. badshahwatches.jdwebconnect.com) wins over a broad one and the card shows
  // the real store name, not an aggregate.
  const sourceFor = (fetchedFrom, category) => {
    const ff = String(fetchedFrom || "");
    let best = null;
    for (const s of sources) {
      if (s.category === category && s.search_key && ff.includes(s.search_key)) {
        if (!best || String(s.search_key).length > String(best.search_key).length) best = s;
      }
    }
    return best;
  };

  const srcRow = source ? sources.find((s) => s.id === source) : null;
  // Search EVERY category .db in the folder, plus any source category (covers a
  // source whose db hasn't been created yet). So all scraped catalogues show up,
  // not just the original watches/shoes pair.
  const allCats = [...new Set([...dbCategories(), ...sources.map((s) => s.category).filter(Boolean)])];
  const avail = allCats.length ? allCats : CATEGORIES;
  let cats = (cat && avail.includes(cat)) ? [cat] : avail;
  if (srcRow) cats = [srcRow.category];

  // When out-of-stock products are being shown (stock = "out" or "" = all), also
  // read each category's archive db (<cat>_archive.db) — archived products are all
  // out of stock. Skipped for the default in-stock view so it stays fast and never
  // touches the archive. Results are tagged with the LOGICAL category so /p links
  // (/p/<cat>-<id>) resolve via the page's live→archive fallback.
  const includeArchive = stock !== "in";
  const targets = [];
  for (const c of cats) {
    targets.push({ db: c, cat: c });
    if (includeArchive) targets.push({ db: `${c}_archive`, cat: c });
  }

  const AV = `LOWER(CAST(COALESCE(availability,'0') AS TEXT))`;
  const SORTS = {
    newest: "productLastUpdated DESC",
    price_asc: "CAST(productOriginalPrice AS REAL) ASC",
    price_desc: "CAST(productOriginalPrice AS REAL) DESC",
    name: "productName COLLATE NOCASE ASC",
  };
  const orderBy = SORTS[sort] || SORTS.newest;

  const buildWhere = () => {
    const where = [`CAST(productOriginalPrice AS REAL) > 0`];
    const params = [];
    if (q) { where.push(`(LOWER(productName) LIKE ? OR LOWER(productBrand) LIKE ?)`); params.push(`%${q}%`, `%${q}%`); }
    if (stock === "in") where.push(`${AV} IN ('1','true')`);
    else if (stock === "out") where.push(`${AV} NOT IN ('1','true')`);
    if (size) { where.push(`sizeName LIKE ?`); params.push(`%"${size}"%`); }
    if (brand) { where.push(`LOWER(productBrand) LIKE ?`); params.push(`%${brand}%`); }
    if (isFinite(priceMin)) { where.push(`CAST(productOriginalPrice AS REAL) >= ?`); params.push(priceMin); }
    if (isFinite(priceMax)) { where.push(`CAST(productOriginalPrice AS REAL) <= ?`); params.push(priceMax); }
    if (srcRow) { where.push(`productFetchedFrom LIKE ?`); params.push(`%${srcRow.search_key}%`); }
    return { clause: where.join(" AND "), params };
  };
  const need = offset + limit + 1;

  const lists = await Promise.all(targets.map(async ({ db, cat: c }) => {
    const { clause, params } = buildWhere();
    const rows = await runReadonly(
      db,
      `SELECT productId, productName, productBrand, productOriginalPrice, productUrl, productFetchedFrom,
              featuredimg, imageUrl, sizeName, catName, availability
         FROM PRODUCTS WHERE ${clause} ORDER BY ${orderBy} LIMIT ?`,
      [...params, need]
    ).catch(() => []);
    return rows.map((r) => {
      const src = sourceFor(r.productFetchedFrom, c);
      // paused source → hide its products from the catalogue (most-specific match wins)
      if (src && src.status && src.status !== "active") return null;
      const imgs = parseImages(r);
      return {
        category: c,
        productId: r.productId,
        name: r.productName,
        brand: r.productBrand,
        original_price: Math.round(Number(r.productOriginalPrice) || 0),
        image: r.featuredimg || imgs[0] || null,
        sizes: parseSizes(r),
        catName: r.catName,
        in_stock: ["1", "true"].includes(String(r.availability ?? "0").toLowerCase()),
        product_url: r.productUrl,
        source_name: src ? src.name : (String(r.productFetchedFrom || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "") || "—"),
      };
    }).filter(Boolean);
  }));

  let merged;
  if (sort === "price_asc") merged = [].concat(...lists).sort((a, b) => a.original_price - b.original_price);
  else if (sort === "price_desc") merged = [].concat(...lists).sort((a, b) => b.original_price - a.original_price);
  else if (sort === "name") merged = [].concat(...lists).sort((a, b) => String(a.name).localeCompare(String(b.name)));
  else {
    merged = [];
    const total = lists.reduce((n, l) => n + l.length, 0);
    for (let i = 0; merged.length < total; i++) for (const l of lists) if (l[i]) merged.push(l[i]);
  }
  const pageRows = merged.slice(offset, offset + limit);
  // Fallback: nothing in our DBs for this query -> ask JD's live API so a shopper
  // still sees options (discovery funnel). Only for a real query, first page.
  if (q && merged.length === 0 && page === 1) {
    const live = await jdLiveSearch(q, limit);
    if (live.length) return { page, count: live.length, hasMore: false, live: true, results: live };
  }
  return { page, count: pageRows.length, hasMore: merged.length > offset + limit, results: pageRows };
}

// Live JD Web & Ship search — used only when our own catalogue has no match. One
// cheap list call (no detail hydration), mapped to the same card shape. Resilient:
// any failure returns [] so search still responds.
const JD_API = "https://productsearchapi.jdwebnship.in/api";
const JD_ASSETS = "https://assets.jdwebshop.com/";
async function jdLiveSearch(q, limit) {
  try {
    const r = await fetch(`${JD_API}/products/search?search=${encodeURIComponent(q)}&sortBy=recently_added&page=1`,
      { headers: { accept: "application/json" } });
    if (!r.ok) return [];
    const j = await r.json();
    const list = (j && j.data) || j || [];
    return (Array.isArray(list) ? list : []).slice(0, limit).map((li) => {
      const sub = String(li.subdomain_v2 || "").replace(/\/+$/, "");
      const cover = li.cover_image ? JD_ASSETS + String(li.cover_image).replace(/^\/+/, "") : null;
      return {
        category: "jd",
        productId: li.id,
        name: li.name,
        brand: String(li.name || "").trim().split(/\s+/).slice(0, 2).join(" "),
        original_price: Math.round(Number(li.final_price ?? li.price) || 0),
        image: cover,
        sizes: Array.isArray(li.variations) ? li.variations.map((v) => String(v.variation)).filter(Boolean) : [],
        catName: null,
        in_stock: li.in_stock === true,
        product_url: sub ? `${sub}/products/${li.id}` : null,
        source_name: li.store_name || "JD",
        live: true,
      };
    });
  } catch { return []; }
}
