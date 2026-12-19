'use strict';
/**
 * barter.js: the barter window: a live, per-listing price negotiation
 * between one seller and one buyer (Scott's design, 2026-12-09).
 *
 * Shape of the thing:
 *  - A negotiation belongs to ONE listing and has TWO private links,
 *    one for the seller and one for the buyer. The link token IS the
 *    credential for that side of that one negotiation (a share link,
 *    like a calendar invite): the raw tokens are stored so the other
 *    side's link can be put in notification emails, and lookups go
 *    through their SHA-256 hashes, the magic-token pattern in auth.js.
 *  - Prices are per ticket, whole dollars only, from $0 up to face
 *    value. The face-value cap is enforced here on every write, and
 *    the page's slider tops out at face value, so an above-face price
 *    cannot be built in the window (Code #1).
 *  - The seller's asking price is the standing first offer. Offers
 *    then alternate: only the side that did NOT make the standing
 *    offer may accept it or counter it. An offer lives for five
 *    minutes; if it lapses unaccepted it clears and the turn stays
 *    with the side that was due to answer, so a lapsed offer cannot
 *    simply be re-sent by its maker.
 *  - Accepting is a DOUBLE confirmation (Scott's design): the accepter
 *    confirms in a popup ("You are accepting the offer of $X…"), which
 *    moves the window to confirm_pending; the person who MADE the
 *    offer must then also confirm. Only then is the price locked.
 *    A locked price hands off to the ordinary checkout (see the
 *    negotiation_id branch in checkout-create.js): the buyer pays
 *    through the site at the locked price, money held, and the normal
 *    transfer and payout flow takes it from there.
 *  - When the performance ends, the window closes. There is no sales
 *    cutoff before that (Scott's ruling, 2026-12-09): a listing runs
 *    right up to the show and into it.
 *  - The seller may carry a FLOOR into the window (Scott's ruling,
 *    2026-12-09, added the same day the window first shipped): a
 *    per-ticket price the rules engine will not let the negotiation
 *    cross downward. At creation the floor defaults from the
 *    listing's intake pocket floor (a NET floor, grossed up to a
 *    price by money.js minPriceForNetCents, the same conversion the
 *    price-drop engine uses) unless the seller sets their own. The
 *    seller cannot offer below it and cannot accept a buyer offer
 *    below it; a buyer offer below it is still shown to the seller,
 *    flagged, with Accept refused. The seller may LOWER the floor at
 *    any time (the deliberate give-ground move); RAISING it is
 *    allowed only up to the seller's current mark, and a standing
 *    buyer offer below the new floor is voided when the floor rises
 *    above it. Every change is logged on the record (floor_log) and
 *    in the audit trail. The floor is the seller's secret: it is
 *    never included in the buyer's view of the window, and no error
 *    the buyer can trigger names it or its value.
 *  - The floor DECAYS, on the intake pattern Scott settled on
 *    2026-10-31 for Kat Vierzba's tickets and the price-drop engine
 *    already runs: inside the listing's endgame window (the pricing
 *    engine's own inEndgameWindow: opens endgame_window_hours, by
 *    default 12, before the start and runs to performance end) the
 *    effective floor steps down from the pocket floor to a lower
 *    ENDGAME floor, pre-authorized by the seller. Enforcement always
 *    uses the effective floor at the moment of the write, so when
 *    the endgame point passes mid-negotiation a standing buyer offer
 *    between the two floors becomes acceptable on its own, with no
 *    re-offer. The endgame floor may never sit above the pocket
 *    floor. Neither floor, and not the step-down time either, ever
 *    reaches the buyer's side.
 *  - The buyer may run the mirror image (Scott's ruling, 2026-12-09):
 *    a CEILING in all-in terms (the most they will pay, fee inside
 *    it, converted with money.js quote math) plus an armed
 *    AUTO-COUNTER with a step of $1, $5, or $10. On each seller move
 *    the window counters for the buyer at the lowest of the seller's
 *    mark (all-in), the buyer's previous mark plus the step, and the
 *    ceiling. Arming the mandate is the buyer's pre-authorization,
 *    the mirror of the seller's intake pre-authorization: when the
 *    seller accepts a mandate-generated offer, the price locks on
 *    that acceptance alone, with no second confirmation. Manual
 *    offers keep the double confirmation. The ceiling, the step, and
 *    the armed state never reach the seller's side; to the seller a
 *    mandate offer looks like any other buyer offer.
 *  - A MEET IN THE MIDDLE control (Scott's ruling, 2026-12-09) offers
 *    the side to move the exact midpoint of the two current marks,
 *    computed in the rules layer. On an odd dollar the extra dollar
 *    goes to the side RECEIVING the proposal. A seller whose
 *    midpoint would fall below their effective floor is offered
 *    their floor instead; a buyer whose midpoint passes their armed
 *    ceiling is warned in their own view before the tap submits.
 *    A midpoint offer is a manual offer: ordinary expiry, ordinary
 *    double confirmation.
 *  - The offer clock tightens as the show nears (Scott's ruling,
 *    2026-12-09): five minutes while the start is more than an hour
 *    away, two minutes inside the last hour, one minute once the
 *    performance has started. The lifetime is fixed when the offer
 *    is made; a standing offer is never shortened retroactively.
 *
 * Notifications go through _lib/mailer.js (Resend), the site's existing
 * email path; in stub mode (no RESEND_API_KEY) they log instead of
 * sending, exactly like magic links. The seller is always reachable
 * (a negotiation is created by a signed-in seller). The buyer is
 * reachable by email only once they leave an address on the page;
 * until then the page itself, which polls, is their surface.
 */
const crypto = require('node:crypto');
const db = require('./db');
const mailer = require('./mailer');
const { quoteOrder, feeSplitForListing, formatCents, minPriceForNetCents, firstTransactionWaiverApplies } = require('./money');
const { inEndgameWindow } = require('./pricing');
const { priceCeilingCents } = require('./state-rules');
const { eventStartMs, eventEndAnchorMs, formatEventWhen } = require('./event-time');

const OFFER_TTL_MS = 5 * 60 * 1000;
/** The offer clock tightens as the show nears (Scott's ruling,
 *  2026-12-09): more than OFFER_CLOCK_NEAR_MINUTES before the start
 *  an offer lives OFFER_TTL_FAR_MS; from that point until the start
 *  it lives OFFER_TTL_NEAR_MS; after the start it lives
 *  OFFER_TTL_LIVE_MS. The TTL is fixed at the moment the offer is
 *  made and stored on the offer as its expiry, so a standing offer
 *  keeps the life it was born with across a stage boundary. */
const OFFER_TTL_FAR_MS = 5 * 60 * 1000;
const OFFER_TTL_NEAR_MS = 2 * 60 * 1000;
const OFFER_TTL_LIVE_MS = 60 * 1000;
const OFFER_CLOCK_NEAR_MINUTES = 60;

/** The offer lifetime for an offer made at nowMs on this listing. */
function offerTtlMs(listing, nowMs = Date.now()) {
  const eventMs = eventStartMs(listing);
  if (!Number.isFinite(eventMs)) return OFFER_TTL_FAR_MS;
  const msLeft = eventMs - nowMs;
  if (msLeft > OFFER_CLOCK_NEAR_MINUTES * 60 * 1000) return OFFER_TTL_FAR_MS;
  if (msLeft > 0) return OFFER_TTL_NEAR_MS;
  return OFFER_TTL_LIVE_MS;
}

/** The current offer-clock stage, stated the same way to both sides. */
function offerClock(listing, nowMs = Date.now()) {
  const ttl = offerTtlMs(listing, nowMs);
  const minutes = Math.round(ttl / 60000);
  return {
    ttl_seconds: ttl / 1000,
    stage: ttl === OFFER_TTL_FAR_MS ? 'far' : (ttl === OFFER_TTL_NEAR_MS ? 'near' : 'live'),
    text: `Offers last ${minutes} minute${minutes === 1 ? '' : 's'} now`,
  };
}
/** Stand-in for a performance end time (listings carry only the
 *  start): the window closes this long after the start. Three hours,
 *  matching the sales-close rule in state-rules.js
 *  (salesCloseHoursAfterEventStart: 3), so the window and checkout
 *  agree on when a performance is over. */
