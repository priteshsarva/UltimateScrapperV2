import "./portal/loadenv.js";
import { exec } from 'child_process';

import express, { json } from "express";
import fs from 'fs';
import path from 'path';
import cors from 'cors';

// --- Chrome temp on the REAL disk, not the 476MB tmpfs /tmp ---------------------
// On the VPS /tmp is a small RAM-backed tmpfs. Chrome writes a fresh profile
// there on every launch; concurrent launches exhausted it and Chrome died with
// "database or disk is full". Point temp at the big root disk instead.
try {
    const bigTmp = path.join(process.cwd(), '.tmp');
    fs.mkdirSync(bigTmp, { recursive: true });
    fs.accessSync(bigTmp, fs.constants.W_OK);
    process.env.TMPDIR = bigTmp;
    console.log(`🧊 TMPDIR -> ${bigTmp} (Chrome profiles off the tmpfs /tmp)`);
} catch (e) {
    console.warn('⚠️ could not set a real-disk TMPDIR, leaving default:', e.message);
}

import productRoutes from './routes/productRoutes.js'
import devRoutes from './routes/devRoutes.js'

import { tenantIdentify } from './middleware/tenantIdentify.js';
import { SITES_REGISTRY } from './config/sites.js';
import { dbManager } from './models/dbManager.js';

import { CLIENT_CONFIGS } from './config/clients.js';

import { executeScraper } from './core/scraperManager.js'
import authRoutes from "./portal/authRoutes.js";
import { adminActsAsStoreOwner } from "./portal/auth.js";
import enrollmentRoutes from "./portal/enrollmentRoutes.js";
import adminRoutes from "./portal/adminRoutes.js";
import sourceRoutes from "./portal/sourceRoutes.js";
import { nextSourceToScrape } from './portal/sources.js';
import { enqueueScrape, scrapeState } from './portal/scrapeQueue.js';
import { refreshStaleInStock } from './core/refreshStale.js';
import { scrapeRequestRoutes, adminScrapeRequestRoutes } from "./portal/scrapeRequestRoutes.js";
import { sourceCategoryRoutes, adminSourceCategoryRoutes } from "./portal/categoryRoutes.js";
import enrollmentSourceRoutes from "./portal/enrollmentSourceRoutes.js";
import adminEnrollmentOverview from "./portal/adminEnrollmentOverview.js";
import statusRoute from "./portal/statusRoute.js";
import { plansRoutes, adminPlansRoutes } from "./portal/plansRoutes.js";
import shopAdminRoutes from "./portal/shopAdminRoutes.js";
import paymentRoutes from "./portal/paymentRoutes.js";
import { startScheduler } from "./portal/scheduler.js";
import { generateInvoiceForEnrollment } from "./portal/billing.js";
import domainVerifyRoutes from "./portal/domainVerifyRoutes.js";
import clientShopRoutes from "./portal/clientShopRoutes.js";
import categoryMapRoutes from "./portal/categoryMapRoutes.js";

import productRefreshRoute from "./portal/productRefreshRoute.js";
import pluginPayRoutes from "./portal/pluginPayRoutes.js";
import { adminSettingsRoutes, publicSettingsRoutes } from "./portal/settingsRoutes.js";
import adminUsersRoutes from "./portal/adminUsersRoute.js";
import dbMaintenanceRoutes from "./portal/dbMaintenanceRoutes.js";
import jdWholesalerRoutes from "./portal/jdWholesalerRoutes.js";
import archiveRoutes from "./portal/archiveRoutes.js";
import { sppSyncLogger } from './spp-sync-logger.js';
import storeRoutes, { gatewayRouter as storeGatewayRouter } from "./portal/storeRoutes.js";
import catalogueRoutes from "./portal/catalogueRoutes.js";
import catalogueProductPage from "./portal/catalogueProductPage.js";
import { searchPublicRoutes, searchAuthRoutes, searchPlanRoutes, searchPlanAdminRoutes } from "./portal/searchRoutes.js";
import adminLogsRoutes from "./portal/adminLogsRoutes.js";
import notificationRoutes from "./portal/notificationRoutes.js";
import brandMapRoutes from "./portal/brandMapRoutes.js";
import { clientRouter as hostedSiteRoutes, adminRouter as adminHostedSiteRoutes } from "./portal/hostedSiteRoutes.js";
import { wholesaleClientRoutes, wholesaleAdminRoutes } from "./portal/wholesaleRoutes.js";
import { wholesaleProductClientRoutes, wholesaleProductAdminRoutes } from "./portal/wholesaleProductRoutes.js";
import uploadRoutes from "./portal/uploadRoutes.js";
import { walletClientRoutes, walletAdminRoutes } from "./portal/walletRoutes.js";
import { fulfilmentClientRoutes, fulfilmentAdminRoutes } from "./portal/fulfilmentRoutes.js";
import { selloshipClientRoutes } from "./portal/selloshipRoutes.js";
import { jdClientRoutes, jdWebhookRoutes } from "./portal/jdwebshipRoutes.js";
import { waInternalRoutes, waAdminRoutes } from "./portal/waRoutes.js";


