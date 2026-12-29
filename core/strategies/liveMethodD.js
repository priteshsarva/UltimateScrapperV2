// METHOD_D live single-product refresh — the JD aggregator, by endpoint.
// No Puppeteer: the product's SKU is in its URL (…/products/<SKU>), so we just
// GET /products/<SKU> for the fresh price/stock/sizes/images and write it back.
import { dbManager } from '../../models/dbManager.js';
import { updateProduct } from './methodA.js';
import { API, getJson, getCatMap, toProduct } from './methodD.js';

let _cat = { at: 0, map: {} };
async function catMap(apiBase) {
  if (Object.keys(_cat.map).length && Date.now() - _cat.at < 10 * 60 * 1000) return _cat.map;
  _cat = { at: Date.now(), map: await getCatMap(apiBase) };
  return _cat.map;
}

// productUrl looks like https://<sub>.jdwebconnect.com/products/<slug-or-SKU>.
// The detail API accepts BOTH the slug and the SKU, so either handle resolves it.
export async function scrapeSingleProductMethodD(productUrl, dbName) {
  const m = String(productUrl || '').match(/\/products\/([^/?#]+)/);
  if (!m) return null;
  const handle = m[1];
  const sub = String(productUrl).replace(/\/products\/[^/?#]+.*$/, ''); // keep the wholesaler subdomain

  const d = await getJson(`${API}/products/${encodeURIComponent(handle)}`);
  if (!d || !d.id) return null;

  // synthesize the "list item" half from the detail + the URL we already hold
  const li = {
    id: d.id, subdomain_v2: sub, name: d.name,
    final_price: d.final_price, price: d.price,
    in_stock: d.in_stock === 1, cover_image: d.cover_image,
  };
  const prod = toProduct(li, d, await catMap(API));
  // Title AND price are mandatory: if the API gave neither a name nor a positive
  // price, treat the product as out of stock rather than live.
  if (!prod.productName || !(Number(prod.productOriginalPrice) > 0)) prod.availability = false;

  const DB = await dbManager.getDb(dbName);
  await updateProduct(prod, DB);
  prod.dbName = dbName;
  return prod;
}