const PERFORMANCE_TAIL_MS = 3 * 60 * 60 * 1000;
const SIDES = ['seller', 'buyer'];

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}
function newToken() { return crypto.randomBytes(24).toString('base64url'); }
function otherSide(side) { return side === 'seller' ? 'buyer' : 'seller'; }

function siteOrigin() {
  const base = process.env.APP_BASE_URL || 'http://localhost:8888';
  try { return new URL(base).origin; } catch { return base; }
}
function pageLink(token) { return `${siteOrigin()}/app/haggle.html?t=${token}`; }

/** The negotiation's pocket floor, in per-ticket price cents, or null. */
function floorOf(neg) {
  return neg && neg.floor_price_cents != null ? neg.floor_price_cents : null;
}

/** The negotiation's endgame (decayed) floor, or null when none is set. */
function endgameFloorOf(neg) {
  return neg && neg.endgame_floor_price_cents != null ? neg.endgame_floor_price_cents : null;
}

/**
 * Convert an intake NET floor to the window's PRICE floor. The intake
 * floors are NET floors (the least the seller must pocket per ticket),
 * while every price in the window is a price, so the conversion is
 * money.js minPriceForNetCents under the listing's fee split, the same
 * gross-up the price-drop engine binds on (pricing.js). The result is
 * rounded UP to the next whole dollar, because window prices move in
 * whole dollars and rounding down could net the seller less than the
 * floor they settled at intake. A converted floor above face value
 * would block every price the window allows, so it clamps to face.
 */
function intakeNetToPriceFloor(listing, netCents) {
  if (netCents == null) return null;
  const gross = minPriceForNetCents(netCents, feeSplitForListing(listing));
  const wholeDollars = Math.ceil(gross / 100) * 100;
  if (wholeDollars <= 0) return null;
  return Math.min(wholeDollars, listing.face_price_cents);
}

/**
 * The pocket floor a new window starts with, before the seller says
 * anything: the listing's intake pocket floor, converted to a price.
 * No pocket floor on the listing means no floor in the window.
 */
function defaultFloorForListing(listing) {
  if (!listing) return null;
  return intakeNetToPriceFloor(listing, listing.pocket_floor_cents);
}

/**
 * The endgame floor a new window starts with. It mirrors the pricing
 * engine's gate exactly: the intake endgame floor takes effect only
 * with the seller's intake pre-authorization (endgame_authorized);
 * without it the window starts with no endgame floor, and the seller
 * setting one inside the window is itself the authorization for this
 * negotiation. Converted like the pocket floor, and clamped to the
 * window's pocket floor: an endgame floor never sits above it.
 */
function defaultEndgameFloorForListing(listing, pocketPriceFloor) {
  if (!listing || !listing.endgame_authorized) return null;
  const converted = intakeNetToPriceFloor(listing, listing.endgame_floor_cents);
  if (converted == null || pocketPriceFloor == null) return null;
  return Math.min(converted, pocketPriceFloor);
}

/** When this listing's endgame window opens, in epoch ms (or null). */
function endgameStartsAtMs(listing) {
  const eventMs = eventEndAnchorMs(listing);
  if (!Number.isFinite(eventMs)) return null;
  return eventMs - ((listing.endgame_window_hours || 12) * 3600 * 1000);
}

/**
 * The floor that binds RIGHT NOW: the pocket floor, stepping down to
 * the endgame floor inside the listing's endgame window (the pricing
 * engine's inEndgameWindow, shared so the two systems step down at
 * the same moment). Returns { cents, kind } with kind 'pocket',
 * 'endgame', or null when the window carries no floor at all.
 */
function effectiveFloor(neg, listing, nowMs = Date.now()) {
  const pocket = floorOf(neg);
  if (pocket == null) return { cents: null, kind: null };
  const endgame = endgameFloorOf(neg);
  if (endgame != null && listing && inEndgameWindow(listing, nowMs)) {
    return { cents: endgame, kind: 'endgame' };
  }
  return { cents: pocket, kind: 'pocket' };
}

/** Append one entry to the floor change log kept on the record. */
function floorLogWith(neg, entry) {
  let log = [];
  try { log = neg.floor_log ? JSON.parse(neg.floor_log) : []; } catch { log = []; }
  if (!Array.isArray(log)) log = [];
  log.push(entry);
  return JSON.stringify(log);
}

/** Whole-dollar, in-range price check (Code #1 lives here too). */
function validateOffer(priceCents, faceCents) {
  if (!Number.isInteger(priceCents)) return { ok: false, error: 'Prices in the haggle window move in whole dollars.' };
  if (priceCents % 100 !== 0) return { ok: false, error: 'Prices in the haggle window move in whole dollars.' };
  if (priceCents < 0) return { ok: false, error: 'A price cannot go below $0.' };
  if (priceCents > faceCents) {
    return { ok: false, error: `That is above face value (${formatCents(faceCents)}). Face value or less, never above.` };
  }
  return { ok: true };
}

/**
 * Money figures for one per-ticket price on this negotiation's listing,
 * using the same quote math as checkout (money.js quoteOrder): the
 * buyer's all-in total and the seller's net, fee split included. When
 * the buyer is signed in we know whether their first-transaction
 * waiver applies; for an anonymous buyer both figures are returned
 * and the page shows the fee figure with the waiver stated as a note.
 */
function figuresFor(listing, priceCents, firstTransaction) {
  const split = feeSplitForListing(listing);
  const q = quoteOrder({
    priceCentsPerTicket: priceCents,
    qty: listing.qty,
    firstTransaction: !!firstTransaction,
    feeSplit: split,
  });
  return {
    price_per_ticket_cents: priceCents,
    qty: q.qty,
    price_total_cents: q.priceTotalCents,
    buyer_fee_cents: q.buyerFeeCents,
    seller_fee_cents: q.sellerFeeCents,
    buyer_all_in_cents: q.totalCents,
    seller_net_cents: q.sellerPayoutCents,
    fee_waived: q.feeWaived,
    fee_split: { key: split.key, buyer_bps: split.buyerBps, seller_bps: split.sellerBps },
  };
}

/**
 * The Illinois Route C cap inside the window (815 ILCS 414/1.5(a);
 * _lib/state-rules.js priceCeilingCents): the highest per-ticket
 * price this listing may sell at, in whole dollars, because window
 * prices move in whole dollars. Null for a listing with no state
 * price ceiling. An accepted price at or under it keeps the
 * buyer's total at or under the printed face value, the full fee
 * counted, for every buyer: the cap is computed off face and the
 * full fee, never off a buyer's waiver state or the listing's fee
 * split.
 */
function ilMaxOfferCents(listing) {
  const ceiling = priceCeilingCents(listing);
  if (ceiling === null) return null;
  return Math.floor(ceiling / 100) * 100;
}

/**
 * The largest all-in total a buyer ceiling may be set at on a
 * capped listing: the all-in total at the cap price, computed with
 * the FULL fee (firstTransaction false) whatever the bound
 * buyer's own waiver state, so an armed mandate can never fund an
 * offer above the cap. Null when the listing carries no cap.
 */
function ilCeilingAllInCents(listing) {
  const max = ilMaxOfferCents(listing);
  if (max === null) return null;
  return figuresFor(listing, max, false).buyer_all_in_cents;
}

/**
 * Lazy state settling, run before every read or action: an offer whose
 * five minutes ran out lapses (and any half-finished acceptance with
 * it), and a window whose performance has ended closes. Returns the
 * (possibly updated) negotiation row.
 */