// const PORT = process.env.PORT || 5000;
const PORT = 3002; // Force port 3002 for production behind Cloudflare


const STATE_FILE = path.join(process.cwd(), 'scraper-state.json');




function gitAutoCommitAndPush() {
    const now = new Date();
    const dateTimeString = now.toISOString().replace('T', ' ').split('.')[0]; // Format: YYYY-MM-DD HH:mm:ss
    const commitMessage = `DB updated on ${dateTimeString}`;

    // Step 1: Add all changes
    exec('git add .', (err) => {
        if (err) {
            console.error('❌ Error adding files', err);
            return;
        }
        console.log('✅ Changes staged.');

        // Step 2: Commit with message
        exec(`git commit -m "${commitMessage}"`, (err) => {
            if (err) {
                if (err.message.includes('nothing to commit')) {
                    console.log('ℹ️ No changes to commit.');
                    return;
                }
                console.error('❌ Error committing:', err);
                return;
            }
            console.log('✅ Changes committed.');

            // Step 4: Push to remote
            exec('git push', (err) => {
                if (err) {
                    console.error('❌ Error pushing to remote:', err);
                    return;
                }
                console.log('✅ Changes pushed to remote repository.');
            });

            // Step 3: Pull before pushing to avoid remote conflicts
            // exec('git pull --rebase', (err, stdout, stderr) => {
            //     if (err) {
            // console.error('❌ Error pulling from remote:', stderr || err);
            //         return;
            //     }
            //     console.log('✅ Pulled latest changes from remote.');
            // });

        });
    });
}

async function runRotator() {
    // Least-recently-scraped ACTIVE source from Supabase.
    // Paused sources are skipped automatically; no positional cursor.
    const source = await nextSourceToScrape();
    if (!source) {
        console.log("🔄 [ROTATOR] No active sources to scrape.");
        return;
    }

    console.log(`\n🔄 [ROTATOR] Scraping: ${source.name || source.id} (${source.search_key})`);

    // Through the shared single-runner queue (serializes with on-demand scrapes).
    // enqueueScrape stamps last_scraped_at on completion, so the next run advances.
    await enqueueScrape(source);

    console.log(`✅ Rotator run complete: ${source.name || source.id}\n`);
}



// --- Self-cleaning Chrome temp -------------------------------------------------
// Chrome writes a profile dir + crashpad data under TMPDIR (.tmp) on every launch
// and only cleans it up on a graceful close — crashes/kills leak them, which is
// why .tmp used to fill and need a manual `rm -rf`. Sweep anything older than 2h
// (an ACTIVE scrape keeps its profile's mtime fresh, so a live crawl is never
// touched). Runs as the server process, so it can delete its own root-owned dirs.
const ONE_HOUR_MS = 60 * 60 * 1000;
const TMP_SWEEP_AGE_MS = 2 * ONE_HOUR_MS;
function sweepTmp() {
    try {
        const dir = process.env.TMPDIR;
        if (!dir || !fs.existsSync(dir)) return;
        const cutoff = Date.now() - TMP_SWEEP_AGE_MS;
        let removed = 0;
        for (const name of fs.readdirSync(dir)) {
            const p = path.join(dir, name);
            try {
                if (fs.statSync(p).mtimeMs < cutoff) {
                    fs.rmSync(p, { recursive: true, force: true });
                    removed++;
                }
            } catch { /* in use or already gone — skip */ }
        }
        if (removed) console.log(`🧹 .tmp sweep: removed ${removed} stale Chrome temp item(s)`);
    } catch (e) {
        console.warn('⚠️ .tmp sweep failed:', e.message);
    }
}

