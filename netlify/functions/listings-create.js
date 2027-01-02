'use strict';
/**
 * POST /api/listings — seller intake (requires sign-in).
 *
 * Body: { event_name, event_date, venue, location, category, seats, qty,
 *         face_price, price, restrictions,
 *         pocket_floor?, endgame_floor?, endgame_authorized?,
 *         allow_price_drops?,
 *         delivery_method?, wallet_delivery?, wallet_account_email?,
 *         payout_hold_ack?, seller_postal_address?, hear_about?, utm?,
 *         ticket_free_or_comp?, obstructed_view?, original_allin_price?,
 *         phone?, sms_opt_in?, pricing_choice? }   (prices as dollar strings)
 *
 * delivery_method 'directed_share' (or wallet_delivery
 * 'dcpa_ticket_wallet') selects the Colorado wallet flow described
 * below; everything else is the standard transfer-in flow.
 *
 * Enforces, server-side:
 *  - Code #1: price <= face value (money.validatePriceVsFace + DB CHECK).
 *  - Code #3: restrictions are the seller's declaration, collected at
 *    the go-live step (Step 2; see listings-update.js), stored exactly
 *    as given, and disclosed on the listing verbatim. Create accepts
 *    them absent or empty; empty means the seller declared nothing.
 *  - Code #4: the listing is created in `awaiting_transfer`; it cannot be
 *    bought until the ticket is in our account and an admin verifies it.
 *  - The THREE-NUMBER FLOOR INTAKE (2026-10-31 standard): if the seller
 *    grants staged price-drop authority, the numbers are settled NOW, up
 *    front — pocket floor (required with drop authority), game-morning
 *    endgame floor (required if its use is pre-authorized), and the
 *    pre-authorization itself. Floors may never exceed face value, and
 *    the endgame floor may not exceed the pocket floor. See _lib/pricing.js.
 * Returns transfer instructions for the seller.
 */
const db = require('./_lib/db');
const { created, badRequest, unauthorized, parseBody, serverError } = require('./_lib/http');
const { dollarsToCents, validatePriceVsFace, formatCents, normalizeFeeSplit, minPriceForNetCents, FEE_SPLITS } = require('./_lib/money');
const { partnerGroup, feeSplitDefaultForGroup } = require('./_lib/partner-groups');
const auth = require('./_lib/auth');
const { transitionListing } = require('./_lib/state');
const { normalizeState, rulesForState, priceCeilingCheck } = require('./_lib/state-rules');