async function settle(neg, listing) {
  const nowMs = Date.now();
  let status = neg.status;
  let offer = neg.current_offer_cents;
  let offerBy = neg.current_offer_by;
  let expires = neg.offer_expires_at;
  let acceptedPrice = neg.accepted_price_cents;
  let acceptedBy = neg.accepted_by;
  let changed = false;

  if ((status === 'open' || status === 'confirm_pending') && expires && Date.parse(expires) <= nowMs && offer != null) {
    offer = null; offerBy = null; expires = null;
    acceptedPrice = null; acceptedBy = null;
    status = 'open';
    changed = true;
    await db.run('UPDATE negotiations SET current_offer_mandate = 0 WHERE id = ?', neg.id);
    await db.audit('negotiation', neg.id, neg.status, 'open', 'barter',
      'Offer lapsed after five minutes without an acceptance; the turn stays with the side that was due to answer.');
  }
  const eventMs = eventEndAnchorMs(listing);
  if ((status === 'open' || status === 'confirm_pending') && Number.isFinite(eventMs) && nowMs >= eventMs + PERFORMANCE_TAIL_MS) {
    // The window closes when the performance has ended, and not one
    // minute before: there is no sales cutoff (Scott's ruling,
    // 2026-12-09), and a buyer may still buy into a show that has
    // started. Listings carry only the performance START, so the
    // window uses a plain three-hour tail as the stand-in for the
    // end of the performance; a real end time on the listing
    // replaces this the moment the data carries one (see the
    // build report).
    status = 'closed';
    changed = true;
    await db.audit('negotiation', neg.id, neg.status, 'closed', 'barter', 'The performance has ended; the window closed.');
  }
  if (changed) {
    await db.run(
      `UPDATE negotiations SET status = ?, current_offer_cents = ?, current_offer_by = ?,
         offer_expires_at = ?, accepted_price_cents = ?, accepted_by = ?, updated_at = ?
       WHERE id = ?`,
      status, offer, offerBy, expires, acceptedPrice, acceptedBy, db.now(), neg.id
    );
    return { ...neg, status, current_offer_cents: offer, current_offer_by: offerBy, offer_expires_at: expires, accepted_price_cents: acceptedPrice, accepted_by: acceptedBy };
  }
  return neg;
}

/**
 * The listing's live window (open, being confirmed, or locked), if
 * one exists. The model carries ONE live window per listing:
 * createNegotiation returns it rather than opening a second, and the
 * buyer-initiated open path answers from it the same way.
 */
async function liveNegotiationForListing(listingId) {
  return db.get(
    "SELECT * FROM negotiations WHERE listing_id = ? AND status IN ('open','confirm_pending','locked') ORDER BY created_at DESC",
    listingId
  );
}

/**
 * Whether a NEW window on this listing would have any room to move:
 * the floor it would start with (the intake defaults, at their
 * effective value right now) sits below the asking price. A floor at
 * or above the ask leaves no room, so no haggle is possible. This is
 * the only floor fact the buy side ever learns, and it is a boolean:
 * the floor itself is computed here and never returned.
 */
function hagglingPossible(listing) {
  if (!listing) return false;
  const pocket = defaultFloorForListing(listing);
  if (pocket == null) return true;
  const endgame = defaultEndgameFloorForListing(listing, pocket);
  const eff = effectiveFloor(
    { floor_price_cents: pocket, endgame_floor_price_cents: endgame }, listing).cents;
  return eff == null || eff < listing.price_cents;
}

/**
 * Open a window for a listing. opts.floorCents and
 * opts.endgameFloorCents decide the floors the window starts with:
 *   undefined  -> the intake defaults (the pocket floor from the
 *                 listing's intake pocket floor; the endgame floor
 *                 from the intake endgame floor, only when the
 *                 intake pre-authorized it);
 *   null or 0  -> that floor is not set;
 *   a price    -> the seller's own value, validated like any price.
 * The endgame floor may not sit above the pocket floor.
 * opts.buyerId binds a known buyer to the window at creation (the
 * buyer-initiated open path, where the buyer is signed in); absent,
 * the buyer binds later by visiting their link, as before.
 * An already-open window for the listing is returned as it stands;
 * the floors on it are the seller's to change through setFloor.
 */
async function createNegotiation(listing, seller, opts = {}) {
  const existing = await liveNegotiationForListing(listing.id);
  if (existing) return { negotiation: existing, created: false };
  let floorCents;
  let floorSource;
  if (opts.floorCents === undefined) {
    floorCents = defaultFloorForListing(listing);
    floorSource = floorCents != null ? 'intake_default' : null;
  } else if (opts.floorCents === null || opts.floorCents === 0) {
    floorCents = null;
    floorSource = null;
  } else {
    const v = validateOffer(opts.floorCents, listing.face_price_cents);
    if (!v.ok) throw new Error(v.error);
    floorCents = opts.floorCents;
    floorSource = 'creation';
  }
  let endgameCents;
  if (opts.endgameFloorCents === undefined) {
    endgameCents = defaultEndgameFloorForListing(listing, floorCents);
  } else if (opts.endgameFloorCents === null || opts.endgameFloorCents === 0) {
    endgameCents = null;
  } else {
    const v = validateOffer(opts.endgameFloorCents, listing.face_price_cents);
    if (!v.ok) throw new Error(v.error);
    endgameCents = opts.endgameFloorCents;
  }
  if (endgameCents != null && floorCents == null) {
    throw new Error('An endgame floor needs a floor above it. Set the floor first, then the endgame floor below it.');
  }
  if (endgameCents != null && endgameCents > floorCents) {
    throw new Error('Your endgame floor cannot sit above your floor. Lower the endgame floor, or raise the floor above it.');
  }
  const sellerToken = newToken();
  const buyerToken = newToken();
  const id = db.newId('neg');
  const ts = db.now();
  const floorLog = floorCents != null
    ? JSON.stringify([{ at: ts, by: 'seller', from_cents: null, to_cents: floorCents, endgame_from_cents: null, endgame_to_cents: endgameCents, source: floorSource }])
    : null;
  await db.run(
    `INSERT INTO negotiations (id, listing_id, seller_id, buyer_id, buyer_email,
       seller_token, buyer_token, seller_token_hash, buyer_token_hash,
       status, asking_price_cents, face_price_cents, qty,
       current_offer_cents, current_offer_by, offer_expires_at, turn_side,
       floor_price_cents, endgame_floor_price_cents, floor_log, seller_mark_cents,
       created_at, updated_at)
     VALUES (?,?,?,?,?, ?,?,?,?, 'open', ?,?,?, ?, 'seller', NULL, 'buyer', ?,?,?,?, ?,?)`,
    id, listing.id, seller.id, opts.buyerId || null, null,
    sellerToken, buyerToken, hashToken(sellerToken), hashToken(buyerToken),
    listing.price_cents, listing.face_price_cents, listing.qty,
    listing.price_cents, floorCents, endgameCents, floorLog, listing.price_cents, ts, ts
  );
  await db.audit('negotiation', id, null, 'open', seller.id,
    `Haggle window opened at the asking price ${formatCents(listing.price_cents)} per ticket.` +
    (floorCents != null ? ` Seller floor set at ${formatCents(floorCents)} per ticket (${floorSource})` : '') +
    (endgameCents != null ? ` with an endgame floor of ${formatCents(endgameCents)} per ticket.` : (floorCents != null ? '.' : '')));
  const row = await db.get('SELECT * FROM negotiations WHERE id = ?', id);
  return { negotiation: row, created: true };
}

/** Resolve a link token to { negotiation, side } or null. */
async function byToken(token) {
  if (!token) return null;
  const h = hashToken(token);
  let row = await db.get('SELECT * FROM negotiations WHERE seller_token_hash = ?', h);
  if (row) return { negotiation: row, side: 'seller' };
  row = await db.get('SELECT * FROM negotiations WHERE buyer_token_hash = ?', h);
  if (row) return { negotiation: row, side: 'buyer' };
  return null;
}