const app = express()
app.use(express.json());// for parsing application/json
app.use(sppSyncLogger());

// Enable CORS for all routes
app.use(cors({
    // origin: 'http://localhost:5173', // Allow requests from this origin
    // origin: ['http://localhost:5173', 'https://your-frontend-domain.com'], // Allow specific origins
    // credentials: true, // Allow credentials (cookies, authorization headers)

    origin: '*', // Allow requests from all origin
    credentials: false,// Allow credentials (cookies, authorization headers)

    // PATCH is load-bearing for the portal SPA (admin pause/resume a storefront,
    // vendor order-status change). Without it the browser blocks those calls at
    // preflight even though the server implements them — curl works, the UI doesn't.
    methods: 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    allowedHeaders: ["Content-Type", "Authorization", "X-Store-Host", "x-enrollment-key", "x-site-domain", "X-Preview-Token", "x-device-id"]
}));

// Admin can manage ANY hosted store (incl. ones transferred to a client). Must stay
// above every /portal router that takes a store id.
app.use("/portal/hosted-sites/:siteId", adminActsAsStoreOwner);
app.use("/internal/wa", waInternalRoutes);                // WhatsApp bot -> backend (x-internal-key)
app.use("/portal/admin/wa", waAdminRoutes);               // admin: bot FAQs, questions, status
app.use("/portal/scrape-requests", scrapeRequestRoutes);
app.use("/portal/admin/scrape-requests", adminScrapeRequestRoutes);
app.use("/portal/admin/sources", sourceRoutes);
app.use("/portal/sources", sourceCategoryRoutes);              // GET /portal/sources/:id/categories
app.use("/portal/admin/sources", adminSourceCategoryRoutes);  // alongside the existing sourceRoutes
app.use("/portal", enrollmentSourceRoutes);
app.use("/portal/admin", adminEnrollmentOverview);
app.use("/portal/plans", plansRoutes);              // clients: active plans for the picker
app.use("/portal/admin/plans", adminPlansRoutes);   // admin: create/edit tiers
app.use("/portal/admin/shops", shopAdminRoutes);
app.use("/portal", paymentRoutes);   // adds /portal/invoices and /portal/pay/callback
app.use("/portal/admin", domainVerifyRoutes)
app.use("/portal", clientShopRoutes);
app.use("/portal", categoryMapRoutes)
app.use("/portal/admin/settings", adminSettingsRoutes);  // SMTP + payment config
app.use("/portal/admin", adminUsersRoutes);              // GET /portal/admin/users
app.use("/portal/admin", adminLogsRoutes);               // GET /portal/admin/logs
app.use("/portal/admin", brandMapRoutes);                // brand-map + /brands (global brand mapping)
app.use("/portal/admin/db", dbMaintenanceRoutes);        // health / repair (admin)
app.use("/portal/admin/jd", jdWholesalerRoutes);         // list/add JD wholesalers as METHOD_D sources
app.use("/portal", archiveRoutes);                       // archive-stale (NO auth, ?confirm=yes)
app.use("/portal", publicSettingsRoutes);                // GET /portal/payment-info (non-secret)
app.use("/store", storeGatewayRouter);                   // public: /store/pay0/callback (before /:slug)
app.use("/store", storeRoutes);                          // public: /store/:slug/* hosted storefronts
app.use("/portal", hostedSiteRoutes);                     // vendor: /portal/hosted-sites...
app.use("/portal", catalogueRoutes);                      // vendor: /portal/catalogue (research)
app.use("/p", catalogueProductPage);                      // PUBLIC: /p/:cat/:id single-product share page
app.use("/search", searchPublicRoutes);                   // PUBLIC landing: /search/catalogue, /quota, /sources
app.use("/search-auth", searchAuthRoutes);                // PUBLIC: mobile OTP send/verify
app.use("/search-plan", searchPlanRoutes);                // client: ₹100/mo search plan (authed)
app.use("/portal/admin", searchPlanAdminRoutes);          // admin: verify search-plan payments
app.use("/portal", notificationRoutes);                   // /portal/notifications
app.use("/portal/admin", adminHostedSiteRoutes);          // admin: /portal/admin/hosted-sites, /orders
app.use("/portal", wholesaleClientRoutes);                // vendor: /portal/wholesale/*, /portal/taxonomy
app.use("/portal/admin", wholesaleAdminRoutes);           // admin: /portal/admin/wholesalers, /taxonomy
app.use("/portal", wholesaleProductClientRoutes);         // vendor: /portal/wholesale/products
app.use("/portal/admin", wholesaleProductAdminRoutes);    // admin: /portal/admin/wholesale-products
app.use("/portal", uploadRoutes);                        // R2 uploads: /portal/wholesale/upload, /portal/upload/status
app.use("/portal", walletClientRoutes);                  // vendor: /portal/wallet, payout
app.use("/portal/admin", walletAdminRoutes);             // admin: /portal/admin/payouts
app.use("/portal", fulfilmentClientRoutes);              // vendor: verify-payment, shipments
app.use("/portal/admin", fulfilmentAdminRoutes);         // admin: verify-payment, shipments approve/release
app.use("/portal", selloshipClientRoutes);                // vendor: Selloship connect + order push
app.use("/portal", jdClientRoutes);                       // vendor: JD Web & Ship connect + order push
app.use("/jd", jdWebhookRoutes);                          // PUBLIC: JD status webhook (per-store token)