/** Channel measurement fields, read from the body or its utm object. */
function utmFields(b) {
  const src = b.utm && typeof b.utm === 'object' ? b.utm : b;
  const pick = (k) => {
    const v = src[k];
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null;
  };
  return {
    utm_source: pick('utm_source'), utm_medium: pick('utm_medium'),
    utm_campaign: pick('utm_campaign'), utm_content: pick('utm_content'),
  };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Where sellers send tickets inside Ticketmaster. Env-overridable; the
// default is the account Changed Plans already uses for concierge escrow.
const TRANSFER_TO = process.env.TRANSFER_TO_EMAIL || 'scott@myplanschanged.com';

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  // Signed-in sellers list their own tickets; the desk may also list on a
  // seller's behalf with its scoped bearer credential (see _lib/auth.js
  // deskUserFromEvent — fan role only, no admin reach).
  const seller = (await auth.userFromEvent(event)) || (await auth.deskUserFromEvent(event));
  if (!seller) return unauthorized('Sign in to list tickets.');
  const b = parseBody(event);
  if (!b) return badRequest('Invalid JSON.');

  // --- Text alert number (opt-in capture, 2026-12-17) ----------------
  // Optional. The seller's mobile number is stored on their account
  // ONLY when sms_opt_in is true in the same request, with the
  // consent timestamp written in the same update, so the record can
  // never hold a number without the consent that admitted it.
  // A number offered without the opt-in is refused outright rather
  // than stored silently; a listing never waits on this field.
  // NOTE: this captures consent only. No SMS is sent from anywhere
  // yet; the sending layer ships separately once the Twilio A2P
  // campaign clears.
  if (b.phone != null && String(b.phone).trim() !== '') {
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
  }

  const required = ['event_name', 'event_date', 'venue', 'location', 'seats'];
  for (const f of required) {
    if (!b[f] || String(b[f]).trim().length < 2) return badRequest(`Missing or too short: ${f}`);
  }
  // Restrictions (Code #3) are NOT required at create: they are the
  // seller's declaration, collected at the go-live step and stored as
  // given (see the INSERT normalization below).
  const qty = parseInt(b.qty, 10);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) return badRequest('Quantity must be 1–20.');

  const faceCents = dollarsToCents(b.face_price);
  const priceCents = dollarsToCents(b.price);
  if (faceCents === null || priceCents === null) return badRequest('Prices must look like 355 or 355.50.');

  // The event's state keys the per-state rules (Colorado's refund duty
  // and all-in pricing today; see _lib/state-rules.js). Explicit field
  // wins; otherwise it is read off the "City, ST" location.
  const eventState = normalizeState(b.event_state, b.location);

  // --- New York free ticket bar (section 25.06) -----------------------
  // It is unlawful to resell or offer to resell a ticket initially
  // offered to the public at no charge. Intake therefore refuses a
  // New York listing when the seller says the ticket was free or
  // complimentary, and when the face value is zero (a ticket offered
  // at no charge has no face value to list against). The refusal runs
  // before the general price checks so a New York seller hears this
  // reason rather than the generic zero-face one; other states keep
  // the general checks unchanged.
  const ticketFreeOrComp = b.ticket_free_or_comp === true ||
    String(b.ticket_free_or_comp).trim().toLowerCase() === 'true' ||
    String(b.ticket_free_or_comp).trim() === '1';
  if (eventState === 'NY' && (ticketFreeOrComp || faceCents === 0)) {
    return badRequest('We cannot list a free or complimentary ticket for a New York event: New York law (Arts and Cultural Affairs Law section 25.06) makes it unlawful to resell a ticket that was first offered to the public at no charge.');
  }

  const cap = validatePriceVsFace(priceCents, faceCents);
  if (!cap.ok) return badRequest(cap.error);

  // --- Three-number floor intake (only relevant with drop authority) ---
  const dropsEnabled = !!b.allow_price_drops;
  const endgameAuthorized = !!b.endgame_authorized;
  let pocketFloorCents = null;
  let endgameFloorCents = null;
  if (b.pocket_floor !== undefined && b.pocket_floor !== null && b.pocket_floor !== '') {
    pocketFloorCents = dollarsToCents(b.pocket_floor);
    if (pocketFloorCents === null) return badRequest('Pocket floor must look like 300 or 300.50.');
  }
  if (b.endgame_floor !== undefined && b.endgame_floor !== null && b.endgame_floor !== '') {
    endgameFloorCents = dollarsToCents(b.endgame_floor);
    if (endgameFloorCents === null) return badRequest('Endgame floor must look like 225 or 225.50.');
  }
  if (pocketFloorCents !== null && pocketFloorCents > faceCents) {
    return badRequest('Your pocket floor cannot exceed face value.');
  }
  if (endgameFloorCents !== null && pocketFloorCents !== null && endgameFloorCents > pocketFloorCents) {
    return badRequest('Your endgame floor cannot be higher than your pocket floor.');
  }
  if (dropsEnabled && pocketFloorCents === null) {
    return badRequest('With price-drop authority on, we need your pocket floor: the least you need to actually pocket per ticket.');
  }
  if (endgameAuthorized && endgameFloorCents === null) {
    return badRequest('Pre-authorizing the endgame needs your endgame floor: your real number on the morning of the event.');
  }

  // --- Fee split (2026-12-05, Scott's design) -------------------------
  // The total fee is always 14%; the seller chooses who pays it:
  // 'standard' (buyer pays all), 'split' (7% each), or 'seller_covers'
  // (seller pays all, the buyer pays the price alone). A listing
  // created under a partner group (partner_group, see
  // _lib/partner-groups.js) starts from the group's default split;
  // the seller's own fee_split choice overrides the group default.
  // An unknown group slug is refused rather than silently dropped:
  // a group name on a listing is a fact, not a decoration.
  let groupSlug = null;
  if (b.partner_group != null && String(b.partner_group).trim() !== '') {
    groupSlug = String(b.partner_group).trim();
    if (!partnerGroup(groupSlug)) {
      return badRequest(`Unknown partner group '${groupSlug}'. Group listings are created under a group pilot the desk has on file.`);
    }
  }
  let feeSplit = feeSplitDefaultForGroup(groupSlug); // null without a group
  if (b.fee_split != null && b.fee_split !== '') {
    feeSplit = normalizeFeeSplit(b.fee_split);
    if (!feeSplit) {
      return badRequest(
        'fee_split must be one of ' + Object.keys(FEE_SPLITS).join(', ') +
        ', or shares that sum to the 14% total fee. The total fee itself does not change.'
      );
    }
  }
  if (!feeSplit) feeSplit = normalizeFeeSplit('standard');
  // A net floor the seller can never reach under their own split
  // (the price that nets the floor would exceed face value) is an
  // intake contradiction: settle it now, not on game morning.
  if (pocketFloorCents !== null && feeSplit.sellerBps > 0 &&
      minPriceForNetCents(pocketFloorCents, feeSplit) > faceCents) {
    return badRequest(
      'With the fee split you chose, no price at or under face value nets your pocket floor: ' +
      'your share of the fee comes out of the price before the floor is measured. ' +
      'Lower the floor, or choose a split where the buyer carries more of the fee.'
    );
  }

  // --- Fee bearer, and the Illinois price ceiling (section 1.5(a)) ----
  // Who carries the fee, recorded on the listing beside the split it
  // is derived from: the seller covers choice (the buyer's share is
  // zero) is the seller bearer; every other split is the buyer
  // bearer. The flag and the split can never disagree, because the
  // flag is computed from the split, here, once.
  const feeBearer = feeSplit.buyerBps === 0 ? 'seller' : 'buyer';
  // Illinois (Route C, _lib/state-rules.js): section 1.5(a) caps the
  // total a buyer pays at the price printed on the ticket. In
  // buyer-fee mode the fee counts inside that total, so the price
  // may not pass face / 1.14, rounded down to the cent, computed
  // with the full fee for every buyer (a first transaction's waiver
  // does not loosen it, because a later buyer pays the fee). In
  // seller-fee mode the buyer pays the price alone, so any price at
  // or under face qualifies and the general check above has already
  // enforced it. The buyer-mode refusal names both ways in, so the
  // seller can choose on the spot.
  const ilCeiling = priceCeilingCheck(
    { event_state: eventState, location: b.location, face_price_cents: faceCents, fee_bearer: feeBearer },
    priceCents);
  if (!ilCeiling.ok) {
    return badRequest(
      `We cannot list these tickets at ${formatCents(priceCents)} for an Illinois event: Illinois law ` +
      '(the Ticket Sale and Resale Act, section 1.5) caps the total a buyer pays at the price printed ' +
      'on the ticket, and when the buyer pays our 14% fee it counts inside that total. At a face value ' +
      `of ${formatCents(faceCents)}, the most we can list these at with the buyer paying the fee is ` +
      `${formatCents(ilCeiling.ceilingCents)} per ticket. Lower your price to that figure or less, or ` +
      'take the fee as a seller fee instead: the buyer then pays your price alone, which is at or ' +
      'under face, and you net 86% of your price.'
    );
  }

  // (eventState was resolved above, before the section 25.06 bar.)

  // --- Original all-in price (District of Columbia, section 28-5506) ---
  // The total the seller originally paid per ticket, all original
  // fees and taxes included. District law requires the exchange to
  // disclose that figure before a resale (section 28-5506(a)) and
  // caps the exchange's fee at 10% of it (section 28-5506(c)), so
  // a District listing cannot be created without it. Collected for
  // every state and kept the same way (it is also the honest base
  // for the section 28-5506(b) price ceiling); required only for
  // the District, on the postal-address pattern below.
  let originalAllInCents = null;
  if (b.original_allin_price != null && String(b.original_allin_price).trim() !== '') {
    originalAllInCents = dollarsToCents(b.original_allin_price);
    if (originalAllInCents === null || originalAllInCents <= 0) {
      return badRequest('The original total you paid per ticket must look like 355 or 355.50.');
    }
  }
  if (eventState === 'DC' && originalAllInCents === null) {
    return badRequest('For a District of Columbia event, we need the total you originally paid for each ticket, including all fees and taxes: District law (D.C. Code section 28-5506) requires us to disclose that original price before a resale, and caps our fee against it.');
  }

  // --- Seller postal address (section 185E records) -------------------
  // Massachusetts licensees keep the names and addresses of sellers.
  // New York keeps the same record set from day one, on the section
  // 185E pattern, against section 25.25's retention of not less than
  // 10 years (gate memo hidden_files/gate-new-york-2026-12-14.md,
  // launch condition 4). The address is collected here at intake,
  // stored on the listing, and snapshotted onto the order at
  // checkout, so the record of the sale carries it. Required for a
  // Massachusetts or New York event; optional elsewhere (a seller
  // elsewhere may still give it, and it is kept the same way).
  let sellerPostalAddress = null;
  if (b.seller_postal_address != null && String(b.seller_postal_address).trim() !== '') {
    sellerPostalAddress = String(b.seller_postal_address).trim().replace(/\s+/g, ' ');
    if (sellerPostalAddress.length > 500) {
      return badRequest('That postal address is too long; give it the way it would appear on an envelope.');
    }
  }
  if (eventState === 'MA' && (!sellerPostalAddress || sellerPostalAddress.length < 8)) {
    return badRequest('For a Massachusetts event, we need your postal address: Massachusetts law (M.G.L. c. 140, section 185E) requires us to keep the names and addresses of sellers in our records.');
  }
  if (eventState === 'NY' && (!sellerPostalAddress || sellerPostalAddress.length < 8)) {
    return badRequest('For a New York event, we need your postal address: we keep the names and addresses of sellers with the record of every New York sale (Arts and Cultural Affairs Law section 25.25).');
  }

  // --- Obstructed view (sections 25.13(3) and 25.30(4)) --------------
  // Where the operator or promoter disclosed an obstructed view, the
  // resale listing must disclose it. The seller answers at intake
  // whether the house sold the seats as obstructed or limited view;
  // the answer is stored on the listing, and a flagged New York
  // listing carries the disclosure on its card and at checkout (see
  // listings-list.js). Only a New York listing is gated on the
  // answer; elsewhere it is optional and recorded the same way.
  // Stored tri-state: 1 yes, 0 no, null not answered.
  let obstructedView = null;
  if (b.obstructed_view !== undefined && b.obstructed_view !== null && b.obstructed_view !== '') {
    const ov = String(b.obstructed_view).trim().toLowerCase();
    if (b.obstructed_view === true || ov === 'true' || ov === '1' || ov === 'yes') {
      obstructedView = 1;
    } else if (b.obstructed_view === false || ov === 'false' || ov === '0' || ov === 'no') {
      obstructedView = 0;
    } else {
      return badRequest('Tell us whether the venue sold these seats as obstructed or limited view: yes or no.');
    }
  }
  if (eventState === 'NY' && obstructedView === null) {
    return badRequest('For a New York event, we need to know whether the venue sold these seats as obstructed or limited view: New York law (Arts and Cultural Affairs Law sections 25.13 and 25.30) requires an obstructed view the house disclosed to be disclosed again on the resale, so the answer is recorded on the listing.');
  }

  // --- Seller source channel (2026-12-13) ------------------------------
  // The Sell form asks how the seller heard about us. The field is
  // optional and never required: the seller door gains no friction.
  // The answer is stored on the listing, where the desk reads it to
  // see which channel brought each seller. A non-empty value is kept
  // as given (trimmed, whitespace-collapsed, capped), so a channel
  // name the form does not list yet never loses data.
  let sourceChannel = null;
  if (b.hear_about != null && String(b.hear_about).trim() !== '') {
    sourceChannel = String(b.hear_about).trim().replace(/\s+/g, ' ').slice(0, 120) || null;
  }

  // --- Pricing guidance choice (2026-12-18, Phase 1) ---------------
  // The Sell form's illustrative calculator records which pricing
  // basis the seller picked: 'face' (list at face value), 'parity'
  // (list at face / 1.14, so the buyer's total under the standard
  // buyer-paid fee matches the face value), or 'own_price' (the
  // seller's own price under face). Stored on the listing so the
  // desk can see the basis the price was set on. Optional at the
  // API so older clients keep working; an unknown value is refused
  // rather than silently dropped, the partner-group pattern.
  let pricingChoice = null;
  if (b.pricing_choice != null && String(b.pricing_choice).trim() !== '') {
    pricingChoice = String(b.pricing_choice).trim();
    if (!['face', 'parity', 'own_price'].includes(pricingChoice)) {
      return badRequest('pricing_choice must be one of face, parity, own_price.');
    }
  }

  // --- Delivery method -------------------------------------------------
  // Standard listings transfer the ticket IN to the exchange before they
  // can be sold (Code #4). Colorado wallet venues (the DCPA Ticket
  // Wallet) cannot transfer at all: the wallet only shares, and a share
  // stays revocable, so those listings run as DIRECTED SHARES instead
  // (see _lib/state-rules.js). A directed share listing captures the
  // wallet delivery up front: the seller's wallet account email, and the
  // seller's acknowledgment that their payout is held until after the
  // performance. The desk still verifies the listing before it goes
  // live; what it verifies is the seller's wallet holding, and the
  // ticket movement itself is verified per order, at buyer acceptance.
  const wantsDirected = b.delivery_method === 'directed_share' || b.wallet_delivery === 'dcpa_ticket_wallet';
  let deliveryMethod = 'transfer_in';
  let walletName = null;
  let walletAccountEmail = null;
  if (wantsDirected) {
    const rules = rulesForState(eventState);
    if (!rules || !rules.directedShare) {
      return badRequest('Directed share delivery is available only for Colorado wallet events in this test.');
    }
    walletAccountEmail = String(b.wallet_account_email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(walletAccountEmail)) {
      return badRequest('For a DCPA Ticket Wallet listing, we need the email address on the DCPA account that holds the tickets, so the desk can check the holding.');
    }
    if (!b.payout_hold_ack) {
      return badRequest('Directed share listings need one acknowledgment: because a wallet share can be taken back until the ticket is used, your payout is held until after the performance. Tick the box so the term is agreed before the listing exists.');
    }
    deliveryMethod = 'directed_share';
    walletName = rules.directedShare.walletName;
  } else if (b.wallet_account_email != null && String(b.wallet_account_email).trim() !== '') {
    // Standard (transfer in) listings: the Sell form asks for the email
    // on the ticket account that holds the tickets, so the desk can
    // match the incoming transfer to this listing. Stored in the same
    // column the directed share flow uses. Optional at the API so older
    // clients keep working; the form requires it.
    walletAccountEmail = String(b.wallet_account_email).trim().toLowerCase();
    if (!EMAIL_RE.test(walletAccountEmail)) {
      return badRequest('That ticket account email does not look like an email address. Check it and try again.');
    }
  }
  const utm = utmFields(b);

  try {
    const id = db.newId('lst');
    const ts = db.now();
    await db.run(
      `INSERT INTO listings (id, seller_id, event_name, event_date, venue, location, category,
         seats, qty, face_price_cents, price_cents, pricing_choice, restrictions, status, transfer_status,
         initial_price_cents, original_allin_cents, pocket_floor_cents, endgame_floor_cents, endgame_authorized,
         price_drops_enabled, event_state, delivery_method, wallet_name, wallet_account_email,
         seller_postal_address, source_channel, obstructed_view,
         fee_split_key, fee_buyer_bps, fee_seller_bps, fee_bearer, partner_group,
         utm_source, utm_medium, utm_campaign, utm_content, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, seller.id, b.event_name.trim(), b.event_date, b.venue.trim(), b.location.trim(),
      (b.category || 'Concerts').trim(), b.seats.trim(), qty, faceCents, priceCents, pricingChoice,
      b.restrictions != null ? String(b.restrictions).trim() : '', 'draft', 'not_transferred',
      priceCents, originalAllInCents, pocketFloorCents, endgameFloorCents, endgameAuthorized ? 1 : 0,
      dropsEnabled ? 1 : 0, eventState, deliveryMethod, walletName, walletAccountEmail,
      sellerPostalAddress, sourceChannel, obstructedView,
      feeSplit.key, feeSplit.buyerBps, feeSplit.sellerBps, feeBearer, groupSlug,
      utm.utm_source, utm.utm_medium, utm.utm_campaign, utm.utm_content, ts, ts
    );
    // The desk's inbound work item (Code #4: nothing is buyable yet).
    // For a directed share this is the desk's wallet-holding check, not a
    // transfer in: the note on the row says which flow the desk is on.
    const transferId = db.newId('trn');
    await db.run(
      `INSERT INTO transfers (id, listing_id, order_id, direction, status, notes, created_at, updated_at)
       VALUES (?,?,NULL,'inbound','requested',?,?,?)`,
      transferId, id,
      deliveryMethod === 'directed_share'
        ? `Directed share (${walletName}): desk checks the seller's wallet holding at intake. No transfer in; delivery is verified per order at buyer acceptance.`
        : null,
      ts, ts
    );
    await transitionListing(id, 'awaiting_transfer', seller.id, 'Listing created; awaiting ticket transfer');

    return created({
      listing_id: id,
      transfer_id: transferId,
      status: 'awaiting_transfer',
      face_value: formatCents(faceCents),
      your_price: formatCents(priceCents),
      pricing: {
        price_drops_enabled: dropsEnabled,
        pocket_floor: pocketFloorCents === null ? null : formatCents(pocketFloorCents),
        endgame_floor: endgameFloorCents === null ? null : formatCents(endgameFloorCents),
        endgame_authorized: endgameAuthorized,
        pricing_choice: pricingChoice,
      },
      delivery_method: deliveryMethod,
      wallet_name: walletName,
      partner_group: groupSlug,
      fee_bearer: feeBearer,
      fee_split: {
        key: feeSplit.key,
        buyer_percent: feeSplit.buyerBps / 100,
        seller_percent: feeSplit.sellerBps / 100,
        summary: feeSplit.sellerBps === 0
          ? 'The buyer pays the 14% fee; you receive 100% of your price.'
          : feeSplit.buyerBps === 0
            ? 'You cover the 14% fee out of your price; the buyer pays your price alone.'
            : `The 14% fee is split: the buyer pays ${feeSplit.buyerBps / 100}% and ${feeSplit.sellerBps / 100}% comes out of your price.`,
      },
      next_step: deliveryMethod === 'directed_share'
        ? `Nothing to transfer now. The desk checks the tickets in your ${walletName} ` +
          `(the account on ${walletAccountEmail}) against this listing, and only then does it go live. ` +
          `When a buyer purchases, we will direct you to share the ticket(s) to that named buyer in the wallet. ` +
          `The buyer's acceptance is the delivery verification, and your payout is released after the performance, ` +
          `as you acknowledged above.`
        : eventState === 'CA'
          ? // California (SF/Oakland test): three platforms carry the
            // shows, Ticketmaster, the BroadwaySF (ATG) account
            // platform, and the Cal Performances claim by name share
            // (Kodo, added 2026-12-04), and the delivery goes to the
            // exchange's account or name on whichever platform issued
            // the ticket. The desk confirms the exact recipient with
            // the seller, then verifies the seats are present in the
            // exchange's account, section, row, and seat matching the
            // listing, before the listing goes live (Code #4; the
            // possession rule is stated in _lib/state-rules.js).
            `Transfer the ${qty} ticket(s) in to the exchange's account on the platform that issued them ` +
            `(Ticketmaster, the BroadwaySF account platform's TRANSFER flow, or the Cal Performances claim ` +
            `by name share), using the recipient name ` +
            `and email the desk confirms with you. Once the desk has verified the seats are present in our ` +
            `account, matching this listing, your listing goes live: nothing can be sold before that ` +
            `(that's our Code, #4).`
          : `Transfer the ${qty} ticket(s) in the Ticketmaster app to ${TRANSFER_TO} ` +
            `(the Changed Plans account). Once we've verified them in our account, your ` +
            `listing goes live — nothing can be sold before that (that's our Code, #4).`,
    });
  } catch (err) { return serverError(err); }
};