async function makeOffer(neg, listing, side, priceCents, opts = {}) {
  neg = await settle(neg, listing);
  if (neg.status === 'closed') throw new Error('This performance has ended, so the window is closed.');
  if (neg.status !== 'open') throw new Error('An offer is already being confirmed. This window is not open for a new offer right now.');
  const v = validateOffer(priceCents, listing.face_price_cents);
  if (!v.ok) throw new Error(v.error);
  // Illinois Route C (815 ILCS 414/1.5(a)): no offer on an Illinois
  // listing, from either side, may pass the state price ceiling,
  // because an accepted price above it would put the buyer's total
  // over the printed face value. The message is safe for both
  // sides: the ceiling is a fact of Illinois law, not either
  // side's private limit, and it names no floor and no waiver.
  const ilMax = ilMaxOfferCents(listing);
  if (ilMax !== null && priceCents > ilMax) {
    throw new Error(`Illinois law caps the total a buyer pays for these tickets at the price printed on the ticket, our fee included, so the highest price this window can accept is ${formatCents(ilMax)} per ticket.`);
  }
  const mandate = !!(opts && opts.mandate);
  // The seller's floor binds the seller's own mark: the seller cannot
  // offer below the EFFECTIVE floor at this moment (the pocket floor,
  // or the endgame floor once the step-down point has passed). (A
  // BUYER offer below the floor is allowed through: it is shown to
  // the seller, flagged, and only acceptance is refused. This error
  // is seller-facing, so naming the floor is safe.)
  const floor = effectiveFloor(neg, listing).cents;
  if (side === 'seller' && floor != null && priceCents < floor) {
    throw new Error(`That is below your floor of ${formatCents(floor)} per ticket. Lower your floor first if you want to offer there.`);
  }
  if (neg.current_offer_cents != null && neg.current_offer_by === side) {
    throw new Error('Your offer is the one on the table. The other side answers next, or the offer lapses in five minutes.');
  }
  if (neg.current_offer_cents == null && neg.turn_side !== side) {
    throw new Error('The other side makes the next offer.');
  }
  // The offer's lifetime comes from the offer clock stage in force
  // at this moment, and is stored on the offer as its expiry: a
  // standing offer keeps the life it was born with.
  const expires = new Date(Date.now() + offerTtlMs(listing)).toISOString();
  await db.run(
    `UPDATE negotiations SET current_offer_cents = ?, current_offer_by = ?,
       offer_expires_at = ?, turn_side = ?, current_offer_mandate = ?,
       ${side === 'seller' ? 'seller_mark_cents' : 'buyer_mark_cents'} = ?, updated_at = ? WHERE id = ?`,
    priceCents, side, expires, otherSide(side), mandate ? 1 : 0, priceCents, db.now(), neg.id
  );
  await db.audit('negotiation', neg.id, 'open', 'open', side,
    `${side === 'seller' ? 'Seller' : 'Buyer'} offered ${formatCents(priceCents)} per ticket${mandate ? ' (generated by the buyer mandate)' : ''}.`);
  let fresh = await db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
  await notify(fresh, listing, 'offer');
  // A seller move is the trigger for the buyer's armed mandate: one
  // automatic counter per seller move, never a loop of its own.
  if (side === 'seller') {
    fresh = await maybeAutoCounter(fresh, listing);
  }
  return fresh;
}

/**
 * The bound buyer's first-transaction waiver state, when known: the
 * buyer is on their first transaction AND the launch offer's window
 * is still open (money.js firstTransactionWaiverApplies; the offer
 * ends at the start of March 1, 2027, Pacific). quoteOrder applies
 * the same gate again, so the figures agree either way.
 */
async function buyerFirstTransaction(neg) {
  if (!neg.buyer_id) return false;
  const buyer = await db.get('SELECT first_transaction_completed FROM users WHERE id = ?', neg.buyer_id);
  return buyer ? firstTransactionWaiverApplies(!buyer.first_transaction_completed) : false;
}

/**
 * The largest whole-dollar per-ticket price whose all-in total (the
 * buyer's money.js quote for the listing's quantity) stays at or
 * under the given all-in ceiling, or null when even $1 breaks it.
 * This is the conversion at the heart of the buyer mandate: ceilings
 * live in all-in terms, offers live in per-ticket prices.
 */
function maxPriceForAllIn(listing, ceilingAllInCents, firstTransaction) {
  let lo = 0;
  let hi = Math.floor(listing.face_price_cents / 100);
  let best = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const allIn = figuresFor(listing, mid * 100, firstTransaction).buyer_all_in_cents;
    if (allIn <= ceilingAllInCents) { best = mid * 100; lo = mid + 1; } else { hi = mid - 1; }
  }
  return best;
}

/**
 * The buyer's armed mandate answers a seller move, once. The counter
 * lands at the lowest of three all-in figures: the seller's current
 * mark in all-in terms, the buyer's previous mark plus their step,
 * or their ceiling; converted back to a per-ticket price, it is
 * submitted as a mandate offer through the ordinary offer path. It
 * stays silent when the buyer is already ahead (the seller's mark at
 * or below the buyer's mark), when the computed advance is not an
 * advance, or when the ceiling cannot fund even $1 a ticket. A
 * lapsed mandate offer changes nothing here: the mandate stays
 * armed and answers the seller's NEXT move, on its own it never
 * fires twice.
 */
async function maybeAutoCounter(neg, listing) {
  try {
    if (!neg.buyer_auto_armed || neg.buyer_ceiling_allin_cents == null) return neg;
    if (neg.status !== 'open' || neg.current_offer_by !== 'seller' || neg.current_offer_cents == null) return neg;
    const firstTx = await buyerFirstTransaction(neg);
    const sellerPrice = neg.current_offer_cents;
    const prevMark = neg.buyer_mark_cents;
    if (prevMark != null && sellerPrice <= prevMark) return neg; // the buyer is already ahead
    const sellerAllIn = figuresFor(listing, sellerPrice, firstTx).buyer_all_in_cents;
    const prevAllIn = prevMark != null ? figuresFor(listing, prevMark, firstTx).buyer_all_in_cents : 0;
    const step = neg.buyer_step_cents || 500;
    const candidateAllIn = Math.min(sellerAllIn, prevAllIn + step, neg.buyer_ceiling_allin_cents);
    let price = maxPriceForAllIn(listing, candidateAllIn, firstTx);
    if (price == null || price < 100) return neg;
    if (price > sellerPrice) price = sellerPrice;
    if (prevMark != null && price <= prevMark) return neg; // not an advance
    const fresh = await makeOffer(neg, listing, 'buyer', price, { mandate: true });
    if (fresh && fresh.current_offer_by === 'buyer' && fresh.buyer_email) {
      try {
        await mailer.sendMail({
          to: fresh.buyer_email,
          subject: `Your automatic counter offered ${formatCents(price)} per ticket for ${listing.event_name}`,
          text: `Your automatic counter is on. It offered ${formatCents(price)} per ticket for ${listing.event_name}.\n\n` +
            `Watch or answer in the haggle window: ${pageLink(fresh.buyer_token)}\n\n` +
            'If the seller accepts it, the price locks at once under your mandate, with no second confirmation needed from you.',
        });
      } catch (err) { console.error('[barter:auto] buyer notice failed:', err); }
    }
    return fresh;
  } catch (err) {
    // A failed auto-counter must never break the seller's own move;
    // the seller's offer stands and the buyer can answer by hand.
    console.error('[barter:auto] failed:', err);
    return neg;
  }
}

