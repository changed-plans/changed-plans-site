'use strict';
/**
 * transfer-chase.js — the one automatic reminder to a seller whose
 * tickets have not arrived (Scott approved the build on 2026-12-27,
 * after two inbound listings, The Outsiders and the Rockefeller
 * skating pair, sat at the requested step with no chase possible:
 * the Desk row did not surface the seller, and nothing reminded
 * them).
 *
 * A listing is chased exactly once, when ALL of these hold:
 *   - the listing is still `awaiting_transfer` and its inbound
 *     transfer is still at the `requested` step (the tickets have
 *     not landed; once the desk marks them received, or the listing
 *     is verified live, the chase can no longer fire);
 *   - the delivery route is transfer-in (directed share listings
 *     ask nothing of the seller at this step — the desk checks the
 *     wallet holding — so they are never chased);
 *   - the listing was created at least CHASE_AFTER_MS ago (4 hours);
 *   - the performance has not started yet (eventStartMs);
 *   - listings.transfer_chase_sent_at is still NULL.
 *
 * The marker is written ONLY after the mailer confirms the send,
 * the welcome.js pattern: a marked listing is never chased a second
 * time, and a failed send leaves the listing eligible for a later
 * sweep. The chase never throws: a mail problem must not break the
 * scheduled sweep it rides.
 *
 * Entry point: functions/scheduled-sweep.js, on the same 5-minute
 * Netlify schedule as the reservation-expiry sweep (declared in
 * netlify.toml). There is deliberately no listing-confirmation email
 * at creation (listings-create sends none), so this reminder is the
 * only mail a new listing produces.
 */
const db = require('./db');
const mailer = require('./mailer');
const { eventStartMs } = require('./event-time');

// The transfer recipient every transfer-in listing points at; the
// same default listings-create uses for its next-step text.
const TRANSFER_TO = process.env.TRANSFER_TO_EMAIL || 'scott@myplanschanged.com';

// How long after creation a missing transfer earns its one reminder.
const CHASE_AFTER_MS = 4 * 60 * 60 * 1000;

function chaseSubject(listing) {
  return `One step left on your ${listing.event_name} listing`;
}

function chaseText(listing) {
  return `Hi there,

Your listing for ${listing.event_name} is in, and one step is left before it can go live: transfer the ${listing.qty} ticket(s) to ${TRANSFER_TO} through your ticketing account.

Once the tickets are verified in our account, your listing goes live and buyers can find it. If you have already sent the transfer, you can ignore this note.

Regards,

Scott


Scott Bishop
Founder, myplanschanged.com
(978) 490-6650`;
}

async function chaseAwaitingTransfers(actor = 'transfer-chase') {
  const nowMs = Date.now();
  const cutoff = new Date(nowMs - CHASE_AFTER_MS).toISOString();
  const candidates = await db.all(
    `SELECT l.*, u.email AS seller_email
       FROM listings l
       JOIN users u ON u.id = l.seller_id
       JOIN transfers t ON t.listing_id = l.id
        AND t.direction = 'inbound' AND t.status = 'requested'
      WHERE l.status = 'awaiting_transfer'
        AND (l.delivery_method IS NULL OR l.delivery_method = 'transfer_in')
        AND l.transfer_chase_sent_at IS NULL
        AND l.created_at <= ?
      ORDER BY l.created_at ASC`,
    cutoff
  );
  const chased = [];
  for (const listing of candidates) {
    const startMs = eventStartMs(listing);
    if (!Number.isFinite(startMs) || startMs <= nowMs) continue; // event started (or date unreadable): no chase
    if (!listing.seller_email) continue;
    let result;
    try {
      result = await mailer.sendMail({
        to: listing.seller_email,
        subject: chaseSubject(listing),
        text: chaseText(listing),
      });
    } catch (err) {
      console.error(`[transfer-chase] send threw for listing ${listing.id}:`, err);
      continue;
    }
    if (result && result.sent) {
      const at = db.now();
      try {
        await db.run('UPDATE listings SET transfer_chase_sent_at = ? WHERE id = ?', at, listing.id);
      } catch (err) {
        // The reminder went out but the marker did not land: log it
        // loudly. A later sweep could re-send to this one seller;
        // that is the lesser failure next to losing the reminder.
        console.error(`[transfer-chase] sent for listing ${listing.id} but the marker write failed:`, err);
      }
      chased.push({ listing_id: listing.id, seller_email: listing.seller_email });
    }
  }
  return { checked_at: db.now(), actor, chased_count: chased.length, chased };
}

module.exports = { TRANSFER_TO, CHASE_AFTER_MS, chaseSubject, chaseText, chaseAwaitingTransfers };
