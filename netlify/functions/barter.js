'use strict';
/**
 * The barter window API (Scott's design, 2026-12-09). One function,
 * routed by netlify.toml:
 *
 *   POST /api/barter                     create a window for a listing
 *                                        (signed-in seller who owns it);
 *                                        returns both private links.
 *   GET  /api/barter/:token              the window's state, from the
 *                                        side the token belongs to.
 *   POST /api/barter/:token/offer        { price_cents } make or
 *                                        counter an offer (whole
 *                                        dollars, face value or less).
 *   POST /api/barter/:token/accept       accept the standing offer
 *                                        (the caller has already
 *                                        confirmed in the page's
 *                                        popup; the offerer still has
 *                                        to confirm before it locks).
 *   POST /api/barter/:token/confirm      { confirm: true|false } the
 *                                        offerer confirms (price
 *                                        locks) or declines (the
 *                                        offer lapses).
 *   POST /api/barter/:token/identify     { email } the buyer leaves an
 *                                        address for notifications.
 *   POST /api/barter/:token/floor        { floor_cents?,
 *                                        endgame_floor_cents? } the
 *                                        seller sets, lowers, raises,
 *                                        or clears their floors (null
 *                                        clears). Seller token only.
 *                                        Create also accepts
 *                                        floor_cents and
 *                                        endgame_floor_cents; absent,
 *                                        the floors default from the
 *                                        listing's intake floors.
 *   POST /api/barter/:token/ceiling      { ceiling_allin_cents?,
 *                                        step_cents?, armed? } the
 *                                        buyer sets their all-in
 *                                        ceiling, auto-counter step,
 *                                        and armed state. Buyer token
 *                                        only. The mandate never
 *                                        appears in a seller-side
 *                                        response.
 *
 * The token is the credential: no account is needed to haggle. All
 * rules (alternating turns, the five-minute offer life, the face-value
 * cap, the double confirmation, the close when the performance ends,
 * the seller floors and their endgame decay) live in _lib/barter.js.
 * The floors never appear in a buyer-side response.
 */
const db = require('./_lib/db');
const { ok, created, badRequest, unauthorized, forbidden, notFound, conflict, parseBody, serverError } = require('./_lib/http');
const auth = require('./_lib/auth');
const barter = require('./_lib/barter');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function loadListing(id) {
  return db.get('SELECT * FROM listings WHERE id = ?', id);
}

