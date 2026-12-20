// Public, login-free single-product page for the catalogue.
//   GET /p/:cat/:id   -> server-rendered HTML with Open Graph tags
// Server-rendered on purpose: WhatsApp/Facebook crawlers DON'T run JS, so the
// image preview only works if og:image is in the initial HTML. This is the
// shareable link the catalogue's "Share on WhatsApp" builds (like JD's URL).
import { Router } from "express";
import path from "path";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FOLDER = path.resolve(__dirname, "../databases");
const router = Router();

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const inr = (n) => "₹" + Number(n || 0).toLocaleString("en-IN");
const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a.filter(Boolean) : (v ? [v] : []); } catch { return v ? [v] : []; } };

function getRow(dbName, id) {
  return new Promise((resolve) => {
    const db = new sqlite3.Database(path.join(DB_FOLDER, `${dbName}.db`), sqlite3.OPEN_READONLY, (e) => {
      if (e) return resolve(null);
      db.get(`SELECT * FROM PRODUCTS WHERE productId = ?`, [id], (err, row) => { db.close(); resolve(err ? null : row || null); });
    });
  });
}

router.get("/:cat/:id", async (req, res) => {
  const cat = String(req.params.cat || "").replace(/[^a-z0-9_-]/gi, "");
  const id = parseInt(req.params.id, 10);
  const row = (cat && id) ? await getRow(cat, id) : null;
  if (!row) return res.status(404).set("content-type", "text/html; charset=utf-8").send(page404());

  const imgs = (() => { const a = parseArr(row.imageUrl); const c = row.featuredimg; return c && !a.includes(c) ? [c, ...a] : (a.length ? a : (c ? [c] : [])); })();
  const sizes = parseArr(row.sizeName);
  const inStock = ["1", "true"].includes(String(row.availability ?? "0").toLowerCase());
  const title = row.productName || "Product";
  const price = inr(row.productOriginalPrice);
  const desc = String(row.productShortDescription || row.productDescription || `${title} — ${price}`).replace(/\s+/g, " ").trim().slice(0, 200);
  const url = `${req.protocol}://${req.get("host")}/p/${cat}/${id}`;

  res.set("content-type", "text/html; charset=utf-8").send(renderPage({
    title, price, desc, cover: imgs[0] || "", imgs, sizes, url,
    brand: row.productBrand || "", inStock, catName: row.catName || "",
    buyUrl: row.productUrl || "",
  }));
});

function renderPage(p) {
  const gallery = p.imgs.map((u, i) =>
    `<img src="${esc(u)}" alt="${esc(p.title)} ${i + 1}" loading="${i ? "lazy" : "eager"}" class="g"/>`).join("");
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${esc(p.title)} — ${esc(p.price)}</title>
<meta name="description" content="${esc(p.desc)}"/>
<meta property="og:type" content="product"/>
<meta property="og:title" content="${esc(p.title)} — ${esc(p.price)}"/>
<meta property="og:description" content="${esc(p.desc)}"/>
<meta property="og:image" content="${esc(p.cover)}"/>
<meta property="og:url" content="${esc(p.url)}"/>
<meta name="twitter:card" content="summary_large_image"/>
<meta name="twitter:title" content="${esc(p.title)} — ${esc(p.price)}"/>
<meta name="twitter:image" content="${esc(p.cover)}"/>
<meta property="product:price:amount" content="${esc(String(p.price).replace(/[^0-9.]/g, ""))}"/>
<meta property="product:price:currency" content="INR"/>
<style>
*{box-sizing:border-box}body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f5f1;color:#1b2230}
.top{background:#17160F;color:#fff;padding:12px 18px;font-weight:800;font-size:16px}
.wrap{max-width:760px;margin:0 auto;padding:18px}
.card{background:#fff;border:1px solid #e6e9f0;border-radius:16px;overflow:hidden}
.imgs{display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x mandatory;background:#f4f5f8}
.g{width:100%;max-width:100%;flex:0 0 100%;aspect-ratio:1/1;object-fit:contain;scroll-snap-align:center;background:#fff}
.body{padding:18px}
.brand{font-size:11px;text-transform:uppercase;letter-spacing:.5px;color:#9aa3b2}
h1{font-size:19px;line-height:1.3;margin:4px 0 10px}
.price{font-size:24px;font-weight:800}
.row{margin-top:10px;font-size:13.5px;color:#42505f}
.badge{display:inline-block;font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;margin-top:8px}
.in{background:#e7f6ec;color:#14663a}.out{background:#fdecec;color:#b23a48}
.chips span{display:inline-block;background:#f0f2f6;border:1px solid #e6e9f0;border-radius:8px;padding:3px 9px;margin:3px 3px 0 0;font-size:12px}
.cta{display:block;text-align:center;margin-top:16px;background:#34C08A;color:#17160F;text-decoration:none;font-weight:800;padding:13px;border-radius:12px}
.muted{color:#9aa3b2;font-size:12px;margin-top:14px;text-align:center}
</style></head><body>
<div class="top">Kartify</div>
<div class="wrap"><div class="card">
<div class="imgs">${gallery || '<div class="g" style="display:grid;place-items:center;color:#c4ccd8">No image</div>'}</div>
<div class="body">
${p.brand ? `<div class="brand">${esc(p.brand)}</div>` : ""}
<h1>${esc(p.title)}</h1>
<div class="price">${esc(p.price)}</div>
<div class="badge ${p.inStock ? "in" : "out"}">${p.inStock ? "In stock" : "Out of stock"}</div>
${p.catName ? `<div class="row">${esc(p.catName)}</div>` : ""}
${p.sizes.length ? `<div class="row chips">Sizes: ${p.sizes.slice(0, 24).map((s) => `<span>${esc(s)}</span>`).join("")}</div>` : ""}
${p.desc ? `<div class="row">${esc(p.desc)}</div>` : ""}
${p.buyUrl ? `<a class="cta" href="${esc(p.buyUrl)}" target="_blank" rel="noopener">View / Order →</a>` : ""}
<div class="muted">Shared via Kartify catalogue</div>
</div></div></div></body></html>`;
}

function page404() {
  return `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>Not found</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f6f5f1;color:#1b2230;display:grid;place-items:center;height:100vh;text-align:center}</style></head>
<body><div><h1 style="font-size:20px">Product not found</h1><p style="color:#6b7688">This product may have been removed.</p></div></body></html>`;
}

export default router;
