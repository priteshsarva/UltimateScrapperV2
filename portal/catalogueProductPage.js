// Public, login-free single-product page for the catalogue.
//   GET /p/:cat/:id   -> server-rendered HTML with Open Graph tags
// Server-rendered on purpose: WhatsApp/Facebook crawlers DON'T run JS, so the
// image preview only works if og:image is in the initial HTML. This is the
// shareable link the catalogue's "Share on WhatsApp" builds (like JD's URL).
import { Router } from "express";
import path from "path";
import { fileURLToPath } from "url";
import sqlite3 from "sqlite3";
import { kickLiveRefresh } from "./searchRoutes.js";
import { isStale } from "../core/refreshProduct.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_FOLDER = path.resolve(__dirname, "../databases");
const router = Router();

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const inr = (n) => "₹" + Number(n || 0).toLocaleString("en-IN");
const parseArr = (v) => { try { const a = JSON.parse(v); return Array.isArray(a) ? a.filter(Boolean) : (v ? [v] : []); } catch { return v ? [v] : []; } };

function getFrom(file, id) {
  return new Promise((resolve) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (e) => {
      if (e) return resolve(null);
      db.get(`SELECT * FROM PRODUCTS WHERE productId = ?`, [id], (err, row) => { db.close(); resolve(err ? null : row || null); });
    });
  });
}

// Look up by the stable productId: live db first, then the archive db — so a
// shared /p link keeps working after the product is archived (out of stock).
async function getRow(dbName, id) {
  const live = await getFrom(path.join(DB_FOLDER, `${dbName}.db`), id);
  if (live) return live;
  return getFrom(path.join(DB_FOLDER, `${dbName}_archive.db`), id);
}

// Similar products from the same db — same sub-category first, else just recent.
function getSimilar(dbName, catName, excludeId, limit = 8) {
  return new Promise((resolve) => {
    const db = new sqlite3.Database(path.join(DB_FOLDER, `${dbName}.db`), sqlite3.OPEN_READONLY, (e) => {
      if (e) return resolve([]);
      let clause = `productId != ? AND CAST(productOriginalPrice AS REAL) > 0`;
      const params = [excludeId];
      if (catName) { clause += ` AND catName = ?`; params.push(catName); }
      params.push(limit);
      db.all(
        `SELECT productId, productName, productOriginalPrice, featuredimg, imageUrl
           FROM PRODUCTS WHERE ${clause} ORDER BY productLastUpdated DESC LIMIT ?`,
        params, (err, rows) => { db.close(); resolve(err ? [] : rows || []); }
      );
    });
  });
}

