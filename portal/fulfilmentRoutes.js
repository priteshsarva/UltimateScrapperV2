// Payment verification + two-leg shipments (money-in and release).
//   app.use("/portal", fulfilmentClientRoutes)
//   app.use("/portal/admin", fulfilmentAdminRoutes)
//
// Flow: admin/vendor verifies payment -> verifyOrderPayment holds each party's
// share. Wholesaler ships to retailer (leg 1) + retailer ships to customer
// (leg 2), each with 2-10 parcel photos. Admin approves a leg -> that leg's
// party's held share is RELEASED to their available balance. Photos auto-purge
// after 60 days (admin can download first).
import { Router } from "express";
import { query } from "./db.js";
import { clearStoreCache } from "./storeCache.js";
import { requireAuth, requireAdmin } from "./auth.js";
import { withLedger } from "./wallet.js";
import { verifyOrderPayment, refundOrder } from "./orderVerify.js";
import { notify } from "./notifications.js";
import { sendCustomerOrderEmail } from "./orderEmails.js";

const asyncH = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((e) => {
  console.error("[fulfilment]", e.message);
  if (!res.headersSent) res.status(500).json({ error: e.message });
});
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const PURGE_DAYS = 60;

// Release each listed user's OUTSTANDING hold (hold - already released/refunded)
// for an order.
async function releaseOutstanding(orderId, userIds) {
  if (!userIds.length) return [];
  const { rows } = await query(
    `select user_id,
        coalesce(sum(amount) filter (where type='hold'),0)
        - coalesce(sum(amount) filter (where type in ('release','refund')),0) as outstanding
       from wallet_ledger where order_id=$1 and user_id = any($2) group by user_id`,
    [orderId, userIds]
  );
  const entries = rows.filter((r) => Number(r.outstanding) > 0).map((r) => ({
    user_id: r.user_id, type: "release", amount: round2(r.outstanding), order_id: orderId, note: "Shipment confirmed",
  }));
  if (entries.length) await withLedger(entries);
  return entries;
}

// The legs the buyer is party to. wholesaler_to_retailer is internal.
const CUSTOMER_LEGS = ["retailer_to_customer", "wholesaler_to_customer"];

// Money still held on the order across all parties (hold - released/refunded).
export async function outstandingHold(orderId) {
  const { rows } = await query(
    `select coalesce(sum(amount) filter (where type='hold'),0)
          - coalesce(sum(amount) filter (where type in ('release','refund')),0) as held
       from wallet_ledger where order_id=$1`, [orderId]
  );
  return round2(rows[0]?.held || 0);
}

// Parcel photos exist to protect money the platform is HOLDING — the admin looks
// at them before releasing each party's share. When nothing is held (direct
// payout, or everything already released), a courier + tracking number is the
// dispatch record and photos are pure friction: a vendor shipping through JD
// Web & Ship or Selloship has an AWB, not a photo of the parcel.
export function shipmentProofOk({ photoCount = 0, trackingNo = "", heldAmount = 0 }) {
  if (photoCount > 10) return { ok: false, error: "Up to 10 photos." };
  const hasTracking = String(trackingNo || "").trim() !== "";
  if (Number(heldAmount) > 0) {
    return photoCount >= 2 ? { ok: true }
      : { ok: false, error: "At least 2 parcel photos are required while the payment is held." };
  }
  if (photoCount >= 2 || hasTracking) return { ok: true };
  return { ok: false, error: "Add a tracking number, or 2 parcel photos." };
}

// Tell the buyer their parcel is on its way — once per shipment, the first time
// it carries a tracking number. Fire-and-forget: mail must never fail a request.
export async function notifyBuyerShipped(shipmentId) {
  try {
    const s = (await query(`select * from shipments where id=$1`, [shipmentId])).rows[0];
    if (!s || s.buyer_notified_at) return;
    if (!CUSTOMER_LEGS.includes(s.leg)) return;        // internal leg — not the buyer's business
    if (!s.tracking_no && !s.tracking_url) return;
    const order = (await query(`select * from orders where id=$1`, [s.order_id])).rows[0];
    if (!order?.buyer_email) return;
    const items = (await query(`select product_name, size, qty, unit_price, line_total from order_items where order_id=$1`, [s.order_id])).rows;
    const ss = (await query(`select store_name, email, phone, whatsapp, address from site_settings where enrollment_id=$1`, [order.enrollment_id])).rows[0] || {};
    sendCustomerOrderEmail({
      to: order.buyer_email, brand: ss.store_name, order, items, kind: "shipped",
      contact: { name: ss.store_name, email: ss.email, phone: ss.phone, whatsapp: ss.whatsapp, address: ss.address },
      tracking: { courier: s.courier, tracking_no: s.tracking_no, tracking_url: s.tracking_url },
    });
    await query(`update shipments set buyer_notified_at=now() where id=$1`, [s.id]);
  } catch (e) { console.error("[shipped email]", e.message); }
}

