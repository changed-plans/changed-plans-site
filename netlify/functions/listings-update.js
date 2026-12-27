'use strict';
/**
 * PATCH /api/listings — Step 2 settings save (2026-12-27 two-step
 * Sell form). The listing is created by POST with only the fields a
 * listing needs; the optional settings (staged price drops and the
 * three numbers, postal address, how the seller heard about us, and
 * the text-alert number) save onto the listing afterwards, from the
 * confirmation screen, through this handler.
 *
 * Owner-only: the caller must be the signed-in seller who owns the
 * listing (same session resolution as listings-create.js). Only the
 * fields listed below can change here; everything else on the
 * listing is untouched. Validation mirrors listings-create.js: money
 * parses the same way, floors may not exceed face value, the endgame
 * floor may not exceed the pocket floor, drop authority requires a
 * pocket floor, endgame pre-authorization requires an endgame floor,
 * and a pocket floor the listing's own fee split can never net is
 * refused the same way create refuses it. The phone number follows
 * create's rule exactly: stored on the seller's account only with
 * the SMS opt-in in the same request, consent timestamp written in
 * the same update.
 *
 * Body: { listing_id, allow_price_drops?, pocket_floor?,
 *         endgame_floor?, endgame_authorized?,
 *         seller_postal_address?, hear_about?, phone?, sms_opt_in? }
 *         (floors as dollar strings; an empty string clears a floor,
 *         the address, or the source channel)
 */
const db = require('./_lib/db');
const { ok, badRequest, unauthorized, forbidden, notFound, parseBody, serverError } = require('./_lib/http');
const { dollarsToCents, normalizeFeeSplit, minPriceForNetCents, formatCents } = require('./_lib/money');
const auth = require('./_lib/auth');

