'use strict';
/**
 * POST /api/checkout  { listing_id } — start a purchase (requires sign-in).
 *
 * Flow: verify the listing is buyable (active + transfer verified, Code #4)
 * -> quote with the FULL price up front (Code #2; fee waived on the buyer's
 * first transaction) -> create order RESERVED and hold the listing for
 * 15 minutes -> create the Stripe Checkout Session -> return its URL.
 * The order only becomes PAID via the Stripe webhook — never via the
 * buyer's browser coming back.
 */
const db = require('./_lib/db');
const { created, badRequest, unauthorized, forbidden, notFound, conflict, parseBody, serverError } = require('./_lib/http');
const { quoteOrder, feeSplitForListing, formatCents, feeLine } = require('./_lib/money');
const referrals = require('./_lib/referrals');
const { transitionOrder, transitionListing } = require('./_lib/state');
const { stateOfListing, rulesForListing, displayCeilingCents, buyerTotalCapCheck, priceCeilingCents, feeCapPerTicketCents, isDirectedShare, directedShareConfig, salesClosed } = require('./_lib/state-rules');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
const auth = require('./_lib/auth');
const stripe = require('./_lib/stripe');

const HOLD_MINUTES = 15;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const buyer = await auth.userFromEvent(event);
  if (!buyer) return unauthorized('Sign in to buy.');
  const body = parseBody(event);
  if (!body || !body.listing_id) return badRequest('listing_id is required.');

  const listing = await db.get('SELECT * FROM listings WHERE id = ?', body.listing_id);
  if (!listing) return notFound('Listing not found.');
  if (listing.seller_id === buyer.id) return forbidden('You cannot buy your own listing.');
  if (listing.status !== 'active' || listing.transfer_status !== 'verified') {
    return conflict('This listing is not available for purchase.');
  }

  // BARTER WINDOW handoff (2026-12-09): when the buyer arrives from a
  // barter window with a LOCKED price, the order is priced at the
  // locked price instead of the listing's current price. Everything
  // else about the order (the fee, the split, the caps, the hold, the
  // transfer flow) is the ordinary flow below, unchanged. The lock is
  // single-use: creating the order consumes the negotiation, and a
  // negotiation bound to a different signed-in buyer cannot be spent
  // by this one.
  let negotiation = null;
  if (body.negotiation_id) {
    negotiation = await db.get('SELECT * FROM negotiations WHERE id = ?', body.negotiation_id);
    if (!negotiation || negotiation.listing_id !== listing.id) {
      return conflict('That haggle window does not belong to this listing.');
    }
    if (negotiation.status !== 'locked' || negotiation.locked_price_cents == null) {
      return conflict('The haggle price is not locked in yet. Both sides have to confirm before checkout can use it.');
    }
    if (negotiation.buyer_id && negotiation.buyer_id !== buyer.id) {
      return forbidden('That haggle window was locked with a different buyer.');
    }
    if (negotiation.locked_price_cents <= 0) {
      return conflict('The haggle window locked at $0, a gift rather than a sale. The desk settles a free handover by hand, so no payment order was created.');
    }
    if (negotiation.locked_price_cents > listing.face_price_cents) {
      return conflict('The locked haggle price is above face value, which the exchange never allows. No order was created.');
    }
  }

  // PARTIAL QUANTITY (2026-12-29, Build 12): a buyer may take part
  // of a listing. The default is the whole listing, exactly as
  // before. A locked haggle carries its own count (the
  // negotiation's qty, set when the window opened), so the choice
  // exists only on the ordinary path; if the listing has shrunk
  // below the locked count since, the lock cannot be spent.
  let chosenQty = listing.qty;
  if (negotiation) {
    chosenQty = negotiation.qty;
    if (chosenQty > listing.qty) {
      return conflict('The listing no longer holds the full count that haggle locked. No order was created.');
    }
  } else if (body.qty != null) {
    const q = Number(body.qty);
    if (!Number.isInteger(q) || q < 1 || q > listing.qty) {
      return badRequest(`Choose between 1 and ${listing.qty} ticket(s).`);
    }
    chosenQty = q;
  }
  const partial = chosenQty < listing.qty;
  // Every per-order figure below is computed against the chosen
  // count: the caps and ceilings scale with qty (they are face
  // times qty under the hood), so they are checked against an
  // effective listing that carries the chosen count.
  const effListing = partial ? { ...listing, qty: chosenQty } : listing;

  const eventState = stateOfListing(listing);
  const rules = rulesForListing(listing);

  // ILLINOIS IMPORTANT NOTICE acknowledgment (section 1.5(f-5)):
  // the four disclosures are shown together on the checkout page
  // before payment, and the purchaser must acknowledge them by an
  // affirmative act before payment is accepted. The page gates its
  // payment control on the checkbox; this is the same gate on the
  // server, so an Illinois order cannot be created without the
  // acknowledgment on the request.
  if (rules && rules.listingRules && rules.listingRules.importantNotice &&
      rules.listingRules.importantNotice.acknowledgmentRequired &&
      body.il_notice_acknowledged !== true) {
    return badRequest('For an Illinois event, Illinois law (the Ticket Sale and Resale Act, section 1.5) requires the IMPORTANT NOTICE disclosures at checkout to be acknowledged before payment. Tick the acknowledgment box on the checkout page and try again.');
  }

  // DIRECTED SHARE orders (Colorado wallet listings): the seller will
  // share the ticket to a NAMED buyer in the venue wallet, so checkout
  // must collect the buyer's full name and wallet account email exactly
  // as they appear on the buyer's own wallet account. There is NO
  // sales cutoff before showtime (Scott's ruling, 2026-12-09): sales
  // run into the performance and close only when it has ended.
  const directed = isDirectedShare(listing);
  const dsConfig = directedShareConfig(listing);
  let buyerFullName = null;
  let buyerWalletEmail = null;
  if (directed) {
    if (salesClosed(listing)) {
      return conflict(
        'Sales for this listing have closed: the performance has ended. This order was not created.'
      );
    }
    buyerFullName = String(body.buyer_full_name || '').trim();
    buyerWalletEmail = String(body.buyer_wallet_email || '').trim().toLowerCase();
    if (buyerFullName.length < 3) {
      return badRequest('For a DCPA Ticket Wallet share, we need your full name exactly as it appears on your DCPA account. The seller shares the ticket to that name.');
    }
    if (!EMAIL_RE.test(buyerWalletEmail)) {
      return badRequest('For a DCPA Ticket Wallet share, we need the email address on your DCPA Ticket Wallet account. The share is accepted in that account.');
    }
  }

  // CALIFORNIA transfer-in orders (SF/Oakland consumer test): the
  // exchange holds the ticket and transfers it ON to the buyer after
  // purchase, so checkout collects the name and email on the buyer's
  // own ticket account (Ticketmaster, the BroadwaySF account
  // platform, or the Cal Performances claim record) for one purpose:
  // aiming that onward transfer. The values
  // ride the same order fields the directed share flow uses. No other
  // state's standard flow collects them.
  const collectIdentity = !directed && !!(rules && rules.buyerIdentity && rules.buyerIdentity.collect);
  if (collectIdentity) {
    buyerFullName = String(body.buyer_full_name || '').trim();
    buyerWalletEmail = String(body.buyer_wallet_email || '').trim().toLowerCase();
    if (buyerFullName.length < 3) {
      return badRequest('For this California event, we need your full name exactly as it appears on the ticket account (Ticketmaster, BroadwaySF, or Cal Performances) the tickets will be transferred to.');
    }
    if (!EMAIL_RE.test(buyerWalletEmail)) {
      return badRequest('For this California event, we need the email address on the ticket account (Ticketmaster, BroadwaySF, or Cal Performances) the tickets will be transferred to.');
    }
  }
  const utm = utmFields(body);

  try {
    const feeSplit = feeSplitForListing(listing);
    // Build 18 (2026-12-29): referral credit redemption. The
    // decision is referrals.decideWaiver: the first-transaction
    // waiver wins when it applies (and the credit stays banked);
    // otherwise a banked credit waives this order's fee and is
    // consumed when the order is created, below.
    const waiver = referrals.decideWaiver(buyer, Date.now());
    const quote = quoteOrder({
      priceCentsPerTicket: negotiation ? negotiation.locked_price_cents : listing.price_cents,
      qty: chosenQty,
      firstTransaction: !buyer.first_transaction_completed,
      feeSplit,
      referralCredit: waiver.useCredit,
      // District of Columbia fee cap (section 28-5506(c)): null
      // for every other state, so no other order's math changes.
      feeCapPerTicketCents: feeCapPerTicketCents(listing),
    });

    // BUYER TOTAL CAP (cap states, Vermont Act 109): the buyer's total
    // may not exceed the cap percentage of face value, the fee inside
    // the cap. Checked on the buyer's ACTUAL total under this
    // listing's fee split, so a seller who splits or covers the fee
    // brings an at-face listing under the cap where the standard
    // split would not fit. Refused here, before any order exists, on
    // the same pattern as the total lock below.
    const capCheck = buyerTotalCapCheck(effListing, quote.totalCents);
    if (!capCheck.ok) {
      return conflict(
        `The total for this order, ${formatCents(quote.totalCents)}, would exceed the most a buyer may be ` +
        `charged for these tickets under ${rules && rules.buyerTotalCap ? rules.buyerTotalCap.statute : 'state law'}: ` +
        `${formatCents(capCheck.capCents)} (the cap is a percentage of face value, with the fee counted inside it). ` +
        'This order was not created.'
      );
    }

    // ILLINOIS PRICE CEILING (section 1.5(a), Route C): the buyer's
    // total may not exceed the printed face value in either fee
    // mode. Intake, the price engine, and the haggle window each
    // hold the per-ticket price at the listing's mode ceiling
    // (face / 1.14 in buyer-fee mode, face itself in seller-fee
    // mode, where the buyer pays the price alone); this check is
    // the enforcement at the point of charge, on both the price
    // that prices the order (the listing price, or a locked haggle
    // price) and the quoted total itself.
    const ilCeilingCents = priceCeilingCents(listing);
    if (ilCeilingCents !== null) {
      const effectivePriceCents = negotiation ? negotiation.locked_price_cents : listing.price_cents;
      if (effectivePriceCents > ilCeilingCents ||
          quote.totalCents > listing.face_price_cents * chosenQty) {
        return conflict(
          `The total for this order, ${formatCents(quote.totalCents)}, would exceed the most a buyer may be ` +
          'charged for these tickets under Illinois law (the Ticket Sale and Resale Act, section 1.5): ' +
          `${formatCents(listing.face_price_cents * listing.qty)}, the price printed on the tickets. ` +
          'This order was not created.'
        );
      }
    }

    // TOTAL LOCK (total-lock states, Colorado HB24-1378): the total may
    // not increase after its first display. The first-display figure is
    // the ceiling computed from the listing at the standard fee (see
    // _lib/state-rules.js displayCeilingCents); it is recorded on the
    // order, and the charged total is refused if it would exceed it. By
    // construction the quote can only come in at or under the ceiling
    // (waiver, or a price the engine only ever moves down); this check
    // is the enforcement, not a hope. We charge no sales tax and no
    // delivery fee, so the statute's two exceptions never apply here.
    let firstDisplayTotalCents = null;
    if (rules && rules.totalLock) {
      firstDisplayTotalCents = displayCeilingCents(effListing);
      if (quote.totalCents > firstDisplayTotalCents) {
        return conflict('The total for this order would exceed the total first displayed for this listing, so the order was not created.');
      }
    }

    const orderId = db.newId('ord');
    const ts = db.now();
    const reservedUntil = new Date(Date.now() + HOLD_MINUTES * 60 * 1000).toISOString();
    await db.run(
      `INSERT INTO orders (id, listing_id, buyer_id, seller_id, qty, face_total_cents,
         price_total_cents, buyer_fee_cents, seller_fee_cents, fee_waived, total_cents, status,
         reserved_until, first_display_total_cents, delivery_method, buyer_full_name,
         buyer_wallet_email, seller_postal_address, utm_source, utm_medium, utm_campaign, utm_content,
         hold_partial, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?, 'reserved', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      orderId, listing.id, buyer.id, listing.seller_id, chosenQty,
      listing.face_price_cents * chosenQty, quote.priceTotalCents,
      quote.buyerFeeCents, quote.sellerFeeCents, quote.feeWaived ? 1 : 0, quote.totalCents,
      reservedUntil, firstDisplayTotalCents,
      directed ? 'directed_share' : (listing.delivery_method || 'transfer_in'),
      buyerFullName, buyerWalletEmail, listing.seller_postal_address || null,
      utm.utm_source, utm.utm_medium, utm.utm_campaign, utm.utm_content,
      partial ? 1 : 0,
      ts, ts
    );
    await db.audit('order', orderId, null, 'reserved', buyer.id,
      partial ? `Order created; ${chosenQty} of ${listing.qty} ticket(s) held` : 'Order created; listing held');
    if (waiver.useCredit) {
      // The credit is spent with the order. If the guarded take
      // fails (a race spent it first), the order stands without
      // the waiver flag corrected below; the fee was already
      // quoted as waived, so on failure we still honor the quote
      // and log it, rather than charging a fee the buyer never
      // saw. restoreCredit gives it back if the hold expires.
      const took = await referrals.consumeCredit(buyer.id, orderId);
      if (!took) console.error('[checkout] referral credit take failed for order', orderId, 'buyer', buyer.id);
    }
    if (partial) {
      // The hold covers only the chosen count. The decrement is a
      // single guarded statement (it lands only if the listing is
      // still active and still holds the count), so two buyers
      // racing the same remainder cannot both be promised seats
      // that are not there. If the guard fails, the order just
      // created is cancelled and the buyer is told plainly.
      const dec = await db.run(
        "UPDATE listings SET qty = qty - ?, updated_at = ? WHERE id = ? AND status = 'active' AND qty >= ?",
        chosenQty, db.now(), listing.id, chosenQty
      );
      if (!dec || dec.changes !== 1) {
        await transitionOrder(orderId, 'cancelled', buyer.id, 'Hold failed: the listing changed under this order');
        return conflict('Those tickets were just taken by another buyer. No order was created and nothing was charged.');
      }
      await db.audit('listing', listing.id, 'active', 'active', buyer.id,
        `${chosenQty} ticket(s) held for order ${orderId}; ${listing.qty - chosenQty} remain live at the same per-ticket price`);
    } else {
      await transitionListing(listing.id, 'reserved', buyer.id, `Held for order ${orderId}`);
    }
    if (negotiation) {
      // The lock is spent: bind it to this buyer and this order so it
      // can never price a second checkout.
      await db.run(
        `UPDATE negotiations SET status = 'consumed', buyer_id = ?, order_id = ?, updated_at = ?
         WHERE id = ?`,
        buyer.id, orderId, db.now(), negotiation.id
      );
      await db.audit('negotiation', negotiation.id, 'locked', 'consumed', buyer.id,
        `Locked haggle price ${formatCents(negotiation.locked_price_cents)} per ticket spent on order ${orderId}.`);
    }

    const session = await stripe.createCheckoutSession({
      order: { id: orderId, total_cents: quote.totalCents, buyer_email: buyer.email },
      listing: effListing,
    });
    await db.run('UPDATE orders SET stripe_checkout_session_id = ?, updated_at = ? WHERE id = ?',
      session.id, db.now(), orderId);

    return created({
      order_id: orderId,
      checkout_url: session.url,
      reserved_until: reservedUntil,
      quote: {
        face_value_total_cents: listing.face_price_cents * chosenQty,
        price_total_cents: quote.priceTotalCents,
        buyer_fee_cents: quote.buyerFeeCents,
        seller_fee_cents: quote.sellerFeeCents,
        seller_payout_cents: quote.sellerPayoutCents,
        fee_waived: quote.feeWaived,
        total_cents: quote.totalCents,
        // The fee split this listing runs under, stated plainly for
        // the breakdown: the total fee is always 14% of the price;
        // these are the shares of it each side carries.
        fee_split: {
          key: feeSplit.key,
          buyer_percent: feeSplit.buyerBps / 100,
          seller_percent: feeSplit.sellerBps / 100,
        },
      },
      fee_line: feeLine(),
      barter: negotiation ? {
        negotiation_id: negotiation.id,
        locked_price_cents: negotiation.locked_price_cents,
        locked_price: formatCents(negotiation.locked_price_cents),
      } : null,
      // Per-state buyer disclosures (see _lib/state-rules.js). For a
      // Colorado event the refund commitment is returned here AND
      // rendered on the checkout page from the listings feed, so the
      // buyer sees it before paying, as C.R.S. 6-1-718 requires of the
      // reseller's pre-transaction statement.
      state_rules: rules ? {
        state: eventState,
        all_in_first_display: !!rules.allInFirstDisplay,
        total_locked_at_first_display: !!rules.totalLock,
        first_display_total_cents: firstDisplayTotalCents,
        buyer_total_cap_cents: capCheck.capCents,
        price_ceiling_cents: priceCeilingCents(listing),
        fee_cap_per_ticket_cents: feeCapPerTicketCents(listing),
        refund_commitment: rules.statutoryRefund ? rules.statutoryRefund.commitment : null,
      } : null,
      // Directed share delivery, stated before the buyer pays: what
      // happens after payment, in the order it happens.
      delivery: directed ? {
        method: 'directed_share',
        wallet_name: dsConfig ? dsConfig.walletName : listing.wallet_name,
        buyer_full_name: buyerFullName,
        buyer_wallet_email: buyerWalletEmail,
        steps: [
          'Your money is held by the exchange, not released to the seller.',
          `The seller shares the ticket to ${buyerFullName} in the ${dsConfig ? dsConfig.walletName : 'venue wallet'}.`,
          'There is no Accept button to look for. Follow the share link, log in with your wallet email, and the tickets will already be in your account. The QR code appears three hours before the performance.',
          'The seller is paid after the performance.',
        ],
      } : collectIdentity ? {
        // California transfer-in delivery, stated before the buyer
        // pays: the exchange already holds the ticket, and transfers
        // it to the buyer's own platform account after payment.
        method: 'transfer_in',
        buyer_full_name: buyerFullName,
        buyer_platform_email: buyerWalletEmail,
        steps: [
          'Your money is held by the exchange, not released to the seller.',
          'The ticket is already in the exchange\u2019s account: the seller transferred it in and we verified it before this listing went live.',
          `After payment, we transfer the ticket to ${buyerFullName} at the account email you gave, and you accept it in your own ticket account.`,
          'The seller is paid once that transfer to you is verified.',
        ],
      } : { method: listing.delivery_method || 'transfer_in' },
    });
  } catch (err) { return serverError(err); }
};
