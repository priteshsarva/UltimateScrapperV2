// SQLite maintenance: integrity check, corruption repair (via `.recover`), and
// archiving stale-and-unavailable products. Operates on the per-category product
// DBs in ./databases/<cat>.db.
//
// Repair uses the sqlite3 CLI's `.recover` (the only reliable rebuild for a
// malformed image). Output is STREAMED file->CLI so a 100k-row dump never sits
// in memory on the small VPS. The original is backed up, transient files are
// cleaned, and the rebuilt DB is verified before it replaces the original.
import sqlite3 from "sqlite3";
import path from "path";
import fs from "fs";
import { spawn } from "child_process";
import { once } from "events";
import { dbManager } from "../models/dbManager.js";

const DB_DIR = path.resolve("./databases");
const SQLITE_BIN = process.env.SQLITE3_BIN || "sqlite3";

// out-of-stock predicate — IDENTICAL to sync-feed's bucket so "unavailable" here
// means exactly what the plugin treats as out of stock.
const OOS_SQL = `LOWER(CAST(COALESCE(availability,'0') AS TEXT)) NOT IN ('1','true')`;
// only rows whose productLastUpdated is a real epoch-ms stamp (>= 2001) — guards
// against never-scraped rows that still hold a CURRENT_TIMESTAMP text default.
const TS_SQL = `CAST(productLastUpdated AS INTEGER)`;
const MIN_MS = 1000000000000;

// ---- helpers ---------------------------------------------------------------

export function listCategoryDbs() {
  if (!fs.existsSync(DB_DIR)) return [];
  return fs.readdirSync(DB_DIR)
    .filter((f) => f.endsWith(".db"))
    .filter((f) => !/\.(corrupt|rebuilt)-/.test(f)) // skip our own backups/temps
    .filter((f) => !/_archive\.db$/.test(f))        // archive files aren't categories
    .map((f) => f.replace(/\.db$/, ""));
}

const dbPathFor = (category) => path.join(DB_DIR, `${String(category).toLowerCase()}.db`);

// run a read query on a throwaway connection; resolves { rows } or { error }
function readOnly(dbPath, sql, params = []) {
  return new Promise((resolve) => {
    const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY, (err) => {
      if (err) return resolve({ error: err.message });
    });
    db.all(sql, params, (err, rows) => {
      db.close(() => {});
      if (err) return resolve({ error: err.message });
      resolve({ rows });
    });
  });
}

async function countProducts(dbPath) {
  const r = await readOnly(dbPath, "SELECT COUNT(*) AS n FROM PRODUCTS");
  return r.rows ? r.rows[0].n : null;
}

// PRAGMA integrity_check — returns { ok, result } or { ok:false, error }
export async function integrityCheck(category) {
  const dbPath = dbPathFor(category);
  if (!fs.existsSync(dbPath)) return { category, ok: false, error: "file not found" };
  const r = await readOnly(dbPath, "PRAGMA integrity_check");
  if (r.error) return { category, ok: false, error: r.error };
  const result = r.rows.map((x) => x.integrity_check).join("; ");
  const rows = await countProducts(dbPath);
  return { category, ok: result === "ok", result, rows };
}

export async function healthAll() {
  return Promise.all(listCategoryDbs().map((c) => integrityCheck(c)));
}

// remove the -wal / -shm sidecars for a db path (safe: only when not open)
function cleanSidecars(dbPath) {
  const removed = [];
  for (const ext of ["-wal", "-shm", "-journal"]) {
    const p = dbPath + ext;
    try { if (fs.existsSync(p)) { fs.rmSync(p, { force: true }); removed.push(path.basename(p)); } } catch {}
  }
  return removed;
}

// is the sqlite3 CLI available?
async function haveSqliteCli() {
  try {
    const p = spawn(SQLITE_BIN, ["--version"]);
    const [code] = await once(p, "close");
    return code === 0;
  } catch { return false; }
}

// ---- repair ----------------------------------------------------------------

