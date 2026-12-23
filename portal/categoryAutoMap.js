// Category self-mapping: suggest a canonical for a store's UNMAPPED raw categories
// by learning from PREVIOUS data — every category_map row across all stores
// (cat_name -> most-common canonical), plus this store's own existing mappings.
// Exact normalized cat_name match wins; otherwise a fuzzy match ≥ threshold.
// The vendor reviews and can EDIT every suggestion before it's applied.
//
// Self-check:  node portal/categoryAutoMap.js
import { query } from "./db.js";
import { ratio } from "./brandAutoMap.js";
import { listSiteRawCategories, saveSiteCategoryMapping } from "./categoryMap.js";

export const DEFAULT_THRESHOLD = 0.9;
const MIN_FUZZY_LEN = 3; // exact matches bypass this; fuzzy only for longer strings
const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Pure suggester — kept DB-free so it's unit-testable.
//   learned: { byNorm: Map<norm,{canonical,count}>, list: [{norm,canonical,count}] }
//   storeTargets: [{norm, canonical}]  (this store's already-mapped cats + its canonicals)
// Returns { canonical, score, source } or null.
export function suggest(name, learned, storeTargets = [], threshold = DEFAULT_THRESHOLD) {
  const n = normalize(name);
  if (!n) return null;
  // 1) exact cat_name seen before, anywhere → highest confidence.
  const hit = learned.byNorm.get(n);
  if (hit) return { canonical: hit.canonical, score: 1, source: "exact" };
  if (n.length < MIN_FUZZY_LEN) return null;
  // 2) fuzzy: best over this store's own targets first, then the global learned set.
  let best = null;
  const scan = (targets, source) => {
    for (const t of targets) {
      if (!t.norm || t.norm === n) continue;
      if (Math.abs(n.length - t.norm.length) > Math.ceil((1 - threshold) * Math.max(n.length, t.norm.length))) continue;
      const s = ratio(n, t.norm);
      if (s >= threshold && (!best || s > best.score || (s === best.score && (t.count || 0) > (best.count || 0)))) {
        best = { canonical: t.canonical, score: s, source, count: t.count || 0 };
      }
    }
  };
  scan(storeTargets, "store");
  scan(learned.list, "global");
  return best ? { canonical: best.canonical, score: Math.round(best.score * 1000) / 1000, source: best.source } : null;
}

// Build the learned map from EVERY store's category_map (previous data).
async function learnedMap() {
  const rows = (await query(
    `select cat_name, canonical from category_map where coalesce(trim(canonical),'') <> ''`
  )).rows;
  const byNormCounts = new Map(); // norm -> Map<canonical, count>
  for (const r of rows) {
    const n = normalize(r.cat_name);
    if (!n) continue;
    const m = byNormCounts.get(n) || new Map();
    m.set(r.canonical, (m.get(r.canonical) || 0) + 1);
    byNormCounts.set(n, m);
  }
  const byNorm = new Map();
  const list = [];
  for (const [n, counts] of byNormCounts) {
    let top = null;
    for (const [canonical, count] of counts) if (!top || count > top.count) top = { canonical, count };
    byNorm.set(n, top);
    list.push({ norm: n, canonical: top.canonical, count: top.count });
  }
  return { byNorm, list };
}

// Suggestions for ONE store's unmapped categories.
export async function suggestCategoryMappings(enrollmentId, { threshold = DEFAULT_THRESHOLD } = {}) {
  threshold = Math.min(0.99, Math.max(0.5, Number(threshold) || DEFAULT_THRESHOLD));
  const cats = await listSiteRawCategories(enrollmentId); // [{name, db_name, count, canonical}]
  const learned = await learnedMap();
  // this store's own signal: mapped cat_names + the canonicals it already uses.
  const storeTargets = [];
  const seen = new Set();
  for (const c of cats) {
    if (c.canonical) {
      const cn = normalize(c.name); if (cn && !seen.has("c" + cn)) { storeTargets.push({ norm: cn, canonical: c.canonical }); seen.add("c" + cn); }
      const kn = normalize(c.canonical); if (kn && !seen.has("k" + kn)) { storeTargets.push({ norm: kn, canonical: c.canonical }); seen.add("k" + kn); }
    }
  }
  const out = [];
  for (const c of cats) {
    if (c.canonical) continue; // only fill the blanks
    const s = suggest(c.name, learned, storeTargets, threshold);
    if (s) out.push({ db_name: c.db_name, name: c.name, count: c.count, canonical: s.canonical, score: s.score, source: s.source });
  }
  return out;
}

// Apply a (possibly vendor-edited) list of { db_name, cat_name|name, canonical }.
// If no list is given, compute + apply the current suggestions.
export async function applyCategoryMappings(enrollmentId, items, { threshold = DEFAULT_THRESHOLD } = {}) {
  let list = Array.isArray(items) ? items : null;
  if (!list) list = (await suggestCategoryMappings(enrollmentId, { threshold })).map((s) => ({ db_name: s.db_name, cat_name: s.name, canonical: s.canonical }));
  let applied = 0;
  for (const it of list) {
    const cat_name = (it.cat_name ?? it.name ?? "").toString();
    const canonical = (it.canonical ?? "").toString().trim();
    if (!cat_name || !canonical) continue;
    await saveSiteCategoryMapping(enrollmentId, (it.db_name || null), cat_name, canonical);
    applied++;
  }
  return { applied };
}

// ---- self-check (pure suggester) ----
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("portal/categoryAutoMap.js")) {
  const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } };
  const learned = {
    byNorm: new Map([["menswatches", { canonical: "Watches", count: 9 }], ["sneakers", { canonical: "Shoes", count: 5 }]]),
    list: [{ norm: "menswatches", canonical: "Watches", count: 9 }, { norm: "sneakers", canonical: "Shoes", count: 5 }],
  };
  // exact (ignoring spacing/case/punctuation)
  ok(suggest("Mens-Watches", learned, [], 0.9)?.canonical === "Watches", "exact normalized -> Watches");
  ok(suggest("MENS WATCHES", learned, [], 0.9)?.source === "exact", "exact source");
  // fuzzy ≥0.9: "sneakerss" vs "sneakers" = 8/9 ≈ 0.889 < 0.9 -> none
  ok(!suggest("sneakerss", learned, [], 0.9), "0.889 below threshold -> none");
  // fuzzy at 0.9: "menswatchs" vs "menswatches" = 10/11 ≈ 0.909
  ok(suggest("menswatchs", learned, [], 0.9)?.canonical === "Watches", "close typo -> Watches");
  // store target wins when global has nothing
  ok(suggest("formal shoess", { byNorm: new Map(), list: [] }, [{ norm: "formalshoes", canonical: "Formal" }], 0.9)?.canonical === "Formal", "store target fuzzy");
  // unrelated -> null
  ok(!suggest("handbags", learned, [], 0.9), "unrelated -> null");
  console.log("categoryAutoMap OK");
}
