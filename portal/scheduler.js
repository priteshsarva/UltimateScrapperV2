// Daily billing job. Idempotent — safe to run repeatedly.
//   - issues renewal invoices for active shops nearing expiry
//   - emails a reminder for each unpaid invoice, once per day, until its due date
//   - expires shops whose invoice passed the due date unpaid (plugin then removes
//     their products after the 3-day grace, via the existing expiry flow)
import { query } from "./db.js";
import { generateInvoiceForEnrollment } from "./billing.js";
import { sendReminderEmail, sendMail } from "./mailer.js";
import { sendPaymentReminderEmail } from "./orderEmails.js";
import { notify } from "./notifications.js";
import { reverifyListingsTick, purgeShipmentPhotosTick } from "./wholesaleCron.js";
import { runCatalogueScan } from "./catalogueScan.js";
import { purgeStorefrontImagesTick } from "./storefrontImageCron.js";
import { selloshipTrackTick } from "./selloship.js";
import { notifyBuyerShipped } from "./fulfilmentRoutes.js";

// Hosted storefronts get a 5-day grace after their plan expires: the store stays
// live, but the owner is emailed (up to 3×/day) and gets an in-portal notification.
// Unpaid past the grace window → the store auto-pauses (resolveStore 404s it).
const HOSTED_GRACE_DAYS = 5;

export async function hostedExpiryTick() {
  const overdue = (await query(
    `select e.id, e.slug, e.expiry_date, e.last_reminder_at, u.id as user_id, u.email, u.name,
            (e.expiry_date + interval '${HOSTED_GRACE_DAYS} days') as pause_at
       from enrollments e join users u on u.id = e.user_id
      where e.type = 'hosted' and e.status = 'active'
        and e.expiry_date is not null and e.expiry_date < now()`
  )).rows;

  let reminders = 0, paused = 0, notified = 0;
  for (const s of overdue) {
    const graceEnds = new Date(s.pause_at);
    // past the grace window → pause the store
    if (graceEnds < new Date()) {
      await query(`update enrollments set status='paused' where id=$1`, [s.id]);
      await notify({ user_id: s.user_id, type: "store_paused", title: `"${s.slug}" has been paused`,
        body: `Your storefront was paused after ${HOSTED_GRACE_DAYS} days unpaid past expiry. Renew to bring it back online.` });
      try {
        await sendMail({ to: s.email, subject: `Your storefront ${s.slug} has been paused`,
          text: `Hi ${s.name || ""},\n\nYour storefront "${s.slug}" was paused because the renewal wasn't paid within ${HOSTED_GRACE_DAYS} days of expiry. Renew from your portal to bring it back online.` });
      } catch (e) { console.error("[hosted] pause email:", e.message); }
      paused++;
      continue;
    }

    // in grace → email at most once every 3h (cron runs 3×/day → ~3 emails/day)
    const last = s.last_reminder_at ? new Date(s.last_reminder_at).getTime() : 0;
    if (Date.now() - last >= 3 * 3600 * 1000) {
      try {
        await sendMail({ to: s.email, subject: `Action needed — renew ${s.slug} to keep it live`,
          text: `Hi ${s.name || ""},\n\nYour plan for "${s.slug}" has expired. The store stays live until ${graceEnds.toDateString()}, after which it will pause automatically. Renew now from your portal to avoid interruption.` });
        await query(`update enrollments set last_reminder_at=now() where id=$1`, [s.id]);
        reminders++;
      } catch (e) { console.error("[hosted] reminder email:", e.message); }
    }

    // one in-portal notification per day
    const dup = (await query(
      `select 1 from platform_notifications where user_id=$1 and type='store_expiring' and created_at >= date_trunc('day', now()) limit 1`,
      [s.user_id]
    )).rows[0];
    if (!dup) {
      await notify({ user_id: s.user_id, type: "store_expiring", title: `"${s.slug}" needs renewal`,
        body: `Your plan expired. Renew before ${graceEnds.toDateString()} or the store will pause.` });
      notified++;
    }
  }
  return { reminders, paused, notified };
}

export async function billingTick() {
  // 1) renewal invoices: active shops within 7 days of expiry
  const soon = (await query(
    `select id, expiry_date from enrollments
      where status='active' and plan_id is not null and expiry_date is not null
        and expiry_date <= now() + interval '7 days'`
  )).rows;
  let renewals = 0;
  for (const enr of soon) {
    try { if (await generateInvoiceForEnrollment(enr.id, { periodStart: enr.expiry_date })) renewals++; }
    catch (e) { console.error("[billing] renewal invoice:", e.message); }
  }

  // 2) daily reminders for unpaid invoices, up to the due date
  const unpaid = (await query(
    `select i.*, e.domain, u.email, u.name
       from invoices i
       join enrollments e on e.id = i.enrollment_id
       join users u on u.id = i.user_id
      where i.status in ('created','pending')
        and i.due_date >= now()
        and (i.last_reminder_at is null or i.last_reminder_at < date_trunc('day', now()))`
  )).rows;
  let reminders = 0;
  for (const inv of unpaid) {
    try {
      await sendReminderEmail({ email: inv.email, name: inv.name }, { domain: inv.domain }, inv);
      await query(`update invoices set last_reminder_at=now() where id=$1`, [inv.id]);
      reminders++;
    } catch (e) { console.error("[billing] reminder:", e.message); }
  }

  // 3) expire shops whose invoice passed the due date unpaid
  const expired = await query(
    `update enrollments set status='expired'
      where status in ('approved','active')
        and (expiry_date is null or expiry_date < now())
        and id in (
          select enrollment_id from invoices
           where status in ('created','pending') and due_date < now() and enrollment_id is not null
        )
      returning id`
  );

  return { renewals, reminders, expired: expired.rowCount };
}

