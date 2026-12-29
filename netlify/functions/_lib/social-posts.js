'use strict';
/**
 * Build 17 (2026-12-29): one social post package per listing when
 * it goes live, for the exchange's own accounts (Threads,
 * Instagram, Facebook Page).
 *
 * Server-side publishing from the site's functions is NOT
 * available: the social connectors live outside the site's
 * runtime and no platform tokens exist in the site's environment.
 * So the automatic half ends at a Desk queue: a row lands in
 * social_posts with the finished caption and the visual reference,
 * and the Desk (admin-queue + admin console) offers one-tap
 * publish routes per platform (Facebook share intent, Threads
 * post intent, caption copy for Instagram). Once per listing
 * (UNIQUE listing_id); never reposted on price drops.
 *
 * Caption rules: factual only, no fee line, no em dashes, price
 * as listed, the listing link.
 */
const db = require('./db');
const { formatEventWhen } = require('./event-time');

function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }

function captionFor(listing) {
  const when = formatEventWhen(listing) || '';
  const qty = Number(listing.qty) > 1 ? `${listing.qty} tickets` : '1 ticket';
  return [
    `Just listed: ${qty} to ${listing.event_name}${when ? ', ' + when : ''}${listing.venue ? ' at ' + listing.venue : ''}.`,
    `${money(listing.price_cents)} each, face value or less. Held and verified before they can be bought.`,
    `https://myplanschanged.com/listing/${listing.id}`,
  ].join('\n');
}

/** Queue the post package for a listing that just went live.
 *  Never throws: a listing going live must not depend on this. */
async function queueSocialPost(listing) {
  try {
    await db.run(
      `INSERT INTO social_posts (id, listing_id, caption, image_note, status, created_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(listing_id) DO NOTHING`,
      db.newId('soc'), listing.id, captionFor(listing),
      `Seat map and listing art: https://myplanschanged.com/app/seatmap.html?id=${listing.id}`,
      'queued', db.now()
    );
    return true;
  } catch { return false; }
}

module.exports = { captionFor, queueSocialPost };