// Rebuild a malformed DB via `.recover`. Returns a detailed result object.
export async function repairDb(category) {
  const cat = String(category).toLowerCase();
  const dbPath = dbPathFor(cat);
  if (!fs.existsSync(dbPath)) return { ok: false, category: cat, error: "file not found" };

  // 1) release our own handle so the CLI has exclusive access
  try { await dbManager.closeDb(cat); } catch {}

  // 2) if it's already healthy, just tidy sidecars and return
  const pre = await integrityCheck(cat);
  const rowsBefore = pre.rows ?? (await countProducts(dbPath));
  if (pre.ok) {
    const cleaned = cleanSidecars(dbPath);
    return { ok: true, category: cat, alreadyHealthy: true, rows: rowsBefore, cleaned };
  }

  if (!(await haveSqliteCli())) {
    return { ok: false, category: cat, error: `sqlite3 CLI not found (tried "${SQLITE_BIN}"). Install it (apt install sqlite3) or set SQLITE3_BIN.`, integrity: pre.result || pre.error };
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const recSql = path.join(process.env.TMPDIR || DB_DIR, `${cat}.recover-${stamp}.sql`);
  const newDb = path.join(DB_DIR, `${cat}.rebuilt-${stamp}.db`);
  const transient = () => { for (const p of [recSql, newDb, newDb + "-wal", newDb + "-shm"]) { try { fs.existsSync(p) && fs.rmSync(p, { force: true }); } catch {} } };

  try {
    // 3) dump recovered SQL to a file (streamed — never buffered in memory)
    await new Promise(async (resolve, reject) => {
      const out = fs.createWriteStream(recSql);
      const p = spawn(SQLITE_BIN, [dbPath, ".recover"]);
      let stderr = "";
      p.stderr.on("data", (d) => (stderr += d.toString()));
      p.stdout.pipe(out);
      p.on("error", reject);
      out.on("error", reject);
      const [code] = await once(p, "close");
      out.end();
      await once(out, "finish").catch(() => {});
      // .recover often exits non-zero on a corrupt source yet still emits usable
      // SQL — so we don't hard-fail here; the post-integrity check is the gate.
      if (!fs.existsSync(recSql) || fs.statSync(recSql).size === 0) {
        return reject(new Error(`.recover produced no SQL (code ${code}) ${stderr}`.trim()));
      }
      resolve();
    });

    // 4) build the fresh DB from the recovered SQL, defensive mode OFF (the
    //    recovered script pokes sqlite_schema, which strict/defensive rejects).
    await new Promise(async (resolve, reject) => {
      const p = spawn(SQLITE_BIN, [newDb]);
      let stderr = "";
      p.stderr.on("data", (d) => (stderr += d.toString()));
      p.on("error", reject);
      p.stdin.write(".dbconfig defensive off\n");
      const rd = fs.createReadStream(recSql);
      rd.on("error", reject);
      rd.pipe(p.stdin);
      const [code] = await once(p, "close");
      if (code !== 0 && stderr) console.warn(`⚠️ [repair] load warnings for ${cat}: ${stderr.slice(0, 500)}`);
      resolve();
    });

    // 5) verify the rebuilt DB BEFORE touching the original
    const post = await readOnly(newDb, "PRAGMA integrity_check");
    const rowsAfter = await countProducts(newDb);
    const postOk = post.rows && post.rows.map((x) => x.integrity_check).join("; ") === "ok";
    if (!postOk || !rowsAfter) {
      transient();
      return { ok: false, category: cat, error: "rebuilt DB failed verification — original left untouched", rebuiltIntegrity: post.error || (post.rows && post.rows[0]?.integrity_check), rowsAfter };
    }

    // 6) swap: back up the corrupt original, move the rebuilt one into place
    const backup = path.join(DB_DIR, `${cat}.corrupt-${stamp}.db`);
    cleanSidecars(dbPath);            // drop the (now irrelevant) corrupt WAL/SHM
    fs.renameSync(dbPath, backup);
    fs.renameSync(newDb, dbPath);
    cleanSidecars(newDb);            // any sidecars left at the temp path

    // 7) clean the recover script (and the temp db sidecars, already handled)
    const cleaned = [];
    try { if (fs.existsSync(recSql)) { fs.rmSync(recSql, { force: true }); cleaned.push(path.basename(recSql)); } } catch {}

    return {
      ok: true, category: cat, repaired: true,
      rowsBefore, rowsAfter, recovered: rowsAfter,
      backup: path.basename(backup),
      cleaned,
      note: "Corrupt original saved as the backup file; delete it once you've confirmed data is intact.",
    };
  } catch (e) {
    transient();
    return { ok: false, category: cat, error: e.message };
  }
}

// ---- archive stale + unavailable ------------------------------------------

// promised run/get on a fresh writable connection with FK cascade on
function open(dbPath) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(dbPath, (err) => (err ? reject(err) : resolve(db)));
  });
}
const run = (db, sql, p = []) => new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res(this); }));
const get = (db, sql, p = []) => new Promise((res, rej) => db.get(sql, p, (e, r) => (e ? rej(e) : res(r))));
const all = (db, sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => (e ? rej(e) : res(r || []))));

