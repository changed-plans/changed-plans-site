'use strict';
/**
 * Build 24 (2026-12-29): abandoned sell-draft recovery. A
 * "draft" in the two-step Sell flow is a listing whose Step 1
 * was saved (the listing exists) but which has not gone live
 * (still awaiting its transfer) 24 hours later. ONE email to the
 * seller through the site mailer: a resume link and the
 * remaining steps in three short lines.
 *
 * Once per draft (listings.draft_recovery_sent_at, written only
 * after the mailer confirms). Never for a listing whose event
 * date has passed. Rides the scheduled sweep. Its dedupe marker
 * is its own column, and its audience and trigger are distinct
 * from the hold recovery (Build 9, buyers) and the show nudges
 * (Build 13, live listings only), so no seller or buyer can get
 * two of these flows for the same state.
 */
const db = require('./db');
const mailer = require('./mailer');
const { eventStartMs, formatEventWhen } = require('./event-time');

const BASE = 'https://myplanschanged.com';
const DAY = 24 * 3600 * 1000;

function draftText(listing) {
  const when = formatEventWhen(listing) || '';
  return [
    `You started a listing for ${listing.event_name}${when ? ', ' + when : ''} but it has not gone live yet. Your draft is saved.`,
    '',
    'Three steps remain:',
    '1. Add the delivery details for the tickets.',
    '2. Transfer the tickets in, so we can verify them.',
    '3. Go live.',
    '',
    `Pick up where you left off: ${BASE}/app/sell.html`,
  ].join('\n');
}

async function runDraftRecovery(nowMs) {
  const cutoff = new Date(nowMs - DAY).toISOString();
  const rows = await db.all(
    `SELECT l.*, u.email AS seller_email
       FROM listings l JOIN users u ON u.id = l.seller_id
      WHERE l.status = 'awaiting_transfer' AND l.draft_recovery_sent_at IS NULL
        AND l.created_at <= ?`,
    cutoff
  );
  const out = { considered: rows.length, sent: 0, skippedPastEvent: 0 };
  for (const listing of rows) {
    const start = eventStartMs(listing);
    if (Number.isFinite(start) && start <= nowMs) { out.skippedPastEvent += 1; continue; }
    if (!listing.seller_email) continue;
    const r = await mailer.sendMail({
      to: listing.seller_email,
      subject: `Your ${listing.event_name} listing is saved as a draft`,
      text: draftText(listing),
    });
    if (!r.sent) continue;
    await db.run('UPDATE listings SET draft_recovery_sent_at = ? WHERE id = ?', db.now(), listing.id);
    out.sent += 1;
  }
  return out;
}

module.exports = { runDraftRecovery, draftText };