async function acceptOffer(neg, listing, side) {
  neg = await settle(neg, listing);
  if (neg.status === 'closed') throw new Error('This performance has ended, so the window is closed.');
  if (neg.status !== 'open' || neg.current_offer_cents == null) {
    throw new Error('There is no live offer to accept right now.');
  }
  if (neg.current_offer_by === side) throw new Error('You cannot accept your own offer. The other side answers it.');
  // The seller cannot accept a buyer offer below the EFFECTIVE floor
  // at this moment. The offer itself stands and stays visible; only
  // acceptance is refused, and the seller can lower the floor to take
  // it. Because the check runs against the effective floor, a standing
  // offer between the pocket and endgame floors becomes acceptable on
  // its own once the endgame point passes. This error is
  // seller-facing, so naming the floor is safe.
  const floor = effectiveFloor(neg, listing).cents;
  if (side === 'seller' && floor != null && neg.current_offer_cents < floor) {
    throw new Error(`That offer is below your floor of ${formatCents(floor)} per ticket, so it cannot be accepted. Lower your floor if you want to take it.`);
  }
  // MANDATE LOCK: a mandate-generated buyer offer carries the
  // buyer's pre-authorization with it, so the seller's acceptance
  // alone locks the price; there is no second confirmation for the
  // buyer to give. The mandate must still be armed at this moment:
  // a buyer who paused or disarmed after the offer was generated has
  // withdrawn it, and the acceptance then takes the ordinary double
  // confirmation path below. To the seller this acceptance looks
  // exactly like accepting any other buyer offer.
  if (side === 'seller' && neg.current_offer_by === 'buyer' &&
      neg.current_offer_mandate && neg.buyer_auto_armed) {
    const ts = db.now();
    await db.run(
      `UPDATE negotiations SET status = 'locked', accepted_price_cents = ?,
         accepted_by = ?, locked_price_cents = ?, locked_at = ?, updated_at = ? WHERE id = ?`,
      neg.current_offer_cents, side, neg.current_offer_cents, ts, ts, neg.id
    );
    await db.audit('negotiation', neg.id, 'open', 'locked', side,
      `Seller accepted the buyer's mandate offer of ${formatCents(neg.current_offer_cents)} per ticket; the price locked on the acceptance alone under the buyer's armed mandate.`);
    const lockedFresh = await db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
    await notify(lockedFresh, listing, 'locked');
    return lockedFresh;
  }
  await db.run(
    `UPDATE negotiations SET status = 'confirm_pending', accepted_price_cents = ?,
       accepted_by = ?, updated_at = ? WHERE id = ?`,
    neg.current_offer_cents, side, db.now(), neg.id
  );
  await db.audit('negotiation', neg.id, 'open', 'confirm_pending', side,
    `${side === 'seller' ? 'Seller' : 'Buyer'} accepted the offer of ${formatCents(neg.current_offer_cents)} per ticket; waiting for the offerer to confirm.`);
  const fresh = await db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
  await notify(fresh, listing, 'accepted');
  return fresh;
}

async function confirmAcceptance(neg, listing, side, yes) {
  neg = await settle(neg, listing);
  if (neg.status !== 'confirm_pending') throw new Error('There is no accepted offer waiting for your confirmation.');
  if (neg.current_offer_by !== side) throw new Error('Only the person who made the offer can confirm it.');
  if (yes) {
    // Backstop: no path may lock a price below the seller's effective
    // floor. Acceptance already refuses it, and a floor raise voids a
    // standing offer it passes, so this should be unreachable; it
    // stays so the lock can never cross the floor by construction
    // drift. The wording names no floor and no value: the confirmer
    // may be the buyer.
    const floor = effectiveFloor(neg, listing).cents;
    if (floor != null && neg.accepted_price_cents < floor) {
      throw new Error('That price can no longer be locked in. The window has moved on; make a fresh offer.');
    }
    await db.run(
      `UPDATE negotiations SET status = 'locked', locked_price_cents = ?,
         locked_at = ?, updated_at = ? WHERE id = ?`,
      neg.accepted_price_cents, db.now(), db.now(), neg.id
    );
    await db.audit('negotiation', neg.id, 'confirm_pending', 'locked', side,
      `Both sides confirmed. Price locked at ${formatCents(neg.accepted_price_cents)} per ticket.`);
    const fresh = await db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
    await notify(fresh, listing, 'locked');
    return fresh;
  }
  // The offerer will not stand behind their own accepted offer: the
  // offer dies with it, and the side that accepted gets the next move.
  await db.run(
    `UPDATE negotiations SET status = 'open', current_offer_cents = NULL,
       current_offer_by = NULL, offer_expires_at = NULL, accepted_price_cents = NULL,
       accepted_by = NULL, current_offer_mandate = 0, turn_side = ?, updated_at = ? WHERE id = ?`,
    neg.accepted_by, db.now(), neg.id
  );
  await db.audit('negotiation', neg.id, 'confirm_pending', 'open', side,
    'The offerer did not confirm their accepted offer, so the offer lapsed and the other side moves next.');
  const fresh = await db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
  await notify(fresh, listing, 'confirm_declined');
  return fresh;
}

/**
 * Change the seller's floors mid-window (seller side only).
 * `changes` carries one or both of { pocketCents, endgameCents }; a
 * key present means change that floor, and a value of null or 0
 * clears it. Clearing the pocket floor clears the endgame floor with
 * it. The endgame floor may never sit above the pocket floor.
 *
 * LOWERING either floor is always allowed: giving ground is the
 * seller's deliberate move. What the raise rules bind on is the
 * EFFECTIVE floor: raising it is allowed only up to the seller's
 * current mark (their standing offer if they have one, otherwise
 * their asking price), and a standing buyer offer below the new
 * effective floor is voided when the effective floor rises above it:
 * it clears exactly like a lapsed offer, with the turn staying where
 * it was, and the clearing is written to the record. (Raising a floor
 * that is not the effective one, for example the endgame floor before
 * its window opens, voids nothing now; enforcement meets offers at
 * the effective floor of their moment.) Every change appends to
 * floor_log on the record and to the audit trail. Nothing here is
 * ever sent to the buyer.
 */