// Daily "finish paying your order" reminder for storefront orders left unpaid.
// Once/day per order, for 7 days, on active hosted stores with a buyer email.
function storePayUrl(slug, orderNo) {
  const platform = (process.env.PLATFORM_HOST || "").replace(/^\.+|\.+$/g, "");
  if (platform) return `https://${slug}.${platform}/pay/${encodeURIComponent(orderNo)}`;
  const dev = (process.env.STOREFRONT_DEV_URL || "http://localhost:5175").replace(/\/+$/, "");
  return `${dev}/pay/${encodeURIComponent(orderNo)}?store=${slug}`;
}
export async function unpaidOrderReminderTick() {
  const orders = (await query(
    `select o.*, e.slug, coalesce(s.store_name, e.slug) as store_name,
            s.email as store_email, s.phone as store_phone, s.whatsapp as store_whatsapp
       from orders o
       join enrollments e on e.id = o.enrollment_id
       left join site_settings s on s.enrollment_id = e.id
      where e.type = 'hosted' and e.status = 'active'
        and coalesce(o.payment_status, 'unpaid') = 'unpaid'
        -- only nag when something is actually payable online (prepaid/semicod advance);
        -- a pure-COD order collects at delivery, so no "finish paying" email.
        and coalesce(o.online_amount, o.total) > 0
        and o.status <> 'cancelled'
        and o.buyer_email is not null
        and o.created_at >= now() - interval '7 days'
        and (o.last_pay_reminder_at is null or o.last_pay_reminder_at < date_trunc('day', now()))`
  )).rows;
  let sent = 0;
  for (const o of orders) {
    try {
      const items = (await query(`select * from order_items where order_id=$1`, [o.id])).rows;
      sendPaymentReminderEmail({
        to: o.buyer_email, brand: o.store_name, order: o, items,
        payUrl: storePayUrl(o.slug, o.order_no),
        contact: { email: o.store_email, phone: o.store_phone, whatsapp: o.store_whatsapp },
      });
      await query(`update orders set last_pay_reminder_at=now() where id=$1`, [o.id]);
      sent++;
    } catch (e) { console.error("[unpaid-order] reminder:", e.message); }
  }
  return { sent };
}

// Arm a daily run via node-cron if it's installed (npm install node-cron).
// If not installed, call billingTick() from an external cron hitting
// POST /portal/admin/shops/run-billing-tick instead.
export function startScheduler() {
  // On every server start: refresh categories + brands from the product DBs, and
  // notify the admin about any new brands that still need a mapping. Deferred a
  // few seconds so it doesn't compete with startup.
  setTimeout(() => {
    runCatalogueScan().then((r) => console.log("[scan] startup", r)).catch((e) => console.error("[scan] startup:", e.message));
  }, 4000);

  // Warm the storefront menu/facets cache for live stores a bit after boot, so the
  // first visitor after a (re)deploy doesn't pay the cold recompute. Background.
  setTimeout(() => {
    import("./storeRoutes.js")
      .then((m) => m.warmActiveStores())
      .catch((e) => console.error("[warm] boot:", e.message));
  }, 15000);

  import("node-cron")
    .then((cron) => {
      cron.default.schedule("0 8 * * *", () => {
        billingTick().then((r) => console.log("[billing] tick", r)).catch((e) => console.error("[billing] tick:", e.message));
      });
      // hosted expiry: 3×/day so grace reminders go out ~3 times daily
      cron.default.schedule("0 8,14,20 * * *", () => {
        hostedExpiryTick().then((r) => console.log("[hosted] expiry tick", r)).catch((e) => console.error("[hosted] expiry tick:", e.message));
      });
      // daily catalogue scan: categories + brands from the product DBs
      cron.default.schedule("30 7 * * *", () => {
        runCatalogueScan().then((r) => console.log("[scan] daily", r)).catch((e) => console.error("[scan] daily:", e.message));
      });
      // wholesale: re-verify overdue listings + purge expired shipment photos
      cron.default.schedule("15 8 * * *", () => {
        reverifyListingsTick().then((r) => console.log("[wholesale] reverify", r)).catch((e) => console.error("[wholesale] reverify:", e.message));
        purgeShipmentPhotosTick().then((r) => console.log("[wholesale] purge", r)).catch((e) => console.error("[wholesale] purge:", e.message));
      });
      // storefront unpaid-order reminders: once/day
      cron.default.schedule("0 10 * * *", () => {
        unpaidOrderReminderTick().then((r) => console.log("[unpaid-order] tick", r)).catch((e) => console.error("[unpaid-order] tick:", e.message));
      });
      // Selloship: pull tracking for parcels that now have a courier assigned.
      // Hourly — a buyer asking "where is my order" shouldn't wait a day for the AWB.
      cron.default.schedule("20 * * * *", () => {
        selloshipTrackTick({ onTracking: notifyBuyerShipped }).then((r) => console.log("[selloship] track", r)).catch((e) => console.error("[selloship] track:", e.message));
      });
      // reclaim orphaned storefront images (uploaded but never linked) after 30 days
      cron.default.schedule("45 3 * * *", () => {
        purgeStorefrontImagesTick().then((r) => console.log("[storefront-img] purge", r)).catch((e) => console.error("[storefront-img] purge:", e.message));
      });
      console.log("[billing] daily scheduler armed for 08:00; hosted expiry at 08/14/20; catalogue scan at 07:30; wholesale maintenance at 08:15; Selloship tracking hourly");
    })
    .catch(() => console.warn("[billing] node-cron not installed — trigger billingTick via the admin endpoint or system cron"));
}