function cutoffMs(months) {
  const m = Math.max(0, parseFloat(months) || 0) || 2;
  return { cutoff: Date.now() - m * 30 * 24 * 60 * 60 * 1000, months: m };
}

const WHERE_STALE_OOS = `${OOS_SQL} AND ${TS_SQL} >= ${MIN_MS} AND ${TS_SQL} < ?`;

// dry run: how many rows WOULD be archived for a category
export async function previewArchive(category, months) {
  const dbPath = dbPathFor(category);
  if (!fs.existsSync(dbPath)) return { category, error: "file not found" };
  const { cutoff, months: m } = cutoffMs(months);
  const r = await readOnly(dbPath, `SELECT COUNT(*) AS n FROM PRODUCTS WHERE ${WHERE_STALE_OOS}`, [cutoff]);
  if (r.error) return { category, error: r.error };
  return { category, months: m, wouldArchive: r.rows[0].n };
}

const archivePathFor = (category) => path.join(DB_DIR, `${String(category).toLowerCase()}_archive.db`);

// Move stale + unavailable products into a SEPARATE archive DB file
// (<cat>_archive.db, table PRODUCTS), delete them from the working <cat>.db, then
// VACUUM the working DB so the file actually shrinks. Reversible: the rows live on
// in the archive file with archivedAt / archiveReason. A legacy same-db
// PRODUCTS_ARCHIVE table (from the old version) is migrated into the file + dropped.
export async function archiveStale(category, months) {
  const cat = String(category).toLowerCase();
  const dbPath = dbPathFor(cat);
  if (!fs.existsSync(dbPath)) return { category: cat, error: "file not found" };
  const archPath = archivePathFor(cat);
  const { cutoff, months: m } = cutoffMs(months);

  // free the scraper's cached handle so VACUUM can take its lock
  try { await dbManager.closeDb(cat); } catch {}

  const db = await open(dbPath);
  try {
    await run(db, "PRAGMA busy_timeout = 20000");
    await run(db, "PRAGMA foreign_keys = ON"); // cascade junction rows on delete
    await run(db, "ATTACH DATABASE ? AS arch", [archPath]);
    // archive table lives in the SEPARATE file; mirrors PRODUCTS + 2 bookkeeping cols
    await run(db, `CREATE TABLE IF NOT EXISTS arch.PRODUCTS AS
                   SELECT *, CAST(NULL AS INTEGER) AS archivedAt, CAST(NULL AS TEXT) AS archiveReason
                   FROM main.PRODUCTS WHERE 0`);

    // legacy same-db archive from the old version — fold it into the file + drop it
    const legacy = await get(db, "SELECT name FROM sqlite_master WHERE type='table' AND name='PRODUCTS_ARCHIVE'");

    await run(db, "BEGIN IMMEDIATE");
    let moved = 0, migrated = 0;
    try {
      if (legacy) {
        const mg = await run(db, "INSERT INTO arch.PRODUCTS SELECT * FROM main.PRODUCTS_ARCHIVE");
        migrated = mg.changes ?? 0;
        await run(db, "DROP TABLE main.PRODUCTS_ARCHIVE");
      }
      const ins = await run(db,
        `INSERT INTO arch.PRODUCTS
           SELECT *, ${Date.now()} AS archivedAt, 'stale-oos' AS archiveReason
           FROM main.PRODUCTS WHERE ${WHERE_STALE_OOS}`, [cutoff]);
      const del = await run(db, `DELETE FROM main.PRODUCTS WHERE ${WHERE_STALE_OOS}`, [cutoff]);
      moved = del.changes ?? ins.changes ?? 0;
      await run(db, "COMMIT");
    } catch (e) {
      await run(db, "ROLLBACK").catch(() => {});
      throw e;
    }

    const remaining = (await get(db, "SELECT COUNT(*) AS n FROM main.PRODUCTS")).n;
    const archived = (await get(db, "SELECT COUNT(*) AS n FROM arch.PRODUCTS")).n;
    await run(db, "DETACH DATABASE arch"); // must detach before VACUUM

    // reclaim the freed space so the working DB gets lighter on disk
    let vacuumed = false;
    if (moved > 0 || migrated > 0) {
      try { await run(db, "VACUUM"); await run(db, "PRAGMA wal_checkpoint(TRUNCATE)"); vacuumed = true; }
      catch (e) { console.warn(`[archive] VACUUM ${cat}:`, e.message); }
    }

    return { category: cat, months: m, archivedNow: moved, migratedLegacy: migrated, productsRemaining: remaining, archiveTotal: archived, archiveFile: path.basename(archPath), vacuumed };
  } finally {
    await new Promise((r) => db.close(() => r()));
  }
}