async function setFloor(neg, listing, side, changes) {
  neg = await settle(neg, listing);
  if (side !== 'seller') throw new Error('Only the seller sets the floor on this window.');
  if (neg.status === 'closed') throw new Error('This performance has ended, so the window is closed.');
  if (neg.status !== 'open' && neg.status !== 'confirm_pending') {
    throw new Error('This window is no longer being negotiated, so its floor cannot change.');
  }
  const has = (k) => changes && Object.prototype.hasOwnProperty.call(changes, k);
  const normalize = (value) => {
    if (value === null || value === 0) return null;
    const v = validateOffer(value, listing.face_price_cents);
    if (!v.ok) throw new Error(v.error);
    return value;
  };
  const oldPocket = floorOf(neg);
  const oldEndgame = endgameFloorOf(neg);
  let newPocket = has('pocketCents') ? normalize(changes.pocketCents) : oldPocket;
  let newEndgame = has('endgameCents') ? normalize(changes.endgameCents) : oldEndgame;
  if (newPocket == null) newEndgame = null;
  if (newEndgame != null && newPocket == null) {
    throw new Error('An endgame floor needs a floor above it. Set the floor first, then the endgame floor below it.');
  }
  if (newEndgame != null && newPocket != null && newEndgame > newPocket) {
    throw new Error(`Your endgame floor cannot sit above your floor of ${formatCents(newPocket)} per ticket. Lower the endgame floor, or raise the floor above it.`);
  }
  if (newPocket === oldPocket && newEndgame === oldEndgame) return neg;

  const oldEffective = effectiveFloor(neg, listing).cents;
  const newEffective = effectiveFloor(
    { ...neg, floor_price_cents: newPocket, endgame_floor_price_cents: newEndgame }, listing).cents;
  const raisingEffective = newEffective != null && (oldEffective == null || newEffective > oldEffective);
  let voidedOfferCents = null;
  if (raisingEffective) {
    const sellerMark = (neg.current_offer_cents != null && neg.current_offer_by === 'seller')
      ? neg.current_offer_cents : neg.asking_price_cents;
    if (newEffective > sellerMark) {
      throw new Error(`You can raise your floor only up to your current mark of ${formatCents(sellerMark)} per ticket.`);
    }
    if (neg.current_offer_cents != null && neg.current_offer_by === 'buyer' && neg.current_offer_cents < newEffective) {
      voidedOfferCents = neg.current_offer_cents;
    }
  }

  const describe = (label, from, to) => (from === to ? null
    : (to == null ? `${label} cleared (was ${formatCents(from)})`
      : (from == null ? `${label} set at ${formatCents(to)}`
        : `${label} ${to > from ? 'raised' : 'lowered'} from ${formatCents(from)} to ${formatCents(to)}`)));
  const notes = [
    describe('Floor', oldPocket, newPocket),
    describe('Endgame floor', oldEndgame, newEndgame),
  ].filter(Boolean);

  const ts = db.now();
  const log = floorLogWith(neg, {
    at: ts, by: 'seller',
    from_cents: oldPocket, to_cents: newPocket,
    endgame_from_cents: oldEndgame, endgame_to_cents: newEndgame,
    source: raisingEffective ? 'raised_effective' : 'adjusted',
    voided_offer_cents: voidedOfferCents,
  });
  if (voidedOfferCents != null) {
    await db.run(
      `UPDATE negotiations SET floor_price_cents = ?, endgame_floor_price_cents = ?, floor_log = ?,
         status = 'open', current_offer_cents = NULL, current_offer_by = NULL,
         offer_expires_at = NULL, accepted_price_cents = NULL, accepted_by = NULL,
         current_offer_mandate = 0, updated_at = ? WHERE id = ?`,
      newPocket, newEndgame, log, ts, neg.id
    );
    await db.audit('negotiation', neg.id, neg.status, 'open', 'seller',
      `${notes.join('; ')} per ticket. The standing buyer offer of ${formatCents(voidedOfferCents)} per ticket fell below the new effective floor and was voided.`);
  } else {
    await db.run(
      'UPDATE negotiations SET floor_price_cents = ?, endgame_floor_price_cents = ?, floor_log = ?, updated_at = ? WHERE id = ?',
      newPocket, newEndgame, log, ts, neg.id
    );
    await db.audit('negotiation', neg.id, neg.status, neg.status, 'seller',
      `${notes.join('; ')} per ticket.`);
  }
  return db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
}

const BUYER_STEPS_CENTS = [100, 500, 1000];
const DEFAULT_BUYER_STEP_CENTS = 500;

/**
 * Set or adjust the buyer's mandate (buyer side only). `changes`
 * carries any of { ceilingAllInCents, stepCents, armed }; a key
 * present means change it. The ceiling is in ALL-IN cents (the total
 * for the listing's quantity, fee inside it) and may not exceed the
 * all-in total at face value: the structural cap, restated in the
 * buyer's own terms. Arming requires a ceiling. Lowering the ceiling
 * below the buyer's standing offer voids that offer (the mirror of
 * the floor-raise rule). Disarming withdraws the mandate from a
 * standing mandate offer, so a later seller acceptance takes the
 * ordinary double confirmation path. The seller is never told any
 * of this exists.
 */
async function setCeiling(neg, listing, side, changes) {
  neg = await settle(neg, listing);
  if (side !== 'buyer') throw new Error('Only the buyer sets the ceiling on this window.');
  if (neg.status === 'closed') throw new Error('This performance has ended, so the window is closed.');
  if (neg.status !== 'open' && neg.status !== 'confirm_pending') {
    throw new Error('This window is no longer being negotiated, so its ceiling cannot change.');
  }
  const has = (k) => changes && Object.prototype.hasOwnProperty.call(changes, k);
  const oldCeiling = neg.buyer_ceiling_allin_cents != null ? neg.buyer_ceiling_allin_cents : null;
  const oldStep = neg.buyer_step_cents || DEFAULT_BUYER_STEP_CENTS;
  const oldArmed = !!neg.buyer_auto_armed;

  let newCeiling = oldCeiling;
  if (has('ceilingAllInCents')) {
    const v = changes.ceilingAllInCents;
    if (v === null || v === 0) {
      newCeiling = null;
    } else {
      if (!Number.isInteger(v) || v < 0) throw new Error('Your ceiling must be a whole number of cents, or clear.');
      const firstTx = await buyerFirstTransaction(neg);
      const faceAllIn = figuresFor(listing, listing.face_price_cents, firstTx).buyer_all_in_cents;
      if (v > faceAllIn) {
        throw new Error(`Your ceiling cannot be above ${formatCents(faceAllIn)}, the all-in price at face value for these tickets.`);
      }
      // Illinois Route C: the ceiling is capped again at the
      // all-in total for the highest price Illinois law allows on
      // this listing, computed with the full fee, so the mandate
      // cannot fund an offer whose price would cross the state
      // ceiling even for a buyer whose own fee is waived.
      const ilCapAllIn = ilCeilingAllInCents(listing);
      if (ilCapAllIn !== null && v > ilCapAllIn) {
        throw new Error(`For an Illinois event, your ceiling cannot be above ${formatCents(ilCapAllIn)} all in: Illinois law caps the total a buyer pays at the price printed on the ticket, our fee included.`);
      }
      newCeiling = v;
    }
  }
  let newStep = oldStep;
  if (has('stepCents')) {
    if (!BUYER_STEPS_CENTS.includes(changes.stepCents)) {
      throw new Error('Your automatic step is $1, $5, or $10.');
    }
    newStep = changes.stepCents;
  }
  let newArmed = oldArmed;
  if (has('armed')) newArmed = !!changes.armed;
  if (newCeiling == null) newArmed = false;
  if (newArmed && newCeiling == null) {
    throw new Error('Set a ceiling first, then turn automatic counters on.');
  }
  if (newCeiling === oldCeiling && newStep === oldStep && newArmed === oldArmed) return neg;

  // Lowering the ceiling below the buyer's standing offer voids it.
  let voidedOfferCents = null;
  if (newCeiling != null && (oldCeiling == null || newCeiling < oldCeiling) &&
      neg.current_offer_cents != null && neg.current_offer_by === 'buyer') {
    const firstTx = await buyerFirstTransaction(neg);
    const offerAllIn = figuresFor(listing, neg.current_offer_cents, firstTx).buyer_all_in_cents;
    if (offerAllIn > newCeiling) voidedOfferCents = neg.current_offer_cents;
  }
  const disarmStanding = !newArmed && neg.current_offer_mandate ? 1 : 0;
  const ts = db.now();
  if (voidedOfferCents != null) {
    await db.run(
      `UPDATE negotiations SET buyer_ceiling_allin_cents = ?, buyer_step_cents = ?,
         buyer_auto_armed = ?, status = 'open', current_offer_cents = NULL,
         current_offer_by = NULL, offer_expires_at = NULL, accepted_price_cents = NULL,
         accepted_by = NULL, current_offer_mandate = 0, updated_at = ? WHERE id = ?`,
      newCeiling, newStep, newArmed ? 1 : 0, ts, neg.id
    );
    await db.audit('negotiation', neg.id, neg.status, 'open', 'buyer',
      `Buyer lowered the ceiling to ${formatCents(newCeiling)} all in; their standing offer of ${formatCents(voidedOfferCents)} per ticket passed it and was voided.`);
  } else {
    await db.run(
      `UPDATE negotiations SET buyer_ceiling_allin_cents = ?, buyer_step_cents = ?,
         buyer_auto_armed = ?, current_offer_mandate = CASE WHEN ? THEN 0 ELSE current_offer_mandate END,
         updated_at = ? WHERE id = ?`,
      newCeiling, newStep, newArmed ? 1 : 0, disarmStanding, ts, neg.id
    );
    await db.audit('negotiation', neg.id, neg.status, neg.status, 'buyer',
      `Buyer mandate updated: ceiling ${newCeiling == null ? 'cleared' : formatCents(newCeiling) + ' all in'}, step ${formatCents(newStep)}, ${newArmed ? 'armed' : 'not armed'}.`);
  }
  return db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
}