exports.handler = async (event) => {
  if (event.httpMethod !== 'PATCH') return badRequest('PATCH only.');
  // Signed-in sellers only, resolved exactly as create resolves them.
  const seller = await auth.userFromEvent(event);
  if (!seller) return unauthorized('Sign in to update your listing.');
  const b = parseBody(event);
  if (!b) return badRequest('Invalid JSON.');
  const listingId = b.listing_id || b.id;
  if (!listingId || typeof listingId !== 'string') return badRequest('Missing listing_id.');

  try {
    const listing = await db.get('SELECT * FROM listings WHERE id = ?', listingId);
    if (!listing) return notFound('No such listing.');
    if (listing.seller_id !== seller.id) return forbidden('That listing is not yours.');

    const given = (k) => Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined;

    // --- Text alerts (mirrors create) --------------------------------
    // A number is stored on the account only with the opt-in in the
    // same request; an explicit opt-out without a number records the
    // opt-out time and nothing else.
    if (given('phone') && b.phone != null && String(b.phone).trim() !== '') {
      if (b.sms_opt_in !== true) {
        return badRequest('Text alerts need your OK first: tick the box that says you agree to receive them, or leave the phone number out.');
      }
      const digits = String(b.phone).replace(/\D/g, '');
      const national = (digits.length === 11 && digits.startsWith('1')) ? digits.slice(1) : digits;
      if (national.length !== 10) {
        return badRequest('That phone number does not look right. Use a 10-digit US mobile number.');
      }
      await db.run('UPDATE users SET phone = ?, sms_consent_at = ?, sms_opt_out_at = NULL WHERE id = ?',
        `+1${national}`, db.now(), seller.id);
    } else if (given('sms_opt_in') && b.sms_opt_in === false) {
      await db.run('UPDATE users SET sms_opt_out_at = ? WHERE id = ?', db.now(), seller.id);
    }

    // --- Floors and drop authority (mirrors create, merged with the
    // values already on the listing so a partial save is checked the
    // way the settled whole reads) -----------------------------------
    let pocketFloorCents = listing.pocket_floor_cents;
    if (given('pocket_floor')) {
      if (b.pocket_floor === null || String(b.pocket_floor).trim() === '') {
        pocketFloorCents = null;
      } else {
        pocketFloorCents = dollarsToCents(b.pocket_floor);
        if (pocketFloorCents === null) return badRequest('Pocket floor must look like 300 or 300.50.');
      }
    }
    let endgameFloorCents = listing.endgame_floor_cents;
    if (given('endgame_floor')) {
      if (b.endgame_floor === null || String(b.endgame_floor).trim() === '') {
        endgameFloorCents = null;
      } else {
        endgameFloorCents = dollarsToCents(b.endgame_floor);
        if (endgameFloorCents === null) return badRequest('Endgame floor must look like 225 or 225.50.');
      }
    }
    if (pocketFloorCents !== null && pocketFloorCents > listing.face_price_cents) {
      return badRequest('Your pocket floor cannot exceed face value.');
    }
    if (endgameFloorCents !== null && pocketFloorCents !== null && endgameFloorCents > pocketFloorCents) {
      return badRequest('Your endgame floor cannot be higher than your pocket floor.');
    }
    const dropsEnabled = given('allow_price_drops') ? !!b.allow_price_drops : !!listing.price_drops_enabled;
    const endgameAuthorized = given('endgame_authorized') ? !!b.endgame_authorized : !!listing.endgame_authorized;
    if (dropsEnabled && pocketFloorCents === null) {
      return badRequest('With price-drop authority on, we need your pocket floor: the least you need to actually pocket per ticket.');
    }
    if (endgameAuthorized && endgameFloorCents === null) {
      return badRequest('Pre-authorizing the endgame needs your endgame floor: your real number on the morning of the event.');
    }
    // The listing's own fee split governs the net-floor check, the
    // same contradiction create refuses at intake.
    const feeSplit = normalizeFeeSplit({ buyerBps: listing.fee_buyer_bps, sellerBps: listing.fee_seller_bps });
    if (pocketFloorCents !== null && feeSplit && feeSplit.sellerBps > 0 &&
        minPriceForNetCents(pocketFloorCents, feeSplit) > listing.face_price_cents) {
      return badRequest(
        'With the fee split on this listing, no price at or under face value nets your pocket floor: ' +
        'your share of the fee comes out of the price before the floor is measured. ' +
        'Lower the floor, or choose a split where the buyer carries more of the fee.'
      );
    }

    // --- Postal address (mirrors create) ------------------------------
    let sellerPostalAddress = listing.seller_postal_address;
    if (given('seller_postal_address')) {
      if (b.seller_postal_address == null || String(b.seller_postal_address).trim() === '') {
        sellerPostalAddress = null;
      } else {
        sellerPostalAddress = String(b.seller_postal_address).trim().replace(/\s+/g, ' ');
        if (sellerPostalAddress.length > 500) {
          return badRequest('That postal address is too long; give it the way it would appear on an envelope.');
        }
      }
      if (listing.event_state === 'MA' && (!sellerPostalAddress || sellerPostalAddress.length < 8)) {
        return badRequest('For a Massachusetts event, we need your postal address: Massachusetts law (M.G.L. c. 140, section 185E) requires us to keep the names and addresses of sellers in our records.');
      }
      if (listing.event_state === 'NY' && (!sellerPostalAddress || sellerPostalAddress.length < 8)) {
        return badRequest('For a New York event, we need your postal address: we keep the names and addresses of sellers with the record of every New York sale (Arts and Cultural Affairs Law section 25.25).');
      }
    }

    // --- Source channel (mirrors create) ------------------------------
    let sourceChannel = listing.source_channel;
    if (given('hear_about')) {
      sourceChannel = b.hear_about == null ? null
        : (String(b.hear_about).trim().replace(/\s+/g, ' ').slice(0, 120) || null);
    }

    // --- The update itself: only the Step 2 columns, only when given --
    const sets = [];
    const params = [];
    if (given('allow_price_drops')) { sets.push('price_drops_enabled = ?'); params.push(dropsEnabled ? 1 : 0); }
    if (given('pocket_floor')) { sets.push('pocket_floor_cents = ?'); params.push(pocketFloorCents); }
    if (given('endgame_floor')) { sets.push('endgame_floor_cents = ?'); params.push(endgameFloorCents); }
    if (given('endgame_authorized')) { sets.push('endgame_authorized = ?'); params.push(endgameAuthorized ? 1 : 0); }
    if (given('seller_postal_address')) { sets.push('seller_postal_address = ?'); params.push(sellerPostalAddress); }
    if (given('hear_about')) { sets.push('source_channel = ?'); params.push(sourceChannel); }
    if (sets.length) {
      sets.push('updated_at = ?'); params.push(db.now());
      params.push(listing.id);
      await db.run(`UPDATE listings SET ${sets.join(', ')} WHERE id = ?`, ...params);
    }

    return ok({
      listing_id: listing.id,
      updated: sets.filter((x) => x !== 'updated_at = ?').map((x) => x.split(' ')[0]),
      pricing: {
        price_drops_enabled: dropsEnabled,
        pocket_floor: pocketFloorCents === null ? null : formatCents(pocketFloorCents),
        endgame_floor: endgameFloorCents === null ? null : formatCents(endgameFloorCents),
        endgame_authorized: endgameAuthorized,
      },
    });
  } catch (err) { return serverError(err); }
};