// user_ids of the wholesale suppliers on an order
async function supplierUserIds(orderId) {
  const { rows } = await query(
    `select distinct e.user_id from order_items oi join enrollments e on e.id = oi.supplier_enrollment_id
      where oi.order_id=$1 and oi.supplier_enrollment_id is not null`, [orderId]
  );
  return rows.map((r) => r.user_id);
}

// Is this user a party to the order for the given leg?
async function canSubmitLeg(userId, order, leg) {
  if (leg === "retailer_to_customer") {
    const store = (await query(`select user_id from enrollments where id=$1`, [order.enrollment_id])).rows[0];
    return store && store.user_id === userId;
  }
  // wholesaler_to_retailer / wholesaler_to_customer: any supplier on the order
  return (await supplierUserIds(order.id)).includes(userId);
}

// ============================================================ client
const clientRouter = Router();
clientRouter.use(requireAuth);

// Vendor confirms the buyer's payment for one of THEIR store's orders.
clientRouter.post("/hosted-sites/:id/orders/:orderId/verify-payment", asyncH(async (req, res) => {
  const own = (await query(`select 1 from enrollments where id=$1 and user_id=$2`, [req.params.id, req.user.sub])).rows[0];
  if (!own) return res.status(404).json({ error: "Site not found" });
  const ord = (await query(`select id from orders where id=$1 and enrollment_id=$2`, [req.params.orderId, req.params.id])).rows[0];
  if (!ord) return res.status(404).json({ error: "Order not found" });
  res.json(await verifyOrderPayment(ord.id, { utr: req.body?.utr }));
}));

const ownsSite = async (siteId, userId) => (await query(`select 1 from enrollments where id=$1 and user_id=$2`, [siteId, userId])).rows.length > 0;

