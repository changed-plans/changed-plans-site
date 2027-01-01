'use strict';
/**
 * hold-recovery.js — the expired-hold recovery email (Build 9,
 * 2026-12-29, Scott's approval): when a buyer's 15-minute checkout
 * hold expires without a completed purchase and the listing is
 * still live, the buyer gets ONE email with a link back to the
 * listing, so an interrupted purchase can be finished. Factual and
 * short; no pressure language.
 *
 * Candidates are found from the audit trail both expiry paths
 * already write: an order now 'cancelled' whose cancel note says
 * the hold expired (the sweep's "Reservation expired" note and the
 * Stripe webhook's "Checkout expired" note), whose hold lapsed
 * within the last day (so the first run never reaches back into
 * history), and whose listing is live again under the marketplace
 * gate with the performance still ahead.
 *
 * ONE EMAIL PER BUYER PER LISTING, EVER: the hold_recovery_emails
 * table carries UNIQUE(buyer_id, listing_id), and a row is written
 * only after the mailer confirms the send, the welcome.js pattern.
 * (Build 2's buyer_alerts log is a different table for a different
 * promise, a wanted-request match; this table is the dedupe record
 * for holds. The two never share a key space.) Rides
 * functions/scheduled-sweep.js on the same 5-minute tick as the
 * reservation sweep itself. Never throws.
 */
const db = require('./db');
const mailer = require('./mailer');
const { eventEndAnchorMs, formatEventWhen } = require('./event-time');

const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const MAX_SENDS_PER_RUN = 25;

function recoverySubject(listing) {
  return `Your hold on ${listing.event_name} tickets ended`;
}

function recoveryText(listing, order) {
  return `Hi there,

Your 15-minute hold on tickets for ${listing.event_name} (${formatEventWhen(listing)}, ${listing.venue}, ${listing.location}) ended without a completed purchase, so the tickets were released.

They are listed again here, while they last:
https://myplanschanged.com/listing/${listing.id}

You can buy them here:
https://myplanschanged.com/app/checkout.html?id=${listing.id}

If you decided against them, no action is needed and you will not hear about this hold again.

Regards,

Scott


Scott Bishop
Founder, MyPlansChanged.com
(978) 490-6650`;
}

async function recoverExpiredHolds(actor = 'hold-recovery') {
  const nowMs = Date.now();
  const out = { checked_at: db.now(), actor, sent_count: 0, sent: [] };
  let candidates = [];
  try {
    const since = new Date(nowMs - LOOKBACK_MS).toISOString();
    candidates = await db.all(
      `SELECT o.*, l.event_name, l.event_date, l.venue, l.location, l.event_state,
              l.status AS listing_status, l.transfer_status AS listing_transfer_status,
              u.email AS buyer_email
         FROM orders o
         JOIN listings l ON l.id = o.listing_id
         JOIN users u ON u.id = o.buyer_id
         JOIN audit_log a ON a.entity = 'order' AND a.entity_id = o.id
          AND a.to_status = 'cancelled' AND a.note LIKE '%expired%'
        WHERE o.status = 'cancelled'
          AND o.reserved_until IS NOT NULL
          AND o.reserved_until >= ?
          AND o.reserved_until < ?
          AND NOT EXISTS (
            SELECT 1 FROM hold_recovery_emails h
             WHERE h.buyer_id = o.buyer_id AND h.listing_id = o.listing_id
          )
        ORDER BY o.reserved_until ASC`,
      since, new Date(nowMs).toISOString()
    );
  } catch (err) {
    console.error('[hold-recovery] candidate read failed:', err);
    return { ...out, error: String((err && err.message) || err) };
  }

  const seenPairs = new Set();
  for (const row of candidates) {
    if (out.sent_count >= MAX_SENDS_PER_RUN) break;
    const pair = `${row.buyer_id}|${row.listing_id}`;
    if (seenPairs.has(pair)) continue;
    seenPairs.add(pair);
    if (!row.buyer_email) continue;
    if (row.listing_status !== 'active' || row.listing_transfer_status !== 'verified') continue;
    const endMs = eventEndAnchorMs(row);
    if (!Number.isFinite(endMs) || endMs <= nowMs) continue;
    // The candidate row is an order row (its id is the ORDER id);
    // the email's links must carry the LISTING id.
    const listing = { ...row, id: row.listing_id };
    let result;
    try {
      result = await mailer.sendMail({
        to: row.buyer_email,
        subject: recoverySubject(listing),
        text: recoveryText(listing, row),
      });
    } catch (err) {
      console.error(`[hold-recovery] send threw for order ${row.id}:`, err);
      continue;
    }
    if (result && result.sent) {
      try {
        await db.run(
          'INSERT INTO hold_recovery_emails (id, buyer_id, listing_id, order_id, email, resend_id, sent_at) VALUES (?,?,?,?,?,?,?)',
          db.newId('hre'), row.buyer_id, row.listing_id, row.id, row.buyer_email, result.id || null, db.now()
        );
      } catch (err) {
        console.error(`[hold-recovery] sent for order ${row.id} but the log write failed:`, err);
      }
      out.sent_count += 1;
      out.sent.push({ order_id: row.id, listing_id: row.listing_id, email: row.buyer_email });
    }
  }
  return out;
}

module.exports = { recoverySubject, recoveryText, recoverExpiredHolds, LOOKBACK_MS, MAX_SENDS_PER_RUN };
