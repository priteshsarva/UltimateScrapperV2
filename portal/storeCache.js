// In-memory memo for the storefront's hot read-only aggregates (/menu, /facets).
// These recompute an identical result on every page view but only actually change
// when the catalogue is re-scraped or the vendor edits settings / category-map —
// so we cache the computed response and invalidate on exactly those events.
//
// Why this and not just an edge cache: the first, uncached hit still has to be
// cheap-ish, and invalidation has to be immediate when a vendor edits their store
// (an edge TTL would leave them staring at stale menus). A process-local map is
// the laziest thing that's correct here. ponytail: single process only — if the
// backend is ever run as multiple instances, move this to Redis or add a short
// TTL so instances converge (the TTL backstop below already bounds staleness).
const store = new Map(); // key -> { at, val }
const TTL_MS = 10 * 60 * 1000; // backstop so nothing is ever cached forever

export async function cached(key, fn, ttl = TTL_MS) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.val;
  const val = await fn();
  store.set(key, { at: Date.now(), val });
  return val;
}

// Invalidate: one enrollment's entries (settings / category-map edit), or — with
// no id — everything (a scrape changed a source that may belong to many stores,
// and mapping source->enrollments is an extra query we don't bother with; scrapes
// are rare next to page views, so clearing all is fine).
export function clearStoreCache(enrollmentId) {
  if (!enrollmentId) return store.clear();
  const pre = `${enrollmentId}:`;
  for (const k of store.keys()) if (k.startsWith(pre)) store.delete(k);
}

// Self-check: node portal/storeCache.js
if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("portal/storeCache.js")) {
  const assert = (await import("assert")).default;
  let calls = 0;
  const f = async () => { calls++; return { n: calls }; };
  assert.deepEqual(await cached("e1:menu", f), { n: 1 });
  assert.deepEqual(await cached("e1:menu", f), { n: 1 }, "2nd hit served from cache");
  assert.equal(calls, 1, "fn ran once");
  await cached("e1:facets:watches", f);      // calls=2
  await cached("e2:menu", f);                 // calls=3
  clearStoreCache("e1");                      // drops e1:* only
  assert.deepEqual(await cached("e1:menu", f), { n: 4 }, "e1 recomputed after clear");
  assert.deepEqual(await cached("e2:menu", f), { n: 3 }, "e2 survived e1 clear");
  clearStoreCache();                          // drop all
  assert.deepEqual(await cached("e2:menu", f), { n: 5 }, "all cleared");
  // TTL expiry
  await cached("t:k", f, 0);                  // ttl 0 -> always recompute
  const before = calls;
  await cached("t:k", f, 0);
  assert.equal(calls, before + 1, "ttl 0 never serves from cache");
  console.log("storeCache OK");
  process.exit(0);
}
