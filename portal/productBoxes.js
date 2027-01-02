// Paid box add-on ("Seiko box +₹800"), set per store in site_settings:
//   product_page.boxes = { enabled, heading, items: [{ id, title, price, image, url,
//                          categories: [db], brands: [name], subcats: [name] }] }
// An empty list means "any"; a box shows only where ALL of its filled lists match.
// This is the only place that decides which box a product gets and what it costs:
// the storefront is told what it may offer, and sends back just a box id.
// Self-check: node portal/productBoxes.js
import assert from "assert";
import { pathToFileURL } from "url";

const MAX_BOXES = 30;
const text = (v, max) => String(v ?? "").trim().slice(0, max);
const httpUrl = (v) => { const s = text(v, 1000); return /^https?:\/\//i.test(s) ? s : null; };
const list = (v) => (Array.isArray(v) ? v.map((x) => text(x, 120).toLowerCase()).filter(Boolean) : []);
const allows = (names, value) => !names.length || names.includes(text(value, 120).toLowerCase());

// product = { category: db name, brand: display brand, subcat: the store's mapped sub-category }
function matchingBoxes(productPage, product) {
  const cfg = productPage?.boxes;
  // ponytail: no boxes on wholesale items — a supplier may ship those straight to the
  // buyer and wouldn't have the box. Allow by fulfilment_mode if vendors ask for it.
  if (!cfg?.enabled || !Array.isArray(cfg.items) || product.category === "wholesale") return [];
  return cfg.items.slice(0, MAX_BOXES).map((b) => ({
    id: text(b?.id, 60),
    title: text(b?.title, 80),
    price: b?.price === "" || b?.price == null ? NaN : Math.round(Number(b.price) * 100) / 100,
    image: httpUrl(b?.image),
    url: httpUrl(b?.url),
    categories: list(b?.categories), brands: list(b?.brands), subcats: list(b?.subcats),
  })).filter((b) => b.id && b.title && Number.isFinite(b.price) && b.price >= 0
    && allows(b.categories, product.category) && allows(b.brands, product.brand) && allows(b.subcats, product.subcat));
}

// What a shopper may see. The product URL is the vendor's own buying link: never public.
export function offeredBoxes(productPage, product) {
  const items = matchingBoxes(productPage, product).map(({ id, title, price, image }) => ({ id, title, price, image }));
  return items.length ? { heading: text(productPage.boxes.heading, 60) || "Add a box", items } : null;
}

// The chosen box for an order line, or null when this store doesn't offer it on this product.
export const findBox = (productPage, product, boxId) =>
  matchingBoxes(productPage, product).find((b) => b.id === String(boxId)) || null;

// product_page for the public config, without the box setup (it holds the vendor's links).
export function publicProductPage(productPage) {
  const { boxes, ...rest } = productPage || {};
  return rest;
}

function selfCheck() {
  const pp = { shipping: { enabled: true }, boxes: { enabled: true, items: [
    { id: "a", title: "Any", price: "500", url: "https://supplier.example/a", image: "javascript:alert(1)" },
    { id: "s", title: "Seiko", price: 800, categories: ["watches"], brands: ["Seiko"] },
    { id: "m", title: "Mens", price: 300, categories: ["watches", "shoes"], subcats: ["Men's Watches"] },
    { id: "neg", title: "Negative", price: -900 },
    { id: "blank", title: "No price", price: "" },
    { id: "nan", title: "Bad", price: "x" },
    { id: "free", title: "Free", price: 0, categories: ["shoes"] },
    null,
  ] } };
  const ids = (p) => (offeredBoxes(pp, p)?.items || []).map((b) => b.id).join();
  assert.equal(ids({ category: "watches", brand: "SEIKO", subcat: "Men's Watches" }), "a,s,m");
  assert.equal(ids({ category: "watches", brand: "Casio", subcat: "Ladies" }), "a");
  assert.equal(ids({ category: "shoes", brand: "Seiko", subcat: null }), "a,free"); // right brand, wrong category
  assert.equal(ids({ category: "wholesale", brand: "Seiko" }), "");
  assert.equal(JSON.stringify(offeredBoxes(pp, { category: "watches" })).includes("supplier.example"), false);
  assert.equal(offeredBoxes(pp, { category: "watches" }).items[0].image, null);
  assert.equal(findBox(pp, { category: "watches", brand: "Seiko" }, "s").price, 800);
  assert.equal(findBox(pp, { category: "watches", brand: "Casio" }, "s"), null); // not offered on this product
  assert.equal(findBox(pp, { category: "watches" }, "neg"), null);
  assert.equal(offeredBoxes({ boxes: { ...pp.boxes, enabled: false } }, { category: "watches" }), null);
  assert.equal(offeredBoxes(undefined, { category: "watches" }), null);
  assert.deepEqual(publicProductPage(pp), { shipping: { enabled: true } });
  console.log("productBoxes self-check OK");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) selfCheck();