/**
 * The Meet in the Middle figure for the side whose turn it is, or
 * null when the control does not apply (no buyer mark yet, or the
 * marks already agree). The midpoint of the two current marks, in
 * whole dollars; on an odd dollar the extra dollar goes to the side
 * RECEIVING the proposal, so a seller's proposal rounds down and a
 * buyer's rounds up. A seller whose midpoint would fall below their
 * effective floor is offered the floor instead, flagged kind 'floor'
 * for their view only. A buyer's figure is always the plain
 * midpoint, even below the seller's floor: the button leaks nothing.
 * Both figures derive from the one per-ticket price here, so the
 * seller's ticket-price label and the buyer's all-in label describe
 * the same price.
 */
function midpointFor(neg, listing, side) {
  if (!neg || neg.status !== 'open') return null;
  const sellerMark = neg.seller_mark_cents != null ? neg.seller_mark_cents : neg.asking_price_cents;
  const buyerMark = neg.buyer_mark_cents;
  if (buyerMark == null || sellerMark == null || sellerMark === buyerMark) return null;
  const canMove = neg.current_offer_cents != null
    ? neg.current_offer_by !== side
    : neg.turn_side === side;
  if (!canMove) return null;
  const totalDollars = Math.round(sellerMark / 100) + Math.round(buyerMark / 100);
  let midDollars;
  if (totalDollars % 2 === 0) midDollars = totalDollars / 2;
  else midDollars = side === 'seller' ? (totalDollars - 1) / 2 : (totalDollars + 1) / 2;
  let priceCents = midDollars * 100;
  let kind = 'midpoint';
  if (side === 'seller') {
    const eff = effectiveFloor(neg, listing).cents;
    if (eff != null && priceCents < eff) { priceCents = eff; kind = 'floor'; }
  }
  // Illinois Route C: the proposal never passes the state price
  // ceiling, so the button never offers a price the window would
  // have to refuse (makeOffer enforces the same cap on the write).
  const ilMax = ilMaxOfferCents(listing);
  if (ilMax !== null && priceCents > ilMax) priceCents = ilMax;
  return { per_ticket_cents: priceCents, kind };
}

/** Email the right people about a turn of the haggle (mailer = Resend). */
async function notify(neg, listing, kind) {
  try {
    const seller = await db.get('SELECT email FROM users WHERE id = ?', neg.seller_id);
    const sellerEmail = seller && seller.email;
    const buyerEmail = neg.buyer_email || null;
    const when = formatEventWhen(listing);
    const head = `${listing.event_name}, ${when}, ${listing.venue}`;
    const send = async (to, subject, text) => {
      if (!to) return;
      const r = await mailer.sendMail({ to, subject, text });
      console.log(`[barter:notify] ${kind} -> ${to}: ${JSON.stringify(r)}`);
    };
    if (kind === 'offer') {
      const by = neg.current_offer_by;
      const price = formatCents(neg.current_offer_cents);
      if (by === 'buyer') {
        await send(sellerEmail, `A buyer offered ${price} per ticket for your ${listing.event_name} tickets`,
          `A buyer has offered ${price} per ticket for your tickets to ${head}.\n\n` +
          `Answer in the haggle window, where you can accept or counter: ${pageLink(neg.seller_token)}\n\n` +
          'The offer stands for five minutes. Face value or less, never above.');
      } else {
        await send(buyerEmail, `The seller answered with ${price} per ticket for ${listing.event_name}`,
          `The seller has offered ${price} per ticket for ${head}.\n\n` +
          `Answer in the haggle window, where you can accept or counter: ${pageLink(neg.buyer_token)}\n\n` +
          'The offer stands for five minutes. Face value or less, never above.');
      }
    } else if (kind === 'accepted') {
      const offerer = neg.current_offer_by;
      const price = formatCents(neg.accepted_price_cents);
      const to = offerer === 'seller' ? sellerEmail : buyerEmail;
      const link = offerer === 'seller' ? pageLink(neg.seller_token) : pageLink(neg.buyer_token);
      await send(to, `Your offer of ${price} per ticket was accepted for ${listing.event_name}`,
        `Good news: your offer of ${price} per ticket for ${head} was accepted.\n\n` +
        `One last step, so both sides say yes to the same number: confirm in the haggle window to lock the price in.\n\n${link}`);
    } else if (kind === 'locked') {
      const price = formatCents(neg.locked_price_cents);
      const text = (link, tail) =>
        `The price is locked at ${price} per ticket for ${head}.\n\n${tail}\n\n${link}`;
      await send(sellerEmail, `Price locked at ${price} per ticket for ${listing.event_name}`,
        text(pageLink(neg.seller_token), 'The buyer pays through the site next, and the money is held until the transfer is verified, as always.'));
      await send(buyerEmail, `Price locked at ${price} per ticket for ${listing.event_name}`,
        text(`${siteOrigin()}/app/checkout.html?id=${listing.id}&negotiation=${neg.id}&t=${neg.buyer_token}`,
          'Pay through the site to finish. Your money is held until your tickets are verified.'));
    } else if (kind === 'confirm_declined') {
      const to = neg.turn_side === 'seller' ? sellerEmail : buyerEmail;
      const link = neg.turn_side === 'seller' ? pageLink(neg.seller_token) : pageLink(neg.buyer_token);
      await send(to, `The accepted offer lapsed for ${listing.event_name}`,
        `The other side did not confirm the accepted offer for ${head}, so it lapsed.\n\n` +
        `The window is still open and it is your move: ${link}`);
    }
  } catch (err) {
    // A failed email must never break the haggle itself; the page polls.
    console.error('[barter:notify] failed:', err);
  }
}

/**
 * Tell the seller a buyer opened a haggle from the listing page
 * (the buyer-initiated open path in functions/barter.js). The email
 * carries the seller's own window link, in the same style as the
 * turn notifications above. A failed email never breaks the open:
 * the window exists either way, and the seller also sees it the
 * next time they open their link.
 */
async function notifyBuyerOpened(neg, listing) {
  try {
    const seller = await db.get('SELECT email FROM users WHERE id = ?', neg.seller_id);
    if (!seller || !seller.email) return;
    const when = formatEventWhen(listing);
    const head = `${listing.event_name}, ${when}, ${listing.venue}`;
    const r = await mailer.sendMail({
      to: seller.email,
      subject: `A buyer has opened a haggle on your ${listing.event_name} tickets`,
      text: `A buyer has opened a haggle on your tickets to ${head}. ` +
        `Your asking price of ${formatCents(listing.price_cents)} per ticket stands as the first offer.\n\n` +
        `Answer in the haggle window, where you can accept or counter: ${pageLink(neg.seller_token)}\n\n` +
        'Face value or less, never above.',
    });
    console.log(`[barter:notify] buyer_opened -> ${seller.email}: ${JSON.stringify(r)}`);
  } catch (err) {
    console.error('[barter:notify] buyer_opened failed:', err);
  }
}

/**
 * The page's view of a negotiation, from one side. Includes the fee
 * figures the sliders need: the listing's fee split, so the page can
 * mirror money.js exactly while a mark is being dragged.
 */
