'use strict';
/**
 * scheduled-sweep.js — Netlify SCHEDULED function (production only).
 * Runs the reservation-expiry sweep every 5 minutes so a lapsed 15-minute
 * hold releases its listing promptly even when no Stripe event arrives.
 * The logic lives in _lib/sweep.js; the desk can run the same sweep by
 * hand via POST /api/admin/sweep.
 *
 * The same tick also runs the transfer chase (_lib/transfer-chase.js,
 * added 2026-12-27): the one automatic reminder to a seller whose
 * tickets have not arrived a few hours after listing creation. It is
 * gated on listing age inside the chase itself, so the 5-minute
 * cadence costs nothing.
 *
 * The same tick also runs the site stats poll (_lib/site-stats.js,
 * added 2026-12-27): the nightly GoatCounter snapshot behind the
 * Desk's Site activity section. It is gated to once per UTC day
 * inside the poll itself, and is a no-op until the
 * GOATCOUNTER_API_TOKEN environment variable is set, so the
 * 5-minute cadence costs nothing there either.
 *
 * Scheduled functions are invoked by Netlify's scheduler, not by HTTP —
 * there is intentionally no redirect for this file in netlify.toml.
 */
const { sweepExpiredReservations } = require('./_lib/sweep');
const { chaseAwaitingTransfers } = require('./_lib/transfer-chase');
const { pollSiteStats } = require('./_lib/site-stats');
const { alertBuyerMatches } = require('./_lib/buyer-alerts');
const { recoverExpiredHolds } = require('./_lib/hold-recovery');
const { runShowNudges } = require('./_lib/show-nudges');
const { runDraftRecovery } = require('./_lib/draft-recovery');
const referrals = require('./_lib/referrals');
const { runLimitOrders } = require('./_lib/limit-orders');

exports.handler = async () => {
  // Guarded 2026-12-29 (Desk stats repair), the same .catch pattern
  // the later steps already use: a throw in one step is logged in the
  // tick result instead of killing the handler before the remaining
  // steps run. The stats poll spent two days unreached behind this
  // chain; no step may starve the others again.
  const sweep = await sweepExpiredReservations('scheduled-sweep').catch((e) => ({ error: String(e) }));
  const transferChase = await chaseAwaitingTransfers('scheduled-sweep').catch((e) => ({ error: String(e) }));
  const siteStats = await pollSiteStats('scheduled-sweep');
  // Build 26 (2026-12-29): limit orders run BEFORE the alert
  // sweep, so a filled limit order's dedup row is already in
  // buyer_alerts when the alerts are matched.
  const limitOrders = await runLimitOrders(Date.now()).catch((e) => ({ error: String(e) }));
  const buyerAlerts = await alertBuyerMatches('scheduled-sweep');
  const holdRecovery = await recoverExpiredHolds('scheduled-sweep');
  // Builds 13, 18, 24 (2026-12-29): seller show-approach nudges,
  // referral credit settlement, and abandoned sell-draft
  // recovery ride the same tick; each is internally gated and
  // deduped, and none may fail the tick for the others.
  const showNudges = await runShowNudges(Date.now()).catch((e) => ({ error: String(e) }));
  const referralSettle = await referrals.settleReferralCredits(Date.now()).catch((e) => ({ error: String(e) }));
  const draftRecovery = await runDraftRecovery(Date.now()).catch((e) => ({ error: String(e) }));
  const result = { sweep, transfer_chase: transferChase, site_stats: siteStats, buyer_alerts: buyerAlerts, hold_recovery: holdRecovery, show_nudges: showNudges, referral_settle: referralSettle, draft_recovery: draftRecovery, limit_orders: limitOrders };
  console.log('[scheduled-sweep]', JSON.stringify(result)); // log EVERY run — invocation evidence (2026-11-04)
  return { statusCode: 200, body: JSON.stringify(result) };
};

// Netlify scheduled-function declaration (cron, UTC).
exports.config = { schedule: '*/5 * * * *' };
