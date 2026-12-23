// Auto-map NEW scraped brands onto ALREADY-mapped brands by fuzzy similarity.
// When a freshly-seen brand string is ≥ THRESHOLD similar to a brand that's
// already in brand_map (either a mapped raw spelling or a canonical name), we
// map the new raw to that same canonical — so "nike india", "nike-india",
// "nikeindia" all fold into "Nike" without the admin touching each one.
//
// Similarity = normalized Levenshtein ratio on alphanumeric-only, lowercased
// strings: 1 - distance / max(len). Default threshold 0.90 (= "90%+ match").
//
// Used two ways:
//   - automatically during the catalogue scan (only the new brands), and
//   - a manual admin sweep over every still-unmapped brand.
//
// Self-check:  node portal/brandAutoMap.js
import { query } from "./db.js";
import { invalidateBrandMap } from "./brandMap.js";

export const DEFAULT_THRESHOLD = 0.9;
const MIN_LEN = 3; // ignore 1–2 char brands: too easy to false-match

const normalize = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

// Levenshtein distance (small strings — plain DP is fine).
function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    let cur = [i];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[n];
}

// 0..1 similarity on already-normalized strings.
export function ratio(a, b) {
  const max = Math.max(a.length, b.length);
  if (!max) return 0;
  return 1 - lev(a, b) / max;
}

// Best existing mapping for one new raw brand. `targets` = [{norm, canonical, secondary}].
// Length filter is an EXACT prune: ratio ≥ t ⇒ |la−lb| ≤ (1−t)·max, since lev ≥ |la−lb|.
export function bestMatch(rawNew, targets, threshold = DEFAULT_THRESHOLD) {
  const a = normalize(rawNew);
  if (a.length < MIN_LEN) return null;
  const maxDiff = Math.floor((1 - threshold) * 100); // coarse band vs the longest realistic brand
  let best = null;
  for (const t of targets) {
    if (!t.norm || t.norm === a) {
      if (t.norm === a) return { canonical: t.canonical, secondary: t.secondary || null, score: 1, matchedOn: t.norm };
      continue;
    }
    if (Math.abs(a.length - t.norm.length) > Math.ceil((1 - threshold) * Math.max(a.length, t.norm.length)) + maxDiff * 0) continue;
    const s = ratio(a, t.norm);
    if (s >= threshold && (!best || s > best.score)) best = { canonical: t.canonical, secondary: t.secondary || null, score: s, matchedOn: t.norm };
  }
  return best;
}

// Build the comparison targets from the current brand_map rows: every mapped raw
// spelling AND every canonical name, each pointing at its canonical (+secondary).
function buildTargets(rows) {
  const byNorm = new Map();
  for (const r of rows) {
    const rawN = normalize(r.raw);
    if (rawN.length >= MIN_LEN && !byNorm.has(rawN)) byNorm.set(rawN, { norm: rawN, canonical: r.canonical, secondary: r.secondary || null });
    const canN = normalize(r.canonical);
    if (canN.length >= MIN_LEN && !byNorm.has(canN)) byNorm.set(canN, { norm: canN, canonical: r.canonical, secondary: null });
  }
  return [...byNorm.values()];
}

// Core: given candidate raw brand strings, map the ones that clear the threshold.
// Returns { threshold, scanned, mapped:[{raw,canonical,secondary,score,matchedOn}] }.
// dryRun = true previews without writing.
export async function autoMapBrands({ candidates = null, threshold = DEFAULT_THRESHOLD, dryRun = false } = {}) {
  threshold = Math.min(0.99, Math.max(0.5, Number(threshold) || DEFAULT_THRESHOLD));
  const mapRows = (await query(`select raw, canonical, secondary from brand_map`)).rows;
  const mapped = new Set(mapRows.map((r) => String(r.raw).toLowerCase()));
  const targets = buildTargets(mapRows);
  if (!targets.length) return { threshold, scanned: 0, mapped: [] };

  // candidate pool: the passed list, else every known brand not already mapped.
  let pool;
  if (Array.isArray(candidates)) pool = candidates;
  else pool = (await query(`select raw from known_brands`)).rows.map((r) => r.raw);
  pool = [...new Set(pool.map((s) => String(s || "").trim()).filter(Boolean))]
    .filter((raw) => !mapped.has(raw.toLowerCase()));

  const out = [];
  for (const raw of pool) {
    const m = bestMatch(raw, targets, threshold);
    if (m) out.push({ raw: raw.toLowerCase(), canonical: m.canonical, secondary: m.secondary, score: Math.round(m.score * 1000) / 1000, matchedOn: m.matchedOn });
  }

  if (!dryRun && out.length) {
    for (let i = 0; i < out.length; i += 500) {
      const chunk = out.slice(i, i + 500);
      const vals = chunk.map((_, j) => `($${j * 3 + 1},$${j * 3 + 2},$${j * 3 + 3})`).join(",");
      const params = chunk.flatMap((m) => [m.raw, m.canonical, m.secondary]);
      await query(
        `insert into brand_map (raw, canonical, secondary) values ${vals}
         on conflict (raw) do nothing`, // never overwrite an admin's existing mapping
        params
      );
    }
    invalidateBrandMap();
  }
  return { threshold, scanned: pool.length, mapped: out };
}

// ---- self-check ----
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("portal/brandAutoMap.js")) {
  const ok = (c, m) => { if (!c) { console.error("FAIL:", m); process.exit(1); } };
  ok(ratio("nike", "nike") === 1, "identical");
  ok(ratio(normalize("nike india"), normalize("nike-india")) === 1, "punctuation/space normalized to equal");
  const targets = buildTargets([
    { raw: "nike", canonical: "Nike", secondary: null },
    { raw: "rolex date", canonical: "Rolex", secondary: "Date" },
  ]);
  // spacing/punctuation variant of a mapped raw -> exact after normalize
  let m = bestMatch("Nike-India", [{ norm: "nikeindia", canonical: "Nike", secondary: null }, ...targets], 0.9);
  ok(m && m.canonical === "Nike" && m.score === 1, "nike-india -> Nike exact-normalized");
  // close typo over 0.9 maps; carries secondary from the matched raw
  m = bestMatch("rolex dat", targets, 0.9);        // "rolexdat" vs "rolexdate" = 8/9 ≈ 0.889 < 0.9
  ok(!m, "rolex dat just below 0.9 -> no map");
  m = bestMatch("rolex datee", targets, 0.9);      // "rolexdatee" vs "rolexdate" = 9/10 = 0.9
  ok(m && m.canonical === "Rolex" && m.secondary === "Date", "rolex datee -> Rolex·Date (secondary carried)");
  // unrelated brand does not map
  ok(!bestMatch("casio", targets, 0.9), "casio -> no match");
  // too-short guard
  ok(!bestMatch("hp", targets, 0.9), "2-char guarded");
  console.log("brandAutoMap OK");
}
