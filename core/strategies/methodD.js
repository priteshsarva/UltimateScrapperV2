// METHOD_D — JD Web & Ship aggregator (jdsearch.jdwebshop.com).
//
// PURE JSON API. No Puppeteer, no Chrome.
//
//   API base : https://productsearchapi.jdwebnship.in/api
//   list     : GET /products/search?[wholesaler_id=wid_..&]sortBy=recently_added&page=N  (12/page)
//   detail   : GET /products/:id       (category id, ALL images, sizes, description)
//   cats     : GET /products/categories  (sub_category_id -> name)
//   images   : https://assets.jdwebshop.com/<path>
//   prod url : <subdomain_v2>/products/<id>   (the "Visit on store" link)
//
// PER-WHOLESALER vs ALL:
//   The source's base_url may carry a wholesaler filter, e.g.
//     https://productsearchapi.jdwebnship.in/api?wholesaler_id=wid_abc123
//   With wholesaler_id present we crawl ONLY that wholesaler (search_key = its
//   subdomain, so sync-feed serves just that store). Without it we crawl the
//   whole network. One wholesaler's products all share one subdomain, so there is
//   never cross-wholesaler duplication, and updateProduct() (keyed on productUrl)
//   dedupes re-crawls of the same product.
//
// Gotchas: the list endpoint CLAMPS an out-of-range page to the last page, so we
// stop when a page adds no new ids. `old_price` is a fake inflated MRP (dropped).
// `name` is real; `alternate_name` is a leetspeak decoy (ignored).
import { updateProduct } from './methodA.js';
import { updateProductCategory } from '../../services/updateProductCategoryAndBrand.js';
import "dotenv/config";

export const API = 'https://productsearchapi.jdwebnship.in/api';
const ASSETS = 'https://assets.jdwebshop.com/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const img = (p) => (p ? ASSETS + String(p).replace(/^\/+/, '') : null);

// GET JSON with small retry/backoff; unwraps the { success, data } envelope.
export async function getJson(url, tries = 3) {
  let last;
  for (let i = 1; i <= tries; i++) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': UA } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      return j && Object.prototype.hasOwnProperty.call(j, 'data') ? j.data : j;
    } catch (e) { last = e; await delay(500 * i); }
  }
  throw last;
}

// sub_category_id -> name
export async function getCatMap(apiBase) {
  const m = {};
  try {
    const c = await getJson(`${apiBase}/products/categories`);
    for (const s of (c && c.sub_categories) || []) m[s.sub_category_id] = s.sub_category_name;
  } catch (e) { console.error('[methodD] categories:', e.message); }
  return m;
}

// Split a source base_url into { apiBase, wholesalerId }.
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

// Merge a list item (subdomain_v2 + store_name) with its detail (category + all
// images + sizes + description) into the SPP product row shape.
export function toProduct(li, d, catMap) {
  li = li || {}; d = d || {};
  const sub = String(li.subdomain_v2 || '').replace(/\/+$/, '');
  const url = sub ? `${sub}/products/${li.id}` : `https://jdsearch.jdwebshop.com/products/${li.id}`;
  const imgs = Array.isArray(d.images) && d.images.length
    ? d.images.map((x) => img(x.image)).filter(Boolean)
    : [img(li.cover_image)].filter(Boolean);
  const sizes = Array.isArray(d.variations) ? d.variations.map((v) => String(v.variation)).filter(Boolean) : [];
  const inStock = li.in_stock === true || d.in_stock === 1 || (Array.isArray(d.variations) && d.variations.some((v) => v.stock));
  const brand = (li.name || d.name || '').trim().split(/\s+/).slice(0, 2).join(' ');
  return {
    productName: li.name || d.name,
    productOriginalPrice: li.final_price ?? d.final_price ?? li.price ?? d.price ?? null, // supplier cost
    productPriceWithoutDiscount: null,                 // JD old_price is a fake MRP — dropped
    productBrand: d.brand_name || brand,
    featuredimg: img(li.cover_image || d.cover_image) || imgs[0] || null,
    sizeName: sizes,
    productUrl: url,
    imageUrl: imgs,
    videoUrl: d.video || null,
    productShortDescription: d.description || '',
    catName: catMap[d.sub_category_id] || 'Uncategorized',
    productFetchedFrom: url,                            // contains the wholesaler subdomain -> source search_key matches
    availability: !!inStock,
  };
}

export async function fetchDataD(baseUrl, DB) {
  const { apiBase, wholesalerId } = parseBase(baseUrl);
  const widQS = wholesalerId ? `wholesaler_id=${encodeURIComponent(wholesalerId)}&` : '';
  console.log(`🚀 [methodD] crawl ${apiBase} ${wholesalerId ? `(wholesaler ${wholesalerId})` : '(ALL wholesalers)'}`);

  const catMap = await getCatMap(apiBase);
  console.log(`[methodD] ${Object.keys(catMap).length} categories`);

  // list crawl — stop when a page adds no new ids (API clamps out-of-range pages)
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
    await delay(120);
  }
  console.log(`[methodD] ${items.size} products listed; hydrating detail…`);

  // detail-hydrate + write, small concurrency
  const ids = [...items.keys()];
  const POOL = Math.max(1, parseInt(process.env.METHOD_D_CONCURRENCY, 10) || 5);
  let done = 0, ok = 0;
  async function worker() {
    while (ids.length) {
      const id = ids.shift();
      const li = items.get(id);
      try {
        const d = await getJson(`${apiBase}/products/${id}`);
        const prod = toProduct(li, d, catMap);
        if (prod.productName) {
          try { updateProductCategory(prod); } catch (e) { /* best effort */ }
          await updateProduct(prod, DB);
          ok++;
        }
      } catch (e) { console.error(`[methodD] ${id}:`, e.message); }
      if (++done % 200 === 0) console.log(`[methodD] ${done}/${items.size} (${ok} written)`);
      await delay(60);
    }
  }
  await Promise.all(Array.from({ length: POOL }, worker));

  console.log(`🏁 [methodD] done — ${ok}/${items.size} products written`);
}