// Shareable URL is a single clean segment: /p/<cat>-<id>  (e.g. /p/jd-8946).
// Product ids repeat across category DBs, so the category is required to resolve
// the right product — it's folded into one segment. The two-segment /p/:cat/:id
// form is kept for backward compatibility with any already-shared links.
async function serveProduct(cat, id, req, res) {
  cat = String(cat || "").replace(/[^a-z0-9_-]/gi, "");
  id = parseInt(id, 10);
  const row = (cat && id) ? await getRow(cat, id) : null;
  if (!row) return res.status(404).set("content-type", "text/html; charset=utf-8").send(page404());

  // Opening this share page kicks a background live re-scrape (rate-limited; only
  // when the row is actually stale) so the price/stock refresh for the next load —
  // same behaviour as the storefront and portal catalogue.
  kickLiveRefresh(cat, id);

  const imgs = (() => { const a = parseArr(row.imageUrl); const c = row.featuredimg; return c && !a.includes(c) ? [c, ...a] : (a.length ? a : (c ? [c] : [])); })();
  const sizes = parseArr(row.sizeName).filter((s) => s && !["null", "undefined", "-", "n/a"].includes(String(s).trim().toLowerCase()));
  const inStock = ["1", "true"].includes(String(row.availability ?? "0").toLowerCase());
  const title = row.productName || "Product";
  const price = inr(row.productOriginalPrice);
  const desc = String(row.productShortDescription || row.productDescription || `${title} — ${price}`).replace(/\s+/g, " ").trim().slice(0, 200);
  // When the portal Worker proxies /p/* here, the real public host is in
  // x-forwarded-host (or PUBLIC_PAGE_BASE) — use it so og:url is the portal
  // domain, not the backend host.
  const base = (process.env.PUBLIC_PAGE_BASE
    || (req.get("x-forwarded-host") ? `${req.protocol}://${req.get("x-forwarded-host")}` : `${req.protocol}://${req.get("host")}`)).replace(/\/+$/, "");
  const url = `${base}/p/${cat}-${id}`;

  const similar = (await getSimilar(cat, row.catName, id, 8)).map((r) => {
    const im = (() => { const a = parseArr(r.imageUrl); return r.featuredimg || a[0] || ""; })();
    return { href: `${base}/p/${cat}-${r.productId}`, name: r.productName || "Product", price: inr(r.productOriginalPrice), image: im };
  });

  res.set("content-type", "text/html; charset=utf-8").send(renderPage({
    title, price, priceNum: Number(row.productOriginalPrice) || 0, mrp: Number(row.productPriceWithoutDiscount) || 0,
    desc, cover: imgs[0] || "", imgs, sizes, url,
    brand: row.productBrand || "", inStock, catName: row.catName || "",
    buyUrl: row.productUrl || "",
    base, cat, similar,
    shareHref: `https://wa.me/?text=${encodeURIComponent(`${title} — ${price}\n${url}`)}`,
    // live-update hook: when this row was stale, the kickLiveRefresh above is
    // scraping in the background — the client polls /p/j/<slug> and swaps in the
    // fresh price/stock/sizes/images when productLastUpdated changes (no reload).
    slug: `${cat}-${id}`, lastUpdated: String(row.productLastUpdated || ""), pollRefresh: isStale(row),
  }));
}

// JSON snapshot of one product, for the in-page live-update poll. Declared before
// the /:slug and /:cat/:id catch-alls so "j" isn't swallowed as a category.
router.get("/j/:slug", async (req, res) => {
  const m = String(req.params.slug || "").match(/^(.+)-(\d+)$/);
  if (!m) return res.status(404).json({ error: "not found" });
  const cat = m[1].replace(/[^a-z0-9_-]/gi, "");
  const id = parseInt(m[2], 10);
  const row = (cat && id) ? await getRow(cat, id) : null;
  if (!row) return res.status(404).json({ error: "not found" });
  const imgs = (() => { const a = parseArr(row.imageUrl); const c = row.featuredimg; return c && !a.includes(c) ? [c, ...a] : (a.length ? a : (c ? [c] : [])); })();
  const sizes = parseArr(row.sizeName).filter((s) => s && !["null", "undefined", "-", "n/a"].includes(String(s).trim().toLowerCase()));
  res.json({
    lastUpdated: String(row.productLastUpdated || ""),
    price: inr(row.productOriginalPrice), priceNum: Number(row.productOriginalPrice) || 0,
    mrp: Number(row.productPriceWithoutDiscount) || 0,
    inStock: ["1", "true"].includes(String(row.availability ?? "0").toLowerCase()),
    sizes, imgs,
  });
});

// /p/<cat>-<id>  — the primary single-segment form.
router.get("/:slug", (req, res) => {
  const m = String(req.params.slug || "").match(/^(.+)-(\d+)$/);
  if (!m) return res.status(404).set("content-type", "text/html; charset=utf-8").send(page404());
  return serveProduct(m[1], m[2], req, res);
});
// /p/<cat>/<id> — legacy two-segment form.
router.get("/:cat/:id", (req, res) => serveProduct(req.params.cat, req.params.id, req, res));

