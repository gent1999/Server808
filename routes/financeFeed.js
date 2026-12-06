import express from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import pool from "../config/db.js";

// ── GET /api/finance/feed?site=cry808 ─────────────────────────────────────────
// Read-only snapshot of one site's finance hub (sources, income, payouts,
// expenses) for the PluggPress finance hub, which mirrors it into its own
// database (ServerPress utils/financeSync.js). PluggPress is the parent
// business, so every Cry808 entry also shows up there, tagged "Cry808".
//
// Machine-to-machine only:
//   - needs FINANCE_FEED_TOKEN (shared secret, >= 32 chars) as a Bearer token;
//     without it configured the route does not exist (404)
//   - refused when the request came in through Cloudflare (the public tunnel):
//     PluggPress reaches it over the private Docker network
//   - only the sites in FINANCE_FEED_SITES (default: cry808) can be read
// Mounted BEFORE the admin-JWT /api/finance router in server.js.

const digest = (s) => createHash("sha256").update(String(s)).digest();
export const tokenMatches = (given, expected) =>
  typeof given === "string" && typeof expected === "string" && expected.length >= 32 &&
  timingSafeEqual(digest(given), digest(expected));

const DATE = (col, as = col) => `to_char(${col}, 'YYYY-MM-DD') AS ${as}`;

export async function readFinanceFeed(db, site) {
  const [sources, entries, payouts, expenses] = await Promise.all([
    db.query(`SELECT id, name, type, default_gross, fee_type, fee_value, payout_threshold, status, notes
              FROM revenue_sources WHERE site = $1 ORDER BY id`, [site]),
    db.query(`SELECT id, ${DATE("date")}, source_id, article_title AS title, article_url AS url, client_name,
                     gross_amount, fee_amount, net_amount, payment_status, payout_status, notes
              FROM revenue_entries WHERE site = $1 ORDER BY id`, [site]),
    db.query(`SELECT id, source_id, amount, ${DATE("date")}, notes
              FROM payouts WHERE site = $1 ORDER BY id`, [site]),
    db.query(`SELECT id, name, category, amount, billing_cycle, vendor, ${DATE("date")}, ${DATE("renewal_date")},
                     payment_status, notes
              FROM expenses WHERE site = $1 ORDER BY id`, [site]),
  ]);
  return {
    site,
    generatedAt: new Date().toISOString(),
    sources: sources.rows,
    entries: entries.rows,
    payouts: payouts.rows,
    expenses: expenses.rows,
  };
}

export function createFinanceFeedRouter({ db = pool, env = process.env } = {}) {
  const router = express.Router();
  router.get("/", async (req, res) => {
    const expected = env.FINANCE_FEED_TOKEN;
    if (!expected || expected.length < 32) return res.status(404).json({ message: "Not found" });
    if (req.get("cf-connecting-ip") || req.get("cf-ray")) return res.status(404).json({ message: "Not found" });
    const given = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (!tokenMatches(given, expected)) return res.status(401).json({ message: "Unauthorized" });

    const allowed = String(env.FINANCE_FEED_SITES || "cry808").split(",").map((s) => s.trim()).filter(Boolean);
    const site = String(req.query.site || "cry808");
    if (!allowed.includes(site)) return res.status(404).json({ message: "Not found" });
    if (!db) return res.status(503).json({ message: "Database not available" });

    try {
      res.set("Cache-Control", "no-store");
      res.json(await readFinanceFeed(db, site));
    } catch (err) {
      console.error("[finance-feed] read failed:", err.message);
      res.status(500).json({ message: "Server error" });
    }
  });
  return router;
}

export default createFinanceFeedRouter();
