// METHOD_D — JD Web & Ship aggregator (jdsearch.jdwebshop.com).
//
// PURE JSON API. No Puppeteer, no Chrome.
//
//   API base : https://productsearchapi.jdwebnship.in/api
//   list     : GET /products/search?[wholesaler_id=wid_..&]sortBy=recently_added&page=N  (12/page)
//   detail   : GET /products/:id       (category id, ALL images, sizes, description)
//   cats     : GET /products/categories  (sub_category_id -> name)
//   images   : https://assets.jdwebshop.com/<path>
//   prod url : <subdomain_v2>/products/<id>
//
// PER-WHOLESALER vs ALL: source base_url may carry ?wholesaler_id=wid_.. — then we
// crawl only that wholesaler (search_key = its subdomain). No wid = whole network.
//
// RATE LIMITS: the API 429s under load, so the detail crawl is deliberately gentle
// (low concurrency + spacing + 429 backoff that honours Retry-After). It is also
// INCREMENTAL: on a re-crawl, a product whose list price is unchanged is NOT
// re-hydrated — we just bump its timestamp/stock — so steady-state crawls make a
// handful of detail calls instead of thousands, which is what was causing the 429s.
//
// Gotchas: the list endpoint CLAMPS out-of-range pages (stop on no-new-ids).
// `old_price` is a fake inflated MRP (dropped). `name` is real; `alternate_name`
// is a leetspeak decoy (ignored).
import { updateProduct } from './methodA.js';
import { updateProductCategory } from '../../services/updateProductCategoryAndBrand.js';
import "dotenv/config";

export const API = 'https://productsearchapi.jdwebnship.in/api';
const ASSETS = 'https://assets.jdwebshop.com/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const img = (p) => (p ? ASSETS + String(p).replace(/^\/+/, '') : null);

const CONCURRENCY = Math.max(1, parseInt(process.env.METHOD_D_CONCURRENCY, 10) || 1);
const REQ_DELAY = Math.max(0, parseInt(process.env.METHOD_D_DELAY_MS, 10) || 500);

// GET JSON. Honours 429 (Retry-After, else exponential), retries transient errors,
// unwraps the { success, data } envelope.
export async function getJson(url, tries = 8) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': UA } });
      if (r.status === 429) {
        const ra = parseInt(r.headers.get('retry-after'), 10);
        // honour Retry-After; otherwise exponential with a 2s floor, capped at 60s
        await delay(Number.isFinite(ra) ? ra * 1000 : Math.min(60000, Math.max(2000, 1000 * 2 ** i)));
        last = new Error('HTTP 429');
        continue;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      return j && Object.prototype.hasOwnProperty.call(j, 'data') ? j.data : j;
    } catch (e) { last = e; await delay(Math.min(8000, 500 * 2 ** i)); }
  }
  throw last;
}

export async function getCatMap(apiBase) {
  const m = {};
  try {
    const c = await getJson(`${apiBase}/products/categories`);
    for (const s of (c && c.sub_categories) || []) m[s.sub_category_id] = s.sub_category_name;
  } catch (e) { console.error('[methodD] categories:', e.message); }
  return m;
}

export function parseBase(baseUrl) {
  try {
    const u = new URL(String(baseUrl || API));
    const wid = u.searchParams.get('wholesaler_id') || '';
    u.search = '';
    return { apiBase: u.toString().replace(/\/+$/, ''), wholesalerId: wid };
  } catch {
    return { apiBase: String(baseUrl || API).replace(/\/+$/, ''), wholesalerId: '' };
  }
}

const subOf = (li) => String((li && li.subdomain_v2) || '').replace(/\/+$/, '');

// STABLE id-url: <sub>/products/<SKU>. Derivable from a LIST item alone (no detail
// call), so it's the dedup + incremental key AND the sync-feed match target
// (contains the subdomain = the source's search_key). Never changes for a product.
export function fetchedFromOf(li) {
  const sub = subOf(li);
  return sub ? `${sub}/products/${li.id}` : `https://jdsearch.jdwebshop.com/products/${li.id}`;
}
// REAL storefront link the shopper lands on: <sub>/products/<slug>. The slug only
// exists on the DETAIL record, so pass `d`; falls back to the SKU when absent.
export function productUrlOf(li, d) {
  const sub = subOf(li);
  const handle = (d && d.slug) || (li && li.id);
  return sub ? `${sub}/products/${handle}` : `https://jdsearch.jdwebshop.com/products/${handle}`;
}

