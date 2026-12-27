'use strict';
/**
 * PATCH /api/listings — Step 2 saves (2026-12-27 two-step Sell
 * form). The listing is created by POST with only the fields a
 * listing needs; two kinds of saves land on it afterwards, from the
 * confirmation screen, through this handler:
 *
 *  - The GO-LIVE block: the delivery method and the ticket account
 *    email. Create no longer collects them (an absent delivery
 *    payload at create stores the standard transfer-in defaults and
 *    a null wallet email), so the route is settled here instead,
 *    before the tickets move. The block also carries the
 *    restrictions a buyer must know (moved out of create
 *    2026-12-27): an optional field whose entry is stored exactly
 *    as entered, a blank entry storing an empty value (nothing
 *    declared). Validation mirrors listings-create.js
 *    exactly: the DCPA Ticket Wallet choice maps to directed_share
 *    and is refused for a listing whose state has no directed-share
 *    rules, the wallet route needs the email on the account that
 *    holds the tickets and the payout-hold acknowledgment (create
 *    requires the acknowledgment as a gate and stores no column for
 *    it; the same is true here), and the standard route needs a
 *    plausible ticket account email.
 *  - The optional settings: staged price drops and the three
 *    numbers, postal address, how the seller heard about us, and
 *    the text-alert number.
 *  - The pricing settings (2026-12-27): who pays the fee, and the
 *    parity price. Create now always settles the standard split
 *    (buyer pays) and the price exactly as entered; both choices
 *    moved here, to the step after create. A fee_split change is
 *    validated the way create validates the same choice, including
 *    the Illinois ceiling re-checked against the listing's stored
 *    price and face value under the new split. The parity price is
 *    the one price change this handler can make: the price at which
 *    the buyer's total under the standard buyer-paid fee equals the
 *    face value, computed from the listing's stored face value with
 *    the Sell form's formula (face / 1.14, rounded to the cent). It
 *    presumes the standard split and is refused under any other.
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
 *         seller_postal_address?, hear_about?, phone?, sms_opt_in?,
 *         delivery_method?, wallet_delivery?, wallet_account_email?,
 *         payout_hold_ack?, restrictions?, fee_split?, pricing_parity? }
 *         (floors as dollar strings; an empty string clears a floor,
 *         the address, or the source channel)
 */
