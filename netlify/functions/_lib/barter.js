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
const { quoteOrder, feeSplitForListing, formatCents } = require('./money');

const OFFER_TTL_MS = 5 * 60 * 1000;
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
function pageLink(token) { return `${siteOrigin()}/app/barter.html?t=${token}`; }

/** Whole-dollar, in-range price check (Code #1 lives here too). */
function validateOffer(priceCents, faceCents) {
  if (!Number.isInteger(priceCents)) return { ok: false, error: 'Prices in the barter window move in whole dollars.' };
  if (priceCents % 100 !== 0) return { ok: false, error: 'Prices in the barter window move in whole dollars.' };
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
    await db.audit('negotiation', neg.id, neg.status, 'open', 'barter',
      'Offer lapsed after five minutes without an acceptance; the turn stays with the side that was due to answer.');
  }
  const eventMs = Date.parse(listing.event_date);
  if ((status === 'open' || status === 'confirm_pending') && Number.isFinite(eventMs) && nowMs >= eventMs + PERFORMANCE_TAIL_MS) {
    // The window closes when the performance has ended, and not one
    // minute before: there is no sales cutoff (Scott's ruling,
    // 2026-12-09), and a buyer may still buy into a show that has
    // started. Listings carry only the performance START, so v1 uses
    // a plain four-hour tail as the stand-in for the end of the
    // performance; a real end time on the listing replaces this the
    // moment the data carries one (see the build report).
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

async function createNegotiation(listing, seller) {
  const existing = await db.get(
    "SELECT * FROM negotiations WHERE listing_id = ? AND status IN ('open','confirm_pending','locked') ORDER BY created_at DESC",
    listing.id
  );
  if (existing) return { negotiation: existing, created: false };
  const sellerToken = newToken();
  const buyerToken = newToken();
  const id = db.newId('neg');
  const ts = db.now();
  await db.run(
    `INSERT INTO negotiations (id, listing_id, seller_id, buyer_id, buyer_email,
       seller_token, buyer_token, seller_token_hash, buyer_token_hash,
       status, asking_price_cents, face_price_cents, qty,
       current_offer_cents, current_offer_by, offer_expires_at, turn_side,
       created_at, updated_at)
     VALUES (?,?,?,?,?, ?,?,?,?, 'open', ?,?,?, ?, 'seller', NULL, 'buyer', ?,?)`,
    id, listing.id, seller.id, null, null,
    sellerToken, buyerToken, hashToken(sellerToken), hashToken(buyerToken),
    listing.price_cents, listing.face_price_cents, listing.qty,
    listing.price_cents, ts, ts
  );
  await db.audit('negotiation', id, null, 'open', seller.id,
    `Barter window opened at the asking price ${formatCents(listing.price_cents)} per ticket.`);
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

async function makeOffer(neg, listing, side, priceCents) {
  neg = await settle(neg, listing);
  if (neg.status === 'closed') throw new Error('This performance has ended, so the window is closed.');
  if (neg.status !== 'open') throw new Error('An offer is already being confirmed. This window is not open for a new offer right now.');
  const v = validateOffer(priceCents, listing.face_price_cents);
  if (!v.ok) throw new Error(v.error);
  if (neg.current_offer_cents != null && neg.current_offer_by === side) {
    throw new Error('Your offer is the one on the table. The other side answers next, or the offer lapses in five minutes.');
  }
  if (neg.current_offer_cents == null && neg.turn_side !== side) {
    throw new Error('The other side makes the next offer.');
  }
  const expires = new Date(Date.now() + OFFER_TTL_MS).toISOString();
  await db.run(
    `UPDATE negotiations SET current_offer_cents = ?, current_offer_by = ?,
       offer_expires_at = ?, turn_side = ?, updated_at = ? WHERE id = ?`,
    priceCents, side, expires, otherSide(side), db.now(), neg.id
  );
  await db.audit('negotiation', neg.id, 'open', 'open', side,
    `${side === 'seller' ? 'Seller' : 'Buyer'} offered ${formatCents(priceCents)} per ticket.`);
  const fresh = await db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
  await notify(fresh, listing, 'offer');
  return fresh;
}

async function acceptOffer(neg, listing, side) {
  neg = await settle(neg, listing);
  if (neg.status === 'closed') throw new Error('This performance has ended, so the window is closed.');
  if (neg.status !== 'open' || neg.current_offer_cents == null) {
    throw new Error('There is no live offer to accept right now.');
  }
  if (neg.current_offer_by === side) throw new Error('You cannot accept your own offer. The other side answers it.');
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
       accepted_by = NULL, turn_side = ?, updated_at = ? WHERE id = ?`,
    neg.accepted_by, db.now(), neg.id
  );
  await db.audit('negotiation', neg.id, 'confirm_pending', 'open', side,
    'The offerer did not confirm their accepted offer, so the offer lapsed and the other side moves next.');
  const fresh = await db.get('SELECT * FROM negotiations WHERE id = ?', neg.id);
  await notify(fresh, listing, 'confirm_declined');
  return fresh;
}

/** Email the right people about a turn of the haggle (mailer = Resend). */
async function notify(neg, listing, kind) {
  try {
    const seller = await db.get('SELECT email FROM users WHERE id = ?', neg.seller_id);
    const sellerEmail = seller && seller.email;
    const buyerEmail = neg.buyer_email || null;
    const when = new Date(listing.event_date).toLocaleString('en-US');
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
          `Answer in the barter window, where you can accept or counter: ${pageLink(neg.seller_token)}\n\n` +
          'The offer stands for five minutes. Face value or less, never above.');
      } else {
        await send(buyerEmail, `The seller answered with ${price} per ticket for ${listing.event_name}`,
          `The seller has offered ${price} per ticket for ${head}.\n\n` +
          `Answer in the barter window, where you can accept or counter: ${pageLink(neg.buyer_token)}\n\n` +
          'The offer stands for five minutes. Face value or less, never above.');
      }
    } else if (kind === 'accepted') {
      const offerer = neg.current_offer_by;
      const price = formatCents(neg.accepted_price_cents);
      const to = offerer === 'seller' ? sellerEmail : buyerEmail;
      const link = offerer === 'seller' ? pageLink(neg.seller_token) : pageLink(neg.buyer_token);
      await send(to, `Your offer of ${price} per ticket was accepted for ${listing.event_name}`,
        `Good news: your offer of ${price} per ticket for ${head} was accepted.\n\n` +
        `One last step, so both sides say yes to the same number: confirm in the barter window to lock the price in.\n\n${link}`);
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
      firstTransaction = !viewer.first_transaction_completed;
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
  const eventMs = Date.parse(listing.event_date);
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
    standing_offer: live || neg.status === 'confirm_pending' ? {
      per_ticket_cents: neg.current_offer_cents,
      by: neg.current_offer_by,
      expires_at: neg.offer_expires_at,
      seconds_left: neg.offer_expires_at ? Math.max(0, Math.round((Date.parse(neg.offer_expires_at) - Date.now()) / 1000)) : null,
    } : null,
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
      can_accept: theirs,
      email_on_file: side === 'seller' ? true : !!neg.buyer_email,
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
    fee_line: 'Face value or less, never above. The only extra cost is a 14% buyer fee, and your first transaction is free.',
  };
}

module.exports = {
  OFFER_TTL_MS, PERFORMANCE_TAIL_MS, hashToken, pageLink, validateOffer, figuresFor,
  createNegotiation, byToken, settle, makeOffer, acceptOffer, confirmAcceptance, view,
};