export function toProduct(li, d, catMap) {
  li = li || {}; d = d || {};
  const cover = img(li.cover_image || d.cover_image);          // THE cover image
  let imgs = Array.isArray(d.images) && d.images.length
    ? d.images.map((x) => img(x.image)).filter(Boolean)
    : (cover ? [cover] : []);
  if (cover && imgs[0] !== cover) imgs = [cover, ...imgs.filter((u) => u !== cover)]; // cover first
  const sizes = Array.isArray(d.variations) ? d.variations.map((v) => String(v.variation)).filter(Boolean) : [];
  const inStock = li.in_stock === true || d.in_stock === 1 || (Array.isArray(d.variations) && d.variations.some((v) => v.stock));
  const brand = (li.name || d.name || '').trim().split(/\s+/).slice(0, 2).join(' ');
  return {
    productName: li.name || d.name,
    productOriginalPrice: li.final_price ?? d.final_price ?? li.price ?? d.price ?? null,
    productPriceWithoutDiscount: null,                 // JD old_price is a fake MRP — dropped
    productBrand: d.brand_name || brand,
    featuredimg: cover || imgs[0] || null,
    sizeName: sizes,
    productUrl: productUrlOf(li, d),                   // slug link (real storefront URL)
    imageUrl: imgs,
    videoUrl: d.video || null,
    productShortDescription: d.description || '',
    catName: (catMap && catMap[d.sub_category_id]) || 'Uncategorized',
    productFetchedFrom: fetchedFromOf(li),             // stable SKU-url (match key)
    availability: !!inStock,
  };
}

// read existing {fetchedFrom(SKU-url) -> {url, price}} so we can skip unchanged items.
// Keyed on the stable SKU-url (list-derivable) — the slug link isn't, so we can't key on it.
function existingByFetchedFrom(DB) {
  return new Promise((resolve) => {
    DB.all(`SELECT productUrl, productFetchedFrom, productOriginalPrice FROM PRODUCTS`, (err, rows) => {
      const m = new Map();
      if (!err && rows) for (const r of rows) m.set(r.productFetchedFrom, { url: r.productUrl, price: r.productOriginalPrice });
      resolve(m);
    });
  });
}
// cheap "still here" touch for an unchanged product — no detail call
function touch(DB, url, inStock) {
  return new Promise((resolve) => {
    DB.run(`UPDATE PRODUCTS SET productLastUpdated=?, availability=? WHERE productUrl=?`,
      [Date.now(), inStock ? 1 : 0, url], () => resolve());
  });
}

export async function fetchDataD(baseUrl, DB) {
  const { apiBase, wholesalerId } = parseBase(baseUrl);
  const widQS = wholesalerId ? `wholesaler_id=${encodeURIComponent(wholesalerId)}&` : '';
  console.log(`🚀 [methodD] crawl ${apiBase} ${wholesalerId ? `(wholesaler ${wholesalerId})` : '(ALL wholesalers)'} conc=${CONCURRENCY} delay=${REQ_DELAY}ms`);

  const catMap = await getCatMap(apiBase);
  console.log(`[methodD] ${Object.keys(catMap).length} categories`);

  // 1) list crawl — stop when a page adds no new ids (API clamps out-of-range pages)
  const items = new Map();
  for (let page = 1; page <= 3000; page++) {
    let list;
    try { list = await getJson(`${apiBase}/products/search?${widQS}sortBy=recently_added&page=${page}`); }
    catch (e) { console.error(`[methodD] list page ${page}:`, e.message); break; }
    if (!Array.isArray(list) || !list.length) break;
    let added = 0;
    for (const it of list) if (it && it.id && !items.has(it.id)) { items.set(it.id, it); added++; }
    if (page % 25 === 0 || added === 0) console.log(`[methodD] page ${page}: +${added} (total ${items.size})`);
    if (added === 0) break;
    await delay(150);
  }
  console.log(`[methodD] ${items.size} products listed; hydrating (incremental)…`);

  // 2) hydrate NEW/CHANGED only; touch the rest. Gentle, 429-aware.
  const prev = await existingByFetchedFrom(DB);
  const ids = [...items.keys()];
  let done = 0, written = 0, skipped = 0;
  async function worker() {
    while (ids.length) {
      const li = items.get(ids.shift());
      const ff = fetchedFromOf(li);                     // stable key, no detail call needed
      const newPrice = li.final_price ?? li.price ?? null;
      const old = prev.get(ff);
      try {
        if (old && newPrice != null && Number(old.price) === Number(newPrice)) {
          await touch(DB, old.url, li.in_stock === true); // unchanged -> touch by stored link
          skipped++;
        } else {
          const d = await getJson(`${apiBase}/products/${li.id}`);
          const prod = toProduct(li, d, catMap);
          if (prod.productName) {
            try { updateProductCategory(prod); } catch (e) { /* best effort */ }
            await updateProduct(prod, DB);
            written++;
          }
          await delay(REQ_DELAY);                        // only space out real API calls
        }
      } catch (e) { console.error(`[methodD] ${li.id}:`, e.message); }
      if (++done % 200 === 0) console.log(`[methodD] ${done}/${items.size} (new/changed ${written}, unchanged ${skipped})`);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  console.log(`🏁 [methodD] done — ${written} hydrated, ${skipped} unchanged, of ${items.size}`);
}