exports.handler = async (event) => {
  try {
    const parts = (event.path || '').split('/').filter(Boolean); // ['api','barter', token?, action?]
    const token = parts[2] || null;
    const action = parts[3] || null;

    // ---- create (no token in the path) -------------------------------
    if (!token) {
      if (event.httpMethod !== 'POST') return badRequest('POST only.');
      const seller = await auth.userFromEvent(event);
      if (!seller) return unauthorized('Sign in to open a barter window.');
      const body = parseBody(event);
      if (!body || !body.listing_id) return badRequest('listing_id is required.');
      const listing = await loadListing(body.listing_id);
      if (!listing) return notFound('Listing not found.');
      if (listing.seller_id !== seller.id) return forbidden('This listing belongs to someone else.');
      if (listing.status !== 'active' || listing.transfer_status !== 'verified') {
        return conflict('Only a live, transfer-verified listing can open a barter window.');
      }
      const floorOpt = (key) => {
        if (!Object.prototype.hasOwnProperty.call(body, key)) return undefined;
        const v = body[key];
        if (v !== null && !Number.isInteger(v)) return 'invalid';
        return v;
      };
      const floorCents = floorOpt('floor_cents');
      const endgameFloorCents = floorOpt('endgame_floor_cents');
      if (floorCents === 'invalid' || endgameFloorCents === 'invalid') {
        return badRequest('floor_cents and endgame_floor_cents must be whole dollars, or null.');
      }
      let outcome;
      try {
        outcome = await barter.createNegotiation(listing, seller, { floorCents, endgameFloorCents });
      } catch (err) { return conflict(err.message); }
      const { negotiation, created: wasCreated } = outcome;
      return (wasCreated ? created : ok)({
        negotiation_id: negotiation.id,
        status: negotiation.status,
        seller_link: barter.pageLink(negotiation.seller_token),
        buyer_link: barter.pageLink(negotiation.buyer_token),
        floor_price_cents: negotiation.floor_price_cents,
        endgame_floor_price_cents: negotiation.endgame_floor_price_cents,
      });
    }

    // ---- everything below is token-side ------------------------------
    const found = await barter.byToken(token);
    if (!found) return notFound('This barter window link is not one of ours.');
    const { negotiation, side } = found;
    const listing = await loadListing(negotiation.listing_id);
    if (!listing) return notFound('The listing behind this window is gone.');
    const viewer = await auth.userFromEvent(event);

    if (event.httpMethod === 'GET' && !action) {
      return ok(await barter.view(negotiation, listing, side, viewer));
    }
    if (event.httpMethod !== 'POST') return badRequest('GET or POST only.');
    const body = parseBody(event) || {};

    if (action === 'offer') {
      const price = Number.isInteger(body.price_cents) ? body.price_cents : null;
      if (price === null) return badRequest('price_cents (whole dollars) is required.');
      try {
        const fresh = await barter.makeOffer(negotiation, listing, side, price);
        return ok(await barter.view(fresh, listing, side, viewer));
      } catch (err) { return conflict(err.message); }
    }
    if (action === 'accept') {
      try {
        const fresh = await barter.acceptOffer(negotiation, listing, side);
        return ok(await barter.view(fresh, listing, side, viewer));
      } catch (err) { return conflict(err.message); }
    }
    if (action === 'confirm') {
      if (typeof body.confirm !== 'boolean') return badRequest('confirm (true or false) is required.');
      try {
        const fresh = await barter.confirmAcceptance(negotiation, listing, side, body.confirm);
        return ok(await barter.view(fresh, listing, side, viewer));
      } catch (err) { return conflict(err.message); }
    }
    if (action === 'floor') {
      if (side !== 'seller') return forbidden('Only the seller sets the floor on this window.');
      const changes = {};
      if (Object.prototype.hasOwnProperty.call(body, 'floor_cents')) {
        if (body.floor_cents !== null && !Number.isInteger(body.floor_cents)) {
          return badRequest('floor_cents must be whole dollars, or null to clear it.');
        }
        changes.pocketCents = body.floor_cents;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'endgame_floor_cents')) {
        if (body.endgame_floor_cents !== null && !Number.isInteger(body.endgame_floor_cents)) {
          return badRequest('endgame_floor_cents must be whole dollars, or null to clear it.');
        }
        changes.endgameCents = body.endgame_floor_cents;
      }
      if (!Object.keys(changes).length) {
        return badRequest('Say which floor to change: floor_cents, endgame_floor_cents, or both.');
      }
      try {
        const fresh = await barter.setFloor(negotiation, listing, side, changes);
        return ok(await barter.view(fresh, listing, side, viewer));
      } catch (err) { return conflict(err.message); }
    }
    if (action === 'ceiling') {
      if (side !== 'buyer') return forbidden('Only the buyer sets the ceiling on this window.');
      const changes = {};
      if (Object.prototype.hasOwnProperty.call(body, 'ceiling_allin_cents')) {
        if (body.ceiling_allin_cents !== null && !Number.isInteger(body.ceiling_allin_cents)) {
          return badRequest('ceiling_allin_cents must be a whole number of cents, or null to clear it.');
        }
        changes.ceilingAllInCents = body.ceiling_allin_cents;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'step_cents')) {
        if (!Number.isInteger(body.step_cents)) return badRequest('step_cents must be a whole number of cents.');
        changes.stepCents = body.step_cents;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'armed')) {
        if (typeof body.armed !== 'boolean') return badRequest('armed must be true or false.');
        changes.armed = body.armed;
      }
      if (!Object.keys(changes).length) {
        return badRequest('Say what to change: ceiling_allin_cents, step_cents, or armed.');
      }
      try {
        const fresh = await barter.setCeiling(negotiation, listing, side, changes);
        return ok(await barter.view(fresh, listing, side, viewer));
      } catch (err) { return conflict(err.message); }
    }
    if (action === 'identify') {
      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return badRequest('That email address does not look right.');
      if (side !== 'buyer') return badRequest('Only the buyer side leaves an email here; the seller is already signed in.');
      await db.run('UPDATE negotiations SET buyer_email = ?, updated_at = ? WHERE id = ?',
        email, db.now(), negotiation.id);
      await db.audit('negotiation', negotiation.id, negotiation.status, negotiation.status, 'buyer',
        'Buyer left an email address for offer notifications.');
      const fresh = await db.get('SELECT * FROM negotiations WHERE id = ?', negotiation.id);
      return ok(await barter.view(fresh, listing, side, viewer));
    }
    return notFound('Unknown barter action.');
  } catch (err) { return serverError(err); }
};