function renderPage(p) {
  const thumbs = p.imgs.length > 1
    ? `<div class="thumbs">${p.imgs.map((u, i) => `<button class="thumb${i === 0 ? " on" : ""}" data-i="${i}" onclick="pick(${i})"><img src="${esc(u)}" alt="" referrerpolicy="no-referrer"/></button>`).join("")}</div>`
    : "";
  const mrp = Number(p.mrp) > Number(p.priceNum) ? p.mrp : 0;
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
<meta property="product:price:amount" content="${esc(String(p.priceNum))}"/>
<meta property="product:price:currency" content="INR"/>
<style>
*{box-sizing:border-box}
:root{--ink:#17160F;--accent:#34C08A;--paper:#F6F5F1;--text:#1b2230;--soft:#42505f;--muted:#9aa3b2;--line:#e6e9f0}
body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--paper);color:var(--text);-webkit-font-smoothing:antialiased}
.nav{background:var(--ink)}
.nav .in{max-width:1120px;margin:0 auto;padding:13px 20px;display:flex;align-items:center;gap:9px}
.logo{width:30px;height:30px;display:block}
.brandname{color:#fff;font-weight:700;font-size:15.5px}
.wrap{max-width:1120px;margin:0 auto;padding:22px 20px 60px}
.crumb{font-size:12.5px;color:var(--muted);margin-bottom:20px}
.crumb a{color:var(--muted);text-decoration:none}
.crumb a:hover{color:var(--text);text-decoration:underline}
.crumb span{color:var(--soft)}
.grid{display:grid;grid-template-columns:1fr;gap:28px}
@media(min-width:860px){.grid{grid-template-columns:1fr 1fr;gap:56px}}
.hero{width:100%;aspect-ratio:1/1;background:#fff;border:1px solid var(--line);border-radius:14px;overflow:hidden}
.hero img{width:100%;height:100%;object-fit:contain}
.thumbs{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}
.thumb{width:66px;height:66px;border:1px solid var(--line);border-radius:10px;background:#fff;padding:0;cursor:pointer;overflow:hidden}
.thumb.on{border-color:var(--ink)}
.thumb img{width:100%;height:100%;object-fit:cover}
.eyebrow{font-size:11px;text-transform:uppercase;letter-spacing:.16em;color:var(--muted);margin-bottom:10px}
h1{font-weight:700;font-size:27px;line-height:1.25;margin:0 0 18px;color:var(--text)}
.pricerow{display:flex;align-items:baseline;gap:14px;margin-bottom:18px}
.price{font-size:28px;font-weight:800;color:var(--text)}
.mrp{color:var(--muted);text-decoration:line-through;font-size:16px}
.save{font-size:13px;font-weight:700;color:#14663a;background:#e7f6ec;padding:2px 9px;border-radius:6px}
.stock{font-size:13.5px;margin-bottom:22px;display:flex;align-items:center;gap:8px}
.dot{width:7px;height:7px;border-radius:999px}
.in .dot{background:var(--accent)}.in{color:var(--soft)}
.out .dot{background:#e11d48}.out{color:#be123c;font-weight:600}
.lbl{font-size:11px;text-transform:uppercase;letter-spacing:.14em;color:var(--muted);margin-bottom:10px}
.sizes{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:26px}
.sz{min-width:46px;padding:9px 12px;border:1px solid #d8dee8;border-radius:8px;background:#fff;font-size:13.5px;color:var(--soft)}
.actions{display:flex;gap:10px;flex-wrap:wrap}
.cta{flex:1;min-width:150px;text-align:center;background:var(--accent);color:var(--ink);text-decoration:none;font-weight:800;padding:14px;font-size:15px;border-radius:11px}
.share{flex:1;min-width:150px;display:inline-flex;align-items:center;justify-content:center;gap:8px;background:#25D366;color:#07321c;text-decoration:none;font-weight:800;padding:14px;font-size:15px;border-radius:11px;cursor:pointer}
.suggest{margin-top:48px}
.suggest h2{font-size:18px;font-weight:700;margin:0 0 16px}
.sgrid{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}
@media(min-width:720px){.sgrid{grid-template-columns:repeat(4,1fr)}}
.scard{border:1px solid var(--line);border-radius:12px;overflow:hidden;background:#fff;text-decoration:none;color:inherit;display:flex;flex-direction:column}
.scard .im{aspect-ratio:1/1;background:#f4f5f8}
.scard .im img{width:100%;height:100%;object-fit:cover}
.scard .b{padding:10px}
.scard .n{font-size:12.5px;line-height:1.35;height:34px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.scard .p{font-weight:700;font-size:13.5px;margin-top:5px}
.assure{margin-top:28px;display:grid;grid-template-columns:repeat(3,1fr);gap:8px;border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:20px 0}
.assure .t{font-size:12.5px;font-weight:600;color:var(--text)}
.assure .s{font-size:11px;color:var(--muted);margin-top:2px}
.desc{margin-top:26px;font-size:14px;line-height:1.7;color:var(--soft);white-space:pre-line}
.foot{text-align:center;color:var(--muted);font-size:11.5px;margin-top:34px}
</style></head><body>
<div class="nav"><div class="in"><svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="104" fill="#0E1726"/><g fill="none" stroke="#c4f000" stroke-width="36" stroke-linecap="round" stroke-linejoin="round"><circle cx="200" cy="200" r="76"/><path d="M250 250 L372 372"/><path d="M300 300 l34 -34"/><path d="M338 338 l34 -34"/></g></svg><div class="brandname">Kartify</div></div></div>
<div class="wrap">
<div class="crumb"><a href="${esc(p.base)}/">Catalogue</a>${p.catName ? ` &rsaquo; <a href="${esc(p.base)}/?category=${encodeURIComponent(p.cat)}">${esc(p.catName)}</a>` : ""} &rsaquo; <span>${esc(p.title)}</span></div>
<div class="grid">
  <div>
    <div class="hero">${p.cover ? `<img id="hero" src="${esc(p.cover)}" alt="${esc(p.title)}" referrerpolicy="no-referrer"/>` : '<div style="width:100%;height:100%;display:grid;place-items:center;color:#c4ccd8">No image</div>'}</div>
    ${thumbs}
  </div>
  <div>
    ${p.brand ? `<div class="eyebrow">${esc(p.brand)}</div>` : ""}
    <h1>${esc(p.title)}</h1>
    <div class="pricerow">
      <span class="price">${esc(p.price)}</span>
      ${mrp ? `<span class="mrp">₹${Number(mrp).toLocaleString("en-IN")}</span>` : ""}
    </div>
    <div class="stock ${p.inStock ? "in" : "out"}"><span class="dot"></span>${p.inStock ? "In stock, ready to dispatch" : "Out of stock"}</div>
    ${p.sizes.length ? `<div class="lbl">Size</div><div class="sizes">${p.sizes.slice(0, 30).map((s) => `<span class="sz">${esc(s)}</span>`).join("")}</div>` : ""}
    <div class="actions">
      ${p.buyUrl ? `<a class="cta" href="${esc(p.buyUrl)}" target="_blank" rel="noopener">View / Order →</a>` : ""}
      <a class="share" href="${esc(p.shareHref)}" target="_blank" rel="noopener">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor"><path d="M12.04 2a9.9 9.9 0 0 0-8.4 15.17L2 22l4.95-1.3A9.9 9.9 0 1 0 12.04 2Zm0 18.1a8.2 8.2 0 0 1-4.18-1.14l-.3-.18-2.94.77.78-2.87-.19-.3a8.2 8.2 0 1 1 7.03 3.72Zm4.5-6.14c-.25-.12-1.46-.72-1.69-.8-.23-.09-.39-.12-.56.12-.17.25-.64.8-.79.97-.14.17-.29.19-.54.06-.25-.12-1.04-.38-1.98-1.22-.73-.65-1.23-1.46-1.37-1.7-.14-.25-.02-.38.11-.5.11-.11.25-.29.37-.43.12-.14.16-.25.25-.41.08-.17.04-.31-.02-.43-.06-.12-.56-1.34-.76-1.84-.2-.48-.4-.42-.56-.42l-.48-.01c-.17 0-.43.06-.66.31-.23.25-.86.85-.86 2.07 0 1.22.89 2.4 1.01 2.56.12.17 1.75 2.67 4.23 3.74.59.26 1.05.41 1.41.52.59.19 1.13.16 1.56.1.47-.07 1.46-.6 1.66-1.18.21-.58.21-1.07.14-1.18-.06-.11-.22-.17-.47-.29Z"/></svg>
        Share on WhatsApp
      </a>
    </div>
    <div class="assure">
      <div><div class="t">Fast dispatch</div><div class="s">3–5 days, pan-India</div></div>
      <div><div class="t">7-day returns</div><div class="s">On unused items</div></div>
      <div><div class="t">Quality-checked</div><div class="s">Every piece</div></div>
    </div>
    ${p.desc ? `<div class="desc">${esc(p.desc)}</div>` : ""}
  </div>
</div>
${(p.similar && p.similar.length) ? `<div class="suggest"><h2>You may also like</h2><div class="sgrid">${p.similar.map((s) => `<a class="scard" href="${esc(s.href)}"><div class="im">${s.image ? `<img src="${esc(s.image)}" alt="${esc(s.name)}" loading="lazy" referrerpolicy="no-referrer"/>` : ""}</div><div class="b"><div class="n">${esc(s.name)}</div><div class="p">${esc(s.price)}</div></div></a>`).join("")}</div></div>` : ""}
<div class="foot">Shared via Kartify</div>
</div>
<script>
var IMGS=${JSON.stringify(p.imgs)};
function pick(i){var h=document.getElementById('hero');if(h&&IMGS[i])h.src=IMGS[i];
var t=document.querySelectorAll('.thumb');for(var j=0;j<t.length;j++)t[j].className='thumb'+(j===i?' on':'');}
</script>
<script>
// Live update: while a background re-scrape runs, poll for the fresh row and swap
// price / stock / sizes / images in place — no page reload.
(function(){
  if(!${p.pollRefresh ? "true" : "false"}) return;
  var SLUG=${JSON.stringify(p.slug || "")}, WAS=${JSON.stringify(String(p.lastUpdated || ""))}, n=0, MAX=16;
  var timer=setInterval(function(){
    if(++n>MAX){clearInterval(timer);return;}
    fetch('/p/j/'+SLUG,{headers:{accept:'application/json'}}).then(function(r){return r.ok?r.json():null;}).then(function(d){
      if(!d||!d.lastUpdated||d.lastUpdated===WAS)return;
      clearInterval(timer); apply(d);
    }).catch(function(){});
  },3000);
  function esc(s){var e=document.createElement('div');e.textContent=s==null?'':String(s);return e.innerHTML;}
  function apply(d){
    var pe=document.querySelector('.price'); if(pe)pe.textContent=d.price;
    var me=document.querySelector('.mrp');
    if(me){ if(d.mrp>d.priceNum){me.textContent='₹'+Number(d.mrp).toLocaleString('en-IN');me.style.display='';} else {me.style.display='none';} }
    var se=document.querySelector('.stock');
    if(se){ se.className='stock '+(d.inStock?'in':'out'); se.innerHTML='<span class="dot"></span>'+(d.inStock?'In stock, ready to dispatch':'Out of stock'); }
    var sb=document.querySelector('.sizes');
    if(sb){ sb.innerHTML=(d.sizes&&d.sizes.length)?d.sizes.slice(0,30).map(function(s){return '<span class="sz">'+esc(s)+'</span>';}).join(''):''; }
    if(d.imgs&&d.imgs.length){ IMGS=d.imgs; var h=document.getElementById('hero'); if(h)h.src=d.imgs[0]; }
    var t=document.createElement('div');
    t.textContent='\u2713 Updated with the latest price & stock';
    t.style.cssText='position:fixed;left:50%;bottom:18px;transform:translateX(-50%);background:#17160F;color:#fff;padding:10px 18px;border-radius:999px;font-size:13px;z-index:9999;box-shadow:0 8px 26px rgba(0,0,0,.25)';
    document.body.appendChild(t); setTimeout(function(){t.remove();},4000);
  }
})();
</script>
</body></html>`;
}

function page404() {
  return `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/><title>Not found</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#f6f5f1;color:#1b2230;display:grid;place-items:center;height:100vh;text-align:center}</style></head>
<body><div><h1 style="font-size:20px">Product not found</h1><p style="color:#6b7688">This product may have been removed.</p></div></body></html>`;
}

export default router;
