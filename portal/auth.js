// Auth helpers: bcrypt hashing, JWT issue/verify, route guards.
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import "dotenv/config";
import { query } from "./db.js";

const JWT_SECRET = process.env.JWT_SECRET || "change-me-in-env";
const JWT_EXPIRES = "7d";

export const hashPassword = (plain) => bcrypt.hash(plain, 10);
export const comparePassword = (plain, hash) => bcrypt.compare(plain, hash);

export function signToken(user) {
  return jwt.sign(
    { sub: user.id, role: user.role, email: user.email },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES }
  );
}

// Portal/admin auth (NOT the plugin — the plugin uses the enrollment key).
export function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });
  try {
    req.user = jwt.verify(token, JWT_SECRET); // { sub, role, email }
    // admin managing someone else's store → act as its owner (see adminActsAsStoreOwner)
    if (req.actAsOwner && req.user.sub === req.actAsOwner.adminId) { req.user.adminId = req.user.sub; req.user.sub = req.actAsOwner.ownerId; }
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

// Superadmin keeps control of every hosted store — including ones transferred to a
// client. Mounted in index.js at /portal/hosted-sites/:siteId, BEFORE the portal
// routers: when the caller is an admin, their token's `sub` is swapped (for this
// request only) to the store owner's user id, so every per-store ownership check
// (hostedSiteRoutes, categoryMap, fulfilment, jd, selloship) passes without each
// one needing an admin branch. The real admin id is kept on req.user.adminId.
// Never rejects: no/invalid token or a non-admin just falls through to requireAuth.
export async function adminActsAsStoreOwner(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) return next();
    const u = jwt.verify(header.slice(7), JWT_SECRET);
    const siteId = req.params.siteId;
    if (u.role !== "admin" || !/^[0-9a-f-]{36}$/i.test(siteId)) return next();
    const row = (await query(`select user_id from enrollments where id=$1 and type='hosted'`, [siteId])).rows[0];
    if (row && row.user_id !== u.sub) req.actAsOwner = { ownerId: row.user_id, adminId: u.sub };
  } catch { /* bad token / db hiccup → normal auth decides */ }
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== "admin")
    return res.status(403).json({ error: "Admin only" });
  next();
}