async function view(neg, listing, side, viewer) {
  neg = await settle(neg, listing);
  // A signed-in buyer looking at their own window binds the buyer to
  // the negotiation, which is what makes their first-transaction
  // waiver computable and lets checkout check the right buyer.
  let firstTransaction = null;
  if (viewer) {
    if (side === 'buyer') {
      firstTransaction = firstTransactionWaiverApplies(!viewer.first_transaction_completed);
      if (!neg.buyer_id) {
        await db.run('UPDATE negotiations SET buyer_id = ?, updated_at = ? WHERE id = ?', viewer.id, db.now(), neg.id);
        neg = { ...neg, buyer_id: viewer.id };
      }
    } else if (side === 'seller' && viewer.id === neg.seller_id) {
      firstTransaction = null; // the waiver is the buyer's, not the seller's
    }
  }
  const split = feeSplitForListing(listing);
  const live = neg.current_offer_cents != null && neg.status === 'open';
  const mine = live && neg.current_offer_by === side;
  const theirs = live && neg.current_offer_by !== side;
  const eventMs = eventEndAnchorMs(listing);
  // The seller floors, from THIS side's chair. The seller sees the
  // effective floor (with its step-down schedule), and sees whether
  // the standing buyer offer sits below it (acceptance would be
  // refused). The buyer's payload is built without the floors
  // entirely: no key, no value, no flag, no step-down time, so
  // nothing on their side of the wire can reveal any of it.
  const eff = effectiveFloor(neg, listing);
  const floor = eff.cents;
  const offerStanding = neg.current_offer_cents != null && (live || neg.status === 'confirm_pending');
  const belowFloor = side === 'seller' && floor != null && offerStanding &&
    neg.current_offer_by === 'buyer' && neg.current_offer_cents < floor;
  const endgameStartMs = endgameStartsAtMs(listing);
  // Meet in the Middle, computed for THIS side if it is theirs to
  // move. The buyer's copy carries no kind and no floor information:
  // just the one price, in their all-in terms, plus whether it passes
  // their own armed ceiling (their secret, shown to them alone).
  const mid = midpointFor(neg, listing, side);
  const midFigures = mid
    ? figuresFor(listing, mid.per_ticket_cents, firstTransaction === null ? false : firstTransaction) : null;
  const middle = mid ? {
    per_ticket_cents: mid.per_ticket_cents,
    all_in_cents: midFigures.buyer_all_in_cents,
    ...(side === 'seller' ? { kind: mid.kind } : {}),
    ...(side === 'buyer' ? {
      exceeds_ceiling: !!(neg.buyer_auto_armed && neg.buyer_ceiling_allin_cents != null &&
        midFigures.buyer_all_in_cents > neg.buyer_ceiling_allin_cents),
    } : {}),
  } : null;
  return {
    id: neg.id,
    role: side,
    status: neg.status,
    listing: {
      id: listing.id,
      event_name: listing.event_name,
      event_date: listing.event_date,
      venue: listing.venue,
      location: listing.location,
      seats: listing.seats,
      qty: listing.qty,
      restrictions: listing.restrictions,
      face_per_ticket_cents: listing.face_price_cents,
      asking_per_ticket_cents: neg.asking_price_cents,
    },
    performance: {
      starts_at: listing.event_date,
      started: Number.isFinite(eventMs) && Date.now() >= eventMs,
      ended: Number.isFinite(eventMs) && Date.now() >= eventMs + PERFORMANCE_TAIL_MS,
      ms_until_start: Number.isFinite(eventMs) ? eventMs - Date.now() : null,
    },
    // The offer clock stage, identical on both sides: it describes
    // the event's nearness, and nothing about either side's limits.
    offer_clock: offerClock(listing),
    middle,
    // Buyer side only: the seller never receives this key. The
    // buyer's own mandate state, in their all-in terms.
    ...(side === 'buyer' ? {
      mandate: {
        ceiling_allin_cents: neg.buyer_ceiling_allin_cents != null ? neg.buyer_ceiling_allin_cents : null,
        step_cents: neg.buyer_step_cents || DEFAULT_BUYER_STEP_CENTS,
        armed: !!neg.buyer_auto_armed,
        // For an Illinois listing this figure is the all-in total
        // at the highest price Illinois law allows on the listing
        // (the Route C cap, full fee counted), so the most the
        // page can guide the buyer to set is the most the window
        // can accept; setCeiling enforces the same figure.
        face_allin_cents: ilMaxOfferCents(listing) !== null
          ? ilCeilingAllInCents(listing)
          : figuresFor(listing, listing.face_price_cents,
            firstTransaction === null ? false : firstTransaction).buyer_all_in_cents,
      },
    } : {}),
    standing_offer: live || neg.status === 'confirm_pending' ? {
      per_ticket_cents: neg.current_offer_cents,
      by: neg.current_offer_by,
      expires_at: neg.offer_expires_at,
      seconds_left: neg.offer_expires_at ? Math.max(0, Math.round((Date.parse(neg.offer_expires_at) - Date.now()) / 1000)) : null,
      // Seller side only: the buyer never receives this key.
      ...(side === 'seller' ? { below_floor: belowFloor } : {}),
    } : null,
    // Seller side only: the buyer never receives this key. The
    // schedule fields (both floor values and the step-down time) are
    // the seller's alone. The block appears only when a floor exists
    // or has existed on this window (the floor log survives a clear,
    // so the seller can set a floor again after clearing one); a
    // window that never had a floor keeps the exact v1 payload.
    ...(side === 'seller' && (floorOf(neg) != null || endgameFloorOf(neg) != null || neg.floor_log) ? {
      floor: {
        per_ticket_cents: floor,
        kind: eff.kind,
        pocket_per_ticket_cents: floorOf(neg),
        endgame_per_ticket_cents: endgameFloorOf(neg),
        endgame_starts_at: endgameFloorOf(neg) != null && endgameStartMs != null
          ? new Date(endgameStartMs).toISOString() : null,
        endgame_active: eff.kind === 'endgame',
      },
    } : {}),
    accepted: neg.status === 'confirm_pending' ? {
      per_ticket_cents: neg.accepted_price_cents,
      accepted_by: neg.accepted_by,
      offer_by: neg.current_offer_by,
      waiting_on_you: neg.current_offer_by === side,
    } : null,
    locked: (neg.status === 'locked' || neg.status === 'consumed') ? {
      per_ticket_cents: neg.locked_price_cents,
      consumed: neg.status === 'consumed',
      checkout_url: side === 'buyer' && neg.status === 'locked'
        ? `/app/checkout.html?id=${listing.id}&negotiation=${neg.id}&t=${neg.buyer_token}` : null,
    } : null,
    you: {
      can_offer: neg.status === 'open' && !mine && (neg.current_offer_cents != null || neg.turn_side === side),
      // For the seller, a standing buyer offer below the floor cannot
      // be accepted, so the page does not offer the button as live.
      can_accept: theirs && !belowFloor,
      email_on_file: side === 'seller' ? true : !!neg.buyer_email,
      // The buyer's own address comes back to the buyer's own view
      // so the alert line at the top of their page can name it
      // (Scott, 2026-12-14). The seller's view never carries it.
      email: side === 'buyer' ? (neg.buyer_email || null) : null,
    },
    fees: {
      buyer_bps: split.buyerBps,
      seller_bps: split.sellerBps,
      total_bps: 1400,
      first_transaction: firstTransaction,
      standing_figures: neg.current_offer_cents != null
        ? figuresFor(listing, neg.current_offer_cents, firstTransaction === null ? false : firstTransaction) : null,
      ask_figures: figuresFor(listing, neg.asking_price_cents, firstTransaction === null ? false : firstTransaction),
    },
    fee_line: 'Face value or less, never above. The only extra cost is a 14% buyer fee, and your first transaction is free through February 2027.',
  };
}

module.exports = {
  OFFER_TTL_MS, OFFER_TTL_FAR_MS, OFFER_TTL_NEAR_MS, OFFER_TTL_LIVE_MS, OFFER_CLOCK_NEAR_MINUTES,
  PERFORMANCE_TAIL_MS, hashToken, pageLink, validateOffer, figuresFor,
  floorOf, endgameFloorOf, defaultFloorForListing, defaultEndgameFloorForListing,
  endgameStartsAtMs, effectiveFloor, offerTtlMs, offerClock,
  maxPriceForAllIn, buyerFirstTransaction, midpointFor,
  ilMaxOfferCents, ilCeilingAllInCents,
  createNegotiation, liveNegotiationForListing, hagglingPossible, notifyBuyerOpened,
  byToken, settle, makeOffer, acceptOffer, confirmAcceptance, setFloor, setCeiling, view,
};