startScheduler();
sweepTmp();                         // clean leftovers from the last run on boot
setInterval(sweepTmp, ONE_HOUR_MS); // ...and hourly thereafter
app.options('*', cors()); // Handle preflight requests for all routes

app.get('/', async (req, res) => {
    console.log("working");

    res.set('content-type', 'application/json');
    res.status(200).json({ status: 200, server: "Runnnig" });

});
app.use("/product", productRefreshRoute);            // new, keyed
app.use("/product", pluginPayRoutes);                // keyed: /pay-config, /pay-start

app.use("/product", statusRoute);
// app.use('/product', tenantIdentify, productRoutes);

app.use("/product", tenantIdentify, productRoutes);  // old system + /dev, unchanged

app.get('/updateserver', async (req, res) => {
    try {
        console.log("working");

        const now = new Date();
        const dateTimeString = now.toISOString().replace('T', ' ').split('.')[0];
        const commitMessage = `DB updated on ${dateTimeString}`;

        console.log("🧹 Smart Checkpoint & Backup triggered for ALL databases...");

        // 1. Dynamically find all unique databases
        const databasesToSync = new Set();
        for (const client of Object.values(CLIENT_CONFIGS)) {
            for (const rule of client.access) {
                databasesToSync.add(rule.database);
            }
        }
        const dbList = Array.from(databasesToSync);

        // 2. Perform a SMART merge (Try TRUNCATE first, fallback to PASSIVE if busy)
        for (const dbName of dbList) {
            if (dbManager.connections[dbName]) {
                const db = dbManager.connections[dbName];

                await new Promise((resolve) => {
                    // Try the aggressive TRUNCATE first to shrink WAL to 0 bytes
                    db.run("PRAGMA wal_checkpoint(TRUNCATE);", function (err) {
                        if (err) {
                            console.log(`⚠️ ${dbName} is busy. Falling back to PASSIVE merge...`);
                            // Fallback to passive if the scraper is currently locking it
                            db.run("PRAGMA wal_checkpoint(PASSIVE);", () => resolve());
                        } else {
                            console.log(`✅ ${dbName}.db fully merged and WAL truncated to 0 bytes!`);
                            resolve();
                        }
                    });
                });
            }
        }

        // 3. Respond to the API immediately
        res.status(200).json({ status: 200, message: `Server updating and backing up to Git in the background...` });

        // 4. THE FIX: Give the server's Hard Drive 3 seconds to physically finish writing the files
        console.log("⏳ Waiting 3 seconds for disk I/O to settle before Git commit...");
        await new Promise(resolve => setTimeout(resolve, 3000));

        // 5. Run Git commands
        exec('git add .', (err) => {
            if (err) {
                console.error('❌ Error adding files:', err);
                return;
            }
            console.log('✅ Changes staged.');

            exec(`git commit -m "${commitMessage}"`, (err) => {
                if (err && !err.message.includes('nothing to commit')) {
                    console.error('❌ Error committing:', err);
                    return;
                }

                if (err && err.message.includes('nothing to commit')) {
                    console.log('ℹ️ No changes to commit.');
                } else {
                    console.log('✅ Changes committed.');
                }

                exec('git push', (err) => {
                    if (err) {
                        console.error('❌ Error pushing to remote:', err);
                    } else {
                        console.log('✅ Changes pushed to remote repository.');
                    }
                });
            });
        });

    } catch (error) {
        console.error("❌ Error in updateserver:", error);
        if (!res.headersSent) {
            res.status(500).json({ error: "Update failed", details: error.message });
        }
    }
});