// Retailer: global fulfilment default for the store (via_retailer | direct_to_customer).
clientRouter.put("/hosted-sites/:id/fulfilment-mode", asyncH(async (req, res) => {
  if (!(await ownsSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const mode = req.body?.fulfilment_mode;
  if (!["via_retailer", "direct_to_customer"].includes(mode)) return res.status(400).json({ error: "bad fulfilment_mode" });
  await query(`update enrollments set fulfilment_mode=$1 where id=$2`, [mode, req.params.id]);
  res.json({ ok: true, fulfilment_mode: mode });
}));

// Retailer: per-order fulfilment override (only before anything has shipped).
clientRouter.patch("/hosted-sites/:id/orders/:orderId/fulfilment", asyncH(async (req, res) => {
  if (!(await ownsSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const mode = req.body?.fulfilment_mode;
  if (!["via_retailer", "direct_to_customer"].includes(mode)) return res.status(400).json({ error: "bad fulfilment_mode" });
  const shipped = (await query(`select 1 from shipments where order_id=$1`, [req.params.orderId])).rows.length;
  if (shipped) return res.status(409).json({ error: "Can't change fulfilment after a shipment has been submitted." });
  await query(`update orders set fulfilment_mode=$1 where id=$2 and enrollment_id=$3`, [mode, req.params.orderId, req.params.id]);
  res.json({ ok: true, fulfilment_mode: mode });
}));

// Retailer: choose how buyers pay (direct to their UPI, or platform-held wallet).
// Plan-gated (limits.allow_payout_routing) and forced to platform if the store
// carries a wholesale source.
clientRouter.put("/hosted-sites/:id/payout-mode", asyncH(async (req, res) => {
  if (!(await ownsSite(req.params.id, req.user.sub))) return res.status(404).json({ error: "Site not found" });
  const mode = req.body?.payout_mode;
  if (!["direct", "platform"].includes(mode)) return res.status(400).json({ error: "bad payout_mode" });
  const enr = (await query(`select plan_id from enrollments where id=$1`, [req.params.id])).rows[0];
  const plan = enr?.plan_id ? (await query(`select limits from plans where id=$1`, [enr.plan_id])).rows[0] : null;
  if (!(plan && plan.limits && plan.limits.allow_payout_routing)) return res.status(403).json({ error: "Your plan doesn't include payment routing. Upgrade to enable platform-held payments." });
  const hasWholesale = (await query(`select 1 from enrollment_sources where enrollment_id=$1 and source_id like 'ws_%'`, [req.params.id])).rows.length;
  if (mode === "direct" && hasWholesale) return res.status(409).json({ error: "This store sells wholesale products, so payments must be platform-held to pay suppliers." });
  await query(`update enrollments set payout_mode=$1 where id=$2`, [mode, req.params.id]);
  clearStoreCache(req.params.id); // payout mode affects /config
  res.json({ ok: true, payout_mode: mode });
}));

// Submit a shipment leg: parcel photos (2..10) and/or a courier tracking number.
// See shipmentProofOk — photos are mandatory only while money is held.
clientRouter.post("/shipments", asyncH(async (req, res) => {
  const { order_id, leg, courier, tracking_no, tracking_url, photos } = req.body || {};
  if (!order_id || !["wholesaler_to_retailer", "retailer_to_customer", "wholesaler_to_customer"].includes(leg)) return res.status(400).json({ error: "order_id and a valid leg are required" });
  const pics = Array.isArray(photos) ? photos.filter((p) => p && p.url) : [];

  const order = (await query(`select * from orders where id=$1`, [order_id])).rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!(await canSubmitLeg(req.user.sub, order, leg))) return res.status(403).json({ error: "You're not a party to this shipment." });

  const proof = shipmentProofOk({ photoCount: pics.length, trackingNo: tracking_no, heldAmount: await outstandingHold(order_id) });
  if (!proof.ok) return res.status(400).json({ error: proof.error });

  const purgeAfter = new Date(Date.now() + PURGE_DAYS * 86400 * 1000);
  const r = (await query(
    `insert into shipments (order_id, leg, shipped_by, courier, tracking_no, tracking_url, photos, status, purge_after)
     values ($1,$2,$3,$4,$5,$6,$7,'submitted',$8) returning *`,
    [order_id, leg, req.user.sub, courier || null, tracking_no || null, tracking_url || null, JSON.stringify(pics), purgeAfter]
  )).rows[0];
  notifyBuyerShipped(r.id);
  res.json({ shipment: r });
}));

// Add or correct the courier details on a shipment you submitted. Couriers hand
// over the AWB after pickup, so this normally runs a few hours after the submit.
clientRouter.patch("/shipments/:id", asyncH(async (req, res) => {
  const { courier, tracking_no, tracking_url } = req.body || {};
  const s = (await query(`select * from shipments where id=$1`, [req.params.id])).rows[0];
  if (!s) return res.status(404).json({ error: "Shipment not found" });
  const order = (await query(`select * from orders where id=$1`, [s.order_id])).rows[0];
  // The submitter, or anyone who could have submitted this leg (e.g. a second
  // staff login on the same store), may fill in the tracking.
  if (s.shipped_by !== req.user.sub && !(order && await canSubmitLeg(req.user.sub, order, s.leg))) {
    return res.status(403).json({ error: "You're not a party to this shipment." });
  }
  const sets = [], params = [];
  for (const [col, val] of [["courier", courier], ["tracking_no", tracking_no], ["tracking_url", tracking_url]]) {
    if (val === undefined) continue;
    params.push(String(val).trim() || null); sets.push(`${col}=$${params.length}`);
  }
  if (!sets.length) return res.status(400).json({ error: "nothing to update" });
  params.push(s.id);
  const row = (await query(`update shipments set ${sets.join(", ")} where id=$${params.length} returning *`, params)).rows[0];
  notifyBuyerShipped(row.id);
  res.json({ shipment: row });
}));

// Shipments the current user is a party to (as supplier or store owner).
clientRouter.get("/shipments", asyncH(async (req, res) => {
  const { order_id } = req.query;
  if (order_id) {
    return res.json({ shipments: (await query(`select * from shipments where order_id=$1 order by created_at`, [order_id])).rows });
  }
  const { rows } = await query(
    `select s.*, o.order_no from shipments s join orders o on o.id=s.order_id where s.shipped_by=$1 order by s.created_at desc limit 200`,
    [req.user.sub]
  );
  res.json({ shipments: rows });
}));

// ============================================================ admin
const adminRouter = Router();
adminRouter.use(requireAuth, requireAdmin);

adminRouter.post("/orders/:id/verify-payment", asyncH(async (req, res) => {
  res.json(await verifyOrderPayment(req.params.id, { utr: req.body?.utr }));
}));

// Admin: per-store gateway-fee override (null = use platform default) + payout mode.
adminRouter.patch("/hosted-sites/:id/fees", asyncH(async (req, res) => {
  const b = req.body || {};
  const sets = [], params = [];
  if ("gateway_fee_pct" in b) { params.push(b.gateway_fee_pct === "" || b.gateway_fee_pct == null ? null : Number(b.gateway_fee_pct)); sets.push(`gateway_fee_pct=$${params.length}`); }
  let payoutMode = b.payout_mode;
  // Pay0 collects into the PLATFORM account → the vendor's cut must be held +
  // paid out (platform payout mode). Force it when switching a site to Pay0.
  if (b.store_gateway && ["pay0", "upi"].includes(b.store_gateway)) {
    params.push(b.store_gateway); sets.push(`store_gateway=$${params.length}`);
    if (b.store_gateway === "pay0") payoutMode = "platform";
  }
  if (payoutMode && ["direct", "platform"].includes(payoutMode)) { params.push(payoutMode); sets.push(`payout_mode=$${params.length}`); }
  if (!sets.length) return res.status(400).json({ error: "nothing to update" });
  params.push(req.params.id);
  const row = (await query(`update enrollments set ${sets.join(", ")} where id=${params.length} returning id, gateway_fee_pct, payout_mode, store_gateway`, params)).rows[0];
  clearStoreCache(req.params.id); // gateway/payout affects /config
  res.json({ ok: true, enrollment: row });
}));
adminRouter.post("/orders/:id/refund", asyncH(async (req, res) => {
  res.json(await refundOrder(req.params.id));
}));

// Verified orders that still need shipping — no APPROVED customer-facing shipment
// yet. This is the admin's "pending shipments" list.
adminRouter.get("/orders-pending-shipment", asyncH(async (req, res) => {
  const rows = (await query(
    `select o.id, o.order_no, o.total, o.status, o.fulfilment_mode, o.created_at, o.buyer_name,
            coalesce(s.store_name, e.slug) as store_name,
            exists(select 1 from shipments sh where sh.order_id=o.id and sh.status='submitted') as has_submitted
       from orders o
       join enrollments e on e.id = o.enrollment_id
       left join site_settings s on s.enrollment_id = e.id
      where o.payment_status='verified' and o.status <> 'completed' and o.status <> 'cancelled'
        and not exists (
          select 1 from shipments sh where sh.order_id=o.id and sh.status='approved'
            and sh.leg in ('retailer_to_customer','wholesaler_to_customer'))
      order by o.created_at desc limit 300`
  )).rows;
  res.json({ orders: rows });
}));

// Every order with its computed shipment status, for the admin's shipment list.
// filter: 'to_ship' (paid, not shipped) | 'shipped' | 'all'.
adminRouter.get("/order-shipments", asyncH(async (req, res) => {
  const filter = req.query.filter || "to_ship";
  const shippedExpr = `(o.status='completed' or exists(
      select 1 from shipments sh where sh.order_id=o.id and sh.status='approved'
        and sh.leg in ('retailer_to_customer','wholesaler_to_customer')))`;
  let where = "1=1";
  if (filter === "to_ship") where = `o.payment_status='verified' and o.status<>'cancelled' and not ${shippedExpr}`;
  else if (filter === "shipped") where = shippedExpr;
  const rows = (await query(
    `select o.id, o.order_no, o.total, o.status, o.payment_status, o.fulfilment_mode, o.created_at, o.buyer_name,
            coalesce(s.store_name, e.slug) as store_name,
            ${shippedExpr} as shipped,
            exists(select 1 from shipments sh where sh.order_id=o.id and sh.status='submitted') as has_submitted
       from orders o
       join enrollments e on e.id = o.enrollment_id
       left join site_settings s on s.enrollment_id = e.id
      where ${where}
      order by o.created_at desc limit 400`
  )).rows;
  res.json({ orders: rows });
}));

// Admin marks an order shipped without waiting for proof: create an approved
// shipment for the customer-facing leg, RELEASE all outstanding holds (pay every
// party), and complete the order.
adminRouter.post("/orders/:id/mark-shipped", asyncH(async (req, res) => {
  const order = (await query(`select * from orders where id=$1`, [req.params.id])).rows[0];
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (order.payment_status !== "verified") return res.status(409).json({ error: "Verify the payment first." });
  const leg = order.fulfilment_mode === "direct_to_customer" ? "wholesaler_to_customer" : "retailer_to_customer";
  const { courier, tracking_no, tracking_url } = req.body || {};
  const ship = (await query(
    `insert into shipments (order_id, leg, shipped_by, courier, tracking_no, tracking_url, photos, status, reviewed_by, reviewed_at, note, purge_after)
     values ($1,$2,$3,$4,$5,$6,'[]','approved',$3,now(),'Marked shipped by admin',$7) returning id`,
    [order.id, leg, req.user.sub, courier || null, tracking_no || null, tracking_url || null, new Date(Date.now() + PURGE_DAYS * 86400 * 1000)]
  )).rows[0];
  notifyBuyerShipped(ship.id);
  // release every outstanding hold on the order (both wholesaler + retailer)
  const storeOwner = (await query(`select user_id from enrollments where id=$1`, [order.enrollment_id])).rows.map((r) => r.user_id);
  const suppliers = await supplierUserIds(order.id);
  const released = await releaseOutstanding(order.id, [...new Set([...suppliers, ...storeOwner])]);
  for (const e of released) notify({ user_id: e.user_id, type: "payout", title: `₹${Number(e.amount).toLocaleString("en-IN")} released to your wallet (order shipped).` }).catch(() => {});
  await query(`update orders set status='completed', updated_at=now() where id=$1`, [order.id]);
  res.json({ ok: true, released });
}));

adminRouter.get("/shipments", asyncH(async (req, res) => {
  const { status } = req.query;
  const params = [];
  let sql = `select s.*, o.order_no, o.enrollment_id, u.email as shipped_by_email
               from shipments s join orders o on o.id=s.order_id
               left join users u on u.id=s.shipped_by`;
  if (status) { params.push(status); sql += ` where s.status=$${params.length}`; }
  sql += ` order by s.created_at desc limit 300`;
  res.json({ shipments: (await query(sql, params)).rows });
}));

// Approve a leg -> release that leg's party's held share. Reject -> just mark.
adminRouter.patch("/shipments/:id", asyncH(async (req, res) => {
  const { status, note } = req.body || {};
  if (!["approved", "rejected"].includes(status)) return res.status(400).json({ error: "status must be approved or rejected" });
  const s = (await query(`select * from shipments where id=$1`, [req.params.id])).rows[0];
  if (!s) return res.status(404).json({ error: "Shipment not found" });
  if (s.status === "approved") return res.status(400).json({ error: "Already approved" });

  await query(`update shipments set status=$1, note=$2, reviewed_by=$3, reviewed_at=now() where id=$4`, [status, note || null, req.user.sub, s.id]);

  if (status === "approved") {
    const storeOwner = (await query(`select user_id from enrollments e join orders o on o.enrollment_id=e.id where o.id=$1`, [s.order_id])).rows.map((r) => r.user_id);
    const suppliers = await supplierUserIds(s.order_id);
    // direct-to-customer: one leg fulfils the whole order, so release BOTH the
    // wholesaler(s) and the retailer. retailer_to_customer releases the retailer;
    // wholesaler_to_retailer releases the wholesaler(s).
    const userIds = s.leg === "wholesaler_to_customer" ? [...new Set([...suppliers, ...storeOwner])]
      : s.leg === "retailer_to_customer" ? storeOwner
      : suppliers;
    const released = await releaseOutstanding(s.order_id, userIds);
    for (const e of released) notify({ user_id: e.user_id, type: "payout", title: `₹${Number(e.amount).toLocaleString("en-IN")} released to your wallet (shipment confirmed).` }).catch(() => {});
    return res.json({ ok: true, released });
  }
  // rejected -> notify the submitter to re-upload
  notify({ user_id: s.shipped_by, type: "system", title: `Your shipment proof was rejected${note ? `: ${note}` : ""}. Please re-upload.` }).catch(() => {});
  res.json({ ok: true });
}));

// Photos about to be purged (>= (60 - graceDays) old). Gives admin the URLs to
// download for local backup before the cron deletes them.
adminRouter.get("/shipments/purge-preview", asyncH(async (req, res) => {
  const graceDays = Number(req.query.grace) || 7;
  const cutoff = new Date(Date.now() + graceDays * 86400 * 1000);
  const { rows } = await query(
    `select s.id, s.order_id, o.order_no, s.leg, s.photos, s.purge_after
       from shipments s join orders o on o.id=s.order_id
      where s.purged=false and s.purge_after <= $1 and jsonb_array_length(s.photos) > 0
      order by s.purge_after`, [cutoff]
  );
  const files = [];
  for (const r of rows) for (const p of (r.photos || [])) if (p.url) files.push({ order_no: r.order_no, leg: r.leg, purge_after: r.purge_after, url: p.url });
  res.json({ shipments: rows.length, files });
}));

export { clientRouter as fulfilmentClientRoutes, adminRouter as fulfilmentAdminRoutes };