// archive across every category DB
export async function archiveStaleAll(months) {
  const out = [];
  for (const c of listCategoryDbs()) {
    try { out.push(await archiveStale(c, months)); }
    catch (e) { out.push({ category: c, error: e.message }); }
  }
  return out;
}

// Restore product(s) from <cat>_archive.db back into the live <cat>.db, keeping
// the ORIGINAL productId (so /p/<cat>-<id> points live again), then remove them
// from the archive. Pass an id to restore one product, omit it to restore all.
export async function restoreArchived(category, id) {
  const cat = String(category).toLowerCase();
  const dbPath = dbPathFor(cat);
  const archPath = archivePathFor(cat);
  if (!fs.existsSync(dbPath)) return { category: cat, error: "live db not found" };
  if (!fs.existsSync(archPath)) return { category: cat, error: "archive db not found", restored: 0 };
  const pid = id != null && id !== "" ? parseInt(id, 10) : null;

  try { await dbManager.closeDb(cat); } catch {}
  const db = await open(dbPath);
  try {
    await run(db, "PRAGMA busy_timeout = 20000");
    await run(db, "ATTACH DATABASE ? AS arch", [archPath]);
    // live PRODUCTS columns only (archive has extra archivedAt/archiveReason cols)
    const cols = (await all(db, "PRAGMA table_info(PRODUCTS)")).map((c) => c.name).join(", ");
    const whereId = pid != null ? "WHERE productId = ?" : "";
    const p = pid != null ? [pid] : [];

    await run(db, "BEGIN IMMEDIATE");
    let restored = 0;
    try {
      // INSERT OR IGNORE: if a live row already holds that id, don't clobber it
      const ins = await run(db, `INSERT OR IGNORE INTO main.PRODUCTS (${cols}) SELECT ${cols} FROM arch.PRODUCTS ${whereId}`, p);
      restored = ins.changes ?? 0;
      await run(db, `DELETE FROM arch.PRODUCTS ${whereId}`, p);
      await run(db, "COMMIT");
    } catch (e) { await run(db, "ROLLBACK").catch(() => {}); throw e; }

    const archiveRemaining = (await get(db, "SELECT COUNT(*) AS n FROM arch.PRODUCTS")).n;
    const liveTotal = (await get(db, "SELECT COUNT(*) AS n FROM main.PRODUCTS")).n;
    await run(db, "DETACH DATABASE arch");
    return { category: cat, id: pid, restored, archiveRemaining, liveTotal };
  } finally {
    await new Promise((r) => db.close(() => r()));
  }
}