app.get('/devproductupdates', async (req, res) => {
    res.set('content-type', 'application/json');
    // Get the current timestamp
    const timestamp = Date.now();

    // Convert the timestamp to a Date object
    const date = new Date(timestamp);

    // Format the date and time with time zone
    const options = {
        weekday: 'short', // "Fri"
        year: 'numeric', // "2017"
        month: 'short', // "Nov"
        day: 'numeric', // "17"
        hour: '2-digit', // "19"
        minute: '2-digit', // "15"
        second: '2-digit', // "15"
        timeZone: 'Asia/Kolkata', // Time zone for Kolkata
        timeZoneName: 'longOffset', // "GMT+05:30"
    };

    // Format the date and time
    const formattedDate = date.toLocaleString('en-IN', options);
    try {
        gitAutoCommitAndPush();
        res.status(200).json({ status: 200, message: `Scrapping started at: ${formattedDate}` });

        // Flag the batch so the admin "Scrape now" button disables while it runs.
        scrapeState.batchRunning = true;
        try {
            for (const site of SITES_REGISTRY) {
                console.log(site.searchKey);
                // Execute the rotator and this also executeScraper
                await runRotator();
                // await executeScraper(site.searchKey);

            }
            gitAutoCommitAndPush();
        } finally {
            scrapeState.batchRunning = false;
        }

    } catch (error) {
        // The 200 above is already sent (fire-and-forget); the scrape loop runs
        // after it. A failing scrape must NOT try to respond again — that throws
        // ERR_HTTP_HEADERS_SENT and crashes the process. Just log.
        console.error('Error:', error.message);
        if (!res.headersSent) res.status(500).json({ status: 500, message: 'Internal Server Error' });
    }

})

// Live-refresh every IN-STOCK product that hasn't been updated in the last X
// days. Each one is re-scraped through the same live path as /product/refresh-one,
// which flips availability -> 0 on a 404 / dead page. Fire-and-forget like
// /devproductupdates: responds immediately, runs in the background, git-commits
// the DB changes at the end.
//   GET /refreshstale?days=5             -> all category DBs, in-stock, >5 days old
//   GET /refreshstale?days=5&category=watches&limit=200
app.get('/refreshstale', async (req, res) => {
    const days = req.query.days;
    if (days === undefined || !Number.isFinite(parseFloat(days)) || parseFloat(days) < 0) {
        return res.status(400).json({ status: 400, message: "Pass ?days=X — refresh in-stock products not updated in the last X days." });
    }
    if (scrapeState.batchRunning) {
        return res.status(409).json({ status: 409, message: "A scrape batch is already running. Try again once it finishes." });
    }
    const limit = req.query.limit;
    const category = req.query.category || null;
    const cap = Math.max(1, parseInt(limit, 10) || 500);

    res.status(200).json({
        status: 200,
        message: `Live-refreshing in-stock products older than ${parseFloat(days)} day(s)` +
            `${category ? ` in '${category}'` : " across all categories"} (max ${cap}). Running in the background.`,
    });

    // Guard against overlapping with the rotator batch (both write the same DBs).
    scrapeState.batchRunning = true;
    try {
        const summary = await refreshStaleInStock({ days, limit: cap, category, log: (m) => console.log(m) });
        console.log("✅ [refresh-stale] DONE:", JSON.stringify(summary));
        gitAutoCommitAndPush();
    } catch (e) {
        console.error("❌ [refresh-stale] FAILED:", e.message);
    } finally {
        scrapeState.batchRunning = false;
    }
});

app.use('/dev', tenantIdentify, devRoutes)


app.use("/auth", authRoutes);       // /auth/signup, /auth/login, /auth/me
app.use("/portal/admin", adminRoutes);  // mount admin BEFORE the client router
app.use("/portal", enrollmentRoutes);   // /portal/enrollments ...











app.listen(PORT, '0.0.0.0', (err) => {
    if (err) {
        return console.log(err);
    }
    console.log(`Server is running on port ${PORT}`);
});


