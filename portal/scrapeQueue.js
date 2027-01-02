// Single-runner scrape queue (concurrency 1).
// Shared by the rotator AND the approval-triggered scrape so two scrapes
// never write the same SQLite DB at once (avoids "database is locked").
import PQueue from "p-queue";
import { executeScraper } from "../core/scraperManager.js";
import { markScraped } from "./sources.js";
import { refreshSourceCategoriesFromDB } from "./categories.js";
import { warmAffectedByScrape } from "./storeRoutes.js";

export const scrapeQueue = new PQueue({ concurrency: 1 });

// Shared flag so the admin UI (and the per-source "Scrape now" button) know when the
// big /devproductupdates rotator batch is running. index.js sets it around that loop.
export const scrapeState = { batchRunning: false };

// Enqueue a scrape for a source object (or id). Resolves when it has run.
// Stamps last_scraped_at on completion so the rotator advances naturally —
// this is why both the rotator and on-demand scrapes go through here.
export function enqueueScrape(source) {
  return scrapeQueue.add(async () => {
    const id = typeof source === "string" ? source : source?.id;
    try {
      await executeScraper(source);
    } catch (err) {
      console.error("Queued scrape failed:", id, err.message);
    } finally {
      if (id) {
        await markScraped(id).catch(() => {});
        // per-category product counts in the portal, refreshed after EVERY
        // scrape (used to happen only on the approval path, so rotator passes
        // never updated them)
        await refreshSourceCategoriesFromDB(id).catch(() => {});
        // catalogue/stock changed -> drop + re-warm only the stores using this
        // source (precompute, so the first visitor after a scrape isn't slow)
        await warmAffectedByScrape(id).catch(() => {});
      }
    }
  });
}

export const scrapeQueueDepth = () => scrapeQueue.size + scrapeQueue.pending;
