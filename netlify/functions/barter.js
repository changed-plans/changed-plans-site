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
 *
 * The token is the credential: no account is needed to haggle. All
 * rules (alternating turns, the five-minute offer life, the face-value
 * cap, the double confirmation, the close when the performance ends)
 * live in _lib/barter.js.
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
      const { negotiation, created: wasCreated } = await barter.createNegotiation(listing, seller);
      return (wasCreated ? created : ok)({
        negotiation_id: negotiation.id,
        status: negotiation.status,
        seller_link: barter.pageLink(negotiation.seller_token),
        buyer_link: barter.pageLink(negotiation.buyer_token),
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
