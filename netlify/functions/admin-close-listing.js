'use strict';
/**
 * POST /api/admin/close-listing { listing_id } — take a LIVE listing down:
 * the seller pulled it, the show has passed, or it went live by mistake.
 * Admin-gated. The listing goes to the terminal `withdrawn` state (state
 * machine permits active -> withdrawn), which removes it from the public
 * feed (listings-list returns status='active' only) and from checkout.
 * A listing with ANY order history is refused here: anything that was ever
 * bought keeps its record and is ended through its orders, not withdrawn.
 * Added 2026-12-11: the desk could verify a listing live but had no way to
 * take one down; the Dec 9 Outsiders listing was verified after its show
 * and sat on the Buy page (unbuyable, checkout blocks a finished
 * performance, but publicly listed) with no removal path.
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, notFound, conflict, parseBody, serverError } = require('./_lib/http');
const { transitionListing } = require('./_lib/state');
const auth = require('./_lib/auth');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  const body = parseBody(event);
  if (!body || !body.listing_id) return badRequest('listing_id is required.');
  try {
    const listing = await db.get('SELECT * FROM listings WHERE id = ?', body.listing_id);
    if (!listing) return notFound('Listing not found.');
    if (listing.status !== 'active') {
      return conflict('Only a live (active) listing can be taken down.');
    }
    const order = await db.get('SELECT id FROM orders WHERE listing_id = ? LIMIT 1', listing.id);
    if (order) {
      return conflict('This listing has order history and cannot be withdrawn; end it through its orders.');
    }
    const actor = admin.display_name || admin.email;
    await transitionListing(listing.id, 'withdrawn', actor, 'Taken down from the desk while live');
    return ok({ closed: listing.id });
  } catch (err) { return serverError(err); }
};