const db = require('./_lib/db');
const { ok, badRequest, unauthorized, forbidden, notFound, parseBody, serverError } = require('./_lib/http');
const { dollarsToCents, normalizeFeeSplit, feeSplitForListing, minPriceForNetCents, formatCents, FEE_SPLITS } = require('./_lib/money');
const { rulesForState, priceCeilingCheck } = require('./_lib/state-rules');
const auth = require('./_lib/auth');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Where sellers send tickets inside Ticketmaster; the same default
// listings-create.js uses for its transfer instructions.
const TRANSFER_TO = process.env.TRANSFER_TO_EMAIL || 'scott@myplanschanged.com';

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
    // --- Fee split and the parity price (Step 2 pricing; mirrors
    // create) ------------------------------------------------------
    // Who pays the fee settles at create under the standard choice;
    // the seller can change it here. The change is validated the way
    // create validates the same choice: an unknown split is refused
    // with create's message, and the Illinois ceiling is re-checked
    // below against the listing's stored price and face value under
    // the new split's bearer. The split that governs the rest of
    // this save (the net-floor check included) is the effective one:
    // the new split when one is given, the listing's own otherwise.
    let newFeeSplit = null;
    if (given('fee_split')) {
      newFeeSplit = normalizeFeeSplit(b.fee_split);
      if (!newFeeSplit) {
        return badRequest(
          'fee_split must be one of ' + Object.keys(FEE_SPLITS).join(', ') +
          ', or shares that sum to the 14% total fee. The total fee itself does not change.'
        );
      }
    }
    const effectiveFeeSplit = newFeeSplit || feeSplitForListing(listing);
    // The parity price: the price at which the buyer's total under
    // the standard buyer-paid fee equals the face value, computed
    // from the listing's STORED face value with the Sell form's
    // formula (face / 1.14, rounded to the cent). It presumes the
    // standard split: under any other split the buyer's total is
    // not the price plus the full fee, so the figure has no meaning
    // and the request is refused. This is the only price change
    // this handler can make; no other price arrives here.
    let newPriceCents = listing.price_cents;
    let parityApplied = false;
    if (given('pricing_parity') && b.pricing_parity === true) {
      if (effectiveFeeSplit.key !== 'standard') {
        return badRequest(
          'The parity price goes with the standard fee choice, where the buyer pays the fee: ' +
          'it is the price at which the buyer\'s total, fee included, comes to exactly face value. ' +
          'This listing runs under a different fee choice, so the parity price does not apply. ' +
          'Choose the standard fee choice, or leave your price as it is.'
        );
      }
      newPriceCents = Math.round((listing.face_price_cents * 100) / 114);
      parityApplied = true;
    }
    // Illinois ceiling (section 1.5(a)), re-checked the way create
    // checks it whenever the price or the fee bearer is changing:
    // in buyer-fee mode the fee counts inside the capped buyer
    // total, so the price may not pass face / 1.14; in seller-fee
    // mode the buyer pays the price alone and any price at or under
    // face qualifies. The refusal is create's, word for word.
    if (newFeeSplit || parityApplied) {
      const ceiling = priceCeilingCheck(
        { event_state: listing.event_state, location: listing.location, face_price_cents: listing.face_price_cents, fee_bearer: effectiveFeeSplit.buyerBps === 0 ? 'seller' : 'buyer' },
        newPriceCents);
      if (!ceiling.ok) {
        return badRequest(
          `We cannot list these tickets at ${formatCents(newPriceCents)} for an Illinois event: Illinois law ` +
          '(the Ticket Sale and Resale Act, section 1.5) caps the total a buyer pays at the price printed ' +
          'on the ticket, and when the buyer pays our 14% fee it counts inside that total. At a face value ' +
          `of ${formatCents(listing.face_price_cents)}, the most we can list these at with the buyer paying the fee is ` +
          `${formatCents(ceiling.ceilingCents)} per ticket. Lower your price to that figure or less, or ` +
          'take the fee as a seller fee instead: the buyer then pays your price alone, which is at or ' +
          'under face, and you net 86% of your price.'
        );
      }
    }
    // The effective fee split governs the net-floor check, the same
    // contradiction create refuses at intake.
    if (pocketFloorCents !== null && effectiveFeeSplit.sellerBps > 0 &&
        minPriceForNetCents(pocketFloorCents, effectiveFeeSplit) > listing.face_price_cents) {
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

    // --- Delivery (the go-live block; mirrors create) ----------------
    // Create stores the standard transfer-in defaults when no route
    // was chosen there, so the route is settled here, in Step 2,
    // before the tickets move. The mapping and the refusals are
    // create's: the DCPA Ticket Wallet choice (delivery_method
    // 'directed_share', or wallet_delivery 'dcpa_ticket_wallet')
    // selects the directed share flow and is available only where
    // the listing's state rules carry it; the wallet route needs the
    // email on the account that holds the tickets and the payout-hold
    // acknowledgment (create requires the acknowledgment as a gate
    // and stores no column for it, and neither does this handler);
    // the standard route needs a plausible ticket account email.
    let deliveryResult = null;
    const deliveryGiven = given('delivery_method') || given('wallet_delivery') ||
      given('wallet_account_email') || given('payout_hold_ack');
    if (deliveryGiven) {
      const wantsDirected = b.delivery_method === 'directed_share' || b.wallet_delivery === 'dcpa_ticket_wallet';
      let deliveryMethod = 'transfer_in';
      let walletName = null;
      let walletAccountEmail = null;
      if (wantsDirected) {
        const rules = rulesForState(listing.event_state);
        if (!rules || !rules.directedShare) {
          return badRequest('Directed share delivery is available only for Colorado wallet events in this test.');
        }
        walletAccountEmail = String(b.wallet_account_email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(walletAccountEmail)) {
          return badRequest('For a DCPA Ticket Wallet listing, we need the email address on the DCPA account that holds the tickets, so the desk can check the holding.');
        }
        if (!b.payout_hold_ack) {
          return badRequest('Directed share listings need one acknowledgment: because a wallet share can be taken back until the ticket is used, your payout is held until after the performance. Tick the box so the term is agreed before the listing goes live.');
        }
        deliveryMethod = 'directed_share';
        walletName = rules.directedShare.walletName;
      } else {
        walletAccountEmail = String(b.wallet_account_email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(walletAccountEmail)) {
          return badRequest('That ticket account email does not look like an email address. Check it and try again.');
        }
      }
      deliveryResult = {
        delivery_method: deliveryMethod,
        wallet_name: walletName,
        wallet_account_email: walletAccountEmail,
        // The transfer instructions for the route just saved, in
        // create's wording, so the seller hears at this step what
        // create used to say at intake.
        next_step: deliveryMethod === 'directed_share'
          ? `Nothing to transfer now. The desk checks the tickets in your ${walletName} ` +
            `(the account on ${walletAccountEmail}) against this listing, and only then does it go live. ` +
            `When a buyer purchases, we will direct you to share the ticket(s) to that named buyer in the wallet. ` +
            `The buyer's acceptance is the delivery verification, and your payout is released after the performance, ` +
            `as you acknowledged above.`
          : listing.event_state === 'CA'
            ? `Transfer the ${listing.qty} ticket(s) in to the exchange's account on the platform that issued them ` +
              `(Ticketmaster, the BroadwaySF account platform's TRANSFER flow, or the Cal Performances claim ` +
              `by name share), using the recipient name ` +
              `and email the desk confirms with you. Once the desk has verified the seats are present in our ` +
              `account, matching this listing, your listing goes live: nothing can be sold before that ` +
              `(that's our Code, #4).`
            : `Transfer the ${listing.qty} ticket(s) in the Ticketmaster app to ${TRANSFER_TO} ` +
              `(the Changed Plans account). Once we've verified them in our account, your ` +
              `listing goes live — nothing can be sold before that (that's our Code, #4).`,
      };
    }

    // --- Restrictions (the go-live block; moved out of create,
    // 2026-12-27) ---------------------------------------------------
    // Create no longer collects the restrictions a buyer must know;
    // the go-live block asks for them instead, as an optional field.
    // A save that carries the key stores the entry exactly as
    // entered; a blank entry stores an empty value, which is the
    // record that nothing was declared. A save with no restrictions
    // key at all (the optional-settings save, or a delivery save
    // from an older page) leaves the column untouched. No length or
    // content rule is applied here: the field is the seller's own
    // declaration, taken as given.
    let restrictions = listing.restrictions;
    if (given('restrictions')) {
      restrictions = b.restrictions == null ? '' : String(b.restrictions);
      if (restrictions.trim() === '') restrictions = '';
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
    if (newFeeSplit) {
      sets.push('fee_split_key = ?'); params.push(newFeeSplit.key);
      sets.push('fee_buyer_bps = ?'); params.push(newFeeSplit.buyerBps);
      sets.push('fee_seller_bps = ?'); params.push(newFeeSplit.sellerBps);
      sets.push('fee_bearer = ?'); params.push(newFeeSplit.buyerBps === 0 ? 'seller' : 'buyer');
    }
    if (parityApplied) { sets.push('price_cents = ?'); params.push(newPriceCents); }
    if (deliveryResult) {
      sets.push('delivery_method = ?'); params.push(deliveryResult.delivery_method);
      sets.push('wallet_name = ?'); params.push(deliveryResult.wallet_name);
      sets.push('wallet_account_email = ?'); params.push(deliveryResult.wallet_account_email);
    }
    if (given('restrictions')) { sets.push('restrictions = ?'); params.push(restrictions); }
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
      ...(newFeeSplit ? {
        fee_split: {
          key: newFeeSplit.key,
          buyer_percent: newFeeSplit.buyerBps / 100,
          seller_percent: newFeeSplit.sellerBps / 100,
        },
      } : {}),
      ...(parityApplied ? { price: formatCents(newPriceCents) } : {}),
      ...(deliveryResult ? {
        delivery: {
          delivery_method: deliveryResult.delivery_method,
          wallet_name: deliveryResult.wallet_name,
          wallet_account_email: deliveryResult.wallet_account_email,
        },
        next_step: deliveryResult.next_step,
      } : {}),
    });
  } catch (err) { return serverError(err); }
};
