// Firebase Admin — verifies phone-auth ID tokens minted by the client SDK.
// Lazy init: only touches firebase-admin when a service account is configured,
// so the server (and the dev OTP fallback) run fine without Firebase.
//
// Configure with ANY ONE of these (checked in order) — use an env var on hosts
// like Render/Heroku that have no committed secret file:
//   FIREBASE_SERVICE_ACCOUNT_JSON = the raw service-account JSON (one line)
//   FIREBASE_SERVICE_ACCOUNT_B64  = that JSON, base64-encoded (safest in a dashboard)
//   FIREBASE_SERVICE_ACCOUNT      = an absolute path to serviceAccountKey.json,
//                                   OR the raw JSON, OR base64 JSON (auto-detected)
import fs from "fs";

let app = null;
let tried = false;

// Turn whatever is in the env into a parsed service-account object, or null.
function loadServiceAccount() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (raw && raw.trim()) { try { return JSON.parse(raw); } catch (e) { console.error("[firebase] FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON:", e.message); return null; } }

  const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
  if (b64 && b64.trim()) { try { return JSON.parse(Buffer.from(b64.trim(), "base64").toString("utf8")); } catch (e) { console.error("[firebase] FIREBASE_SERVICE_ACCOUNT_B64 did not decode to JSON:", e.message); return null; } }

  const v = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!v || !v.trim()) { console.warn("[firebase] no service account configured (set FIREBASE_SERVICE_ACCOUNT_JSON / _B64 / _path) — Firebase auth disabled"); return null; }
  const s = v.trim();
  // 1) a file path that exists
  try { if (fs.existsSync(s)) return JSON.parse(fs.readFileSync(s, "utf8")); } catch (e) { console.error("[firebase] could not read service account file:", e.message); }
  // 2) raw JSON pasted directly into the env var
  if (s.startsWith("{")) { try { return JSON.parse(s); } catch { /* fall through */ } }
  // 3) base64-encoded JSON
  try { const d = Buffer.from(s, "base64").toString("utf8"); if (d.trim().startsWith("{")) return JSON.parse(d); } catch { /* ignore */ }
  console.error("[firebase] FIREBASE_SERVICE_ACCOUNT is set but is neither an existing file, JSON, nor base64 JSON");
  return null;
}

async function ensureApp() {
  if (app) return app;
  if (tried) return null;      // already failed once — don't spam
  tried = true;
  const cred = loadServiceAccount();
  if (!cred) return null;
  try {
    const { initializeApp, cert, getApps } = await import("firebase-admin/app");
    app = getApps().length ? getApps()[0] : initializeApp({ credential: cert(cred) });
    console.log(`[firebase] initialized for project ${cred.project_id || "(unknown)"}`);
    return app;
  } catch (e) { console.error("[firebase] init failed:", e.message); return null; }
}

export async function verifyFirebaseIdToken(idToken) {
  const a = await ensureApp();
  if (!a) throw new Error("Firebase not configured");
  const { getAuth } = await import("firebase-admin/auth");
  return getAuth(a).verifyIdToken(idToken);   // { phone_number, uid, ... }
}
