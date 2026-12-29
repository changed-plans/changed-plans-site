'use strict';
/**
 * POST /api/listings/batch — Build 23 (2026-12-29): the holder
 * listing flow. A signed-in holder loads several performance
 * dates for the same event and venue in one session and submits
 * them as individual listings sharing one floor set (the pocket
 * floor and the endgame floor from the concierge intake).
 *
 * This is a batch entry front end, not a new listing type: each
 * row is created by the ordinary listings-create handler, so
 * every listing carries the same validation, the same fee
 * split, the same inbound transfer work item, and the same
 * verification gate. Nothing in a batch can go live unverified:
 * listings are born awaiting their transfer and go live only
 * through the desk's verify step, exactly like one-off listings.
 * The rows share a batch_id, and Desk reads the shared floors
 * off each listing (pocket_floor_cents, endgame_floor_cents,
 * batch_id on the admin queue).
 *
 * Body: { event_name, venue, location, category?, face_price,
 *         pocket_floor?, endgame_floor?, endgame_authorized?,
 *         allow_price_drops?, rows: [{ event_date, qty,
 *         section?, row_label?, seat_numbers?, price }] }
 * All prices and floors are per ticket, in dollars, as on the
 * one-off form.
 */
const db = require('./_lib/db');
const auth = require('./_lib/auth');
const create = require('./listings-create');
const { created, badRequest, parseBody, serverError, unauthorized } = require('./_lib/http');

const MAX_ROWS = 12;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const user = await auth.userFromEvent(event);
  if (!user) return unauthorized('Sign in first.');
  const b = parseBody(event);
  if (!b) return badRequest('Invalid JSON.');
  for (const f of ['event_name', 'venue', 'location']) {
    if (!b[f] || String(b[f]).trim().length < 2) return badRequest(`Missing or too short: ${f}`);
  }
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!rows.length || rows.length > MAX_ROWS) return badRequest(`Between 1 and ${MAX_ROWS} dates are required.`);
  try {
    const batchId = db.newId('batch');
    const listingIds = [];
    for (const r of rows) {
      const seats = [r.section, r.row_label ? 'Row ' + r.row_label : '', r.seat_numbers ? 'Seats ' + r.seat_numbers : '']
        .filter(Boolean).join(', ') || 'See listing';
      const rowBody = {
        event_name: b.event_name,
        event_date: r.event_date,
        venue: b.venue,
        location: b.location,
        category: b.category || 'Concerts',
        seats,
        qty: r.qty,
        face_price: b.face_price,
        price: r.price,
        pocket_floor: b.pocket_floor,
        endgame_floor: b.endgame_floor,
        endgame_authorized: !!b.endgame_authorized,
        allow_price_drops: !!b.allow_price_drops,
        delivery_method: b.delivery_method,
        wallet_account_email: b.wallet_account_email,
        utm_source: 'holder-batch',
        utm_medium: 'sell-flow',
      };
      const res = await create.handler({ ...event, httpMethod: 'POST', body: JSON.stringify(rowBody) });
      if (res.statusCode !== 201 && res.statusCode !== 200) {
        const detail = (() => { try { return JSON.parse(res.body).error || ''; } catch { return ''; } })();
        return badRequest(`A date row was refused${detail ? ': ' + detail : ''} Listings already created in this batch stay as drafts: ${listingIds.join(', ') || 'none'}.`);
      }
      const parsed = JSON.parse(res.body);
      listingIds.push(parsed.listing_id);
      await db.run('UPDATE listings SET batch_id = ? WHERE id = ?', batchId, parsed.listing_id);
    }
    return created({ ok: true, batch_id: batchId, listing_ids: listingIds, count: listingIds.length });
  } catch (err) { return serverError(err); }
};
