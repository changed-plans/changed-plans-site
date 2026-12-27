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
 * Scheduled functions are invoked by Netlify's scheduler, not by HTTP —
 * there is intentionally no redirect for this file in netlify.toml.
 */
const { sweepExpiredReservations } = require('./_lib/sweep');
const { chaseAwaitingTransfers } = require('./_lib/transfer-chase');

exports.handler = async () => {
  const sweep = await sweepExpiredReservations('scheduled-sweep');
  const transferChase = await chaseAwaitingTransfers('scheduled-sweep');
  const result = { sweep, transfer_chase: transferChase };
  console.log('[scheduled-sweep]', JSON.stringify(result)); // log EVERY run — invocation evidence (2026-11-04)
  return { statusCode: 200, body: JSON.stringify(result) };
};

// Netlify scheduled-function declaration (cron, UTC).
exports.config = { schedule: '*/5 * * * *' };
