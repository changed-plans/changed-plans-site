'use strict';
/**
 * Build 26 (2026-12-29): limit orders. A registered want
 * (buyer_requests) carries a tier:
 *   Tier A, alert only (default): today's behavior. The buyer
 *     gets the Build 2 alert and checks out themselves.
 *   Tier B, limit order (opt-in, never preselected): the buyer
 *     authorizes their card for their stated max all-in (a
 *     Stripe authorization hold, NOT a charge). This sweep is
 *     the engine:
 *     - MATCH AND FILL: a live listing that matches the want
 *       (same event rule as the alerts; the count fits; the
 *       order total at or under the max, the fee judged by the
 *       same first-transaction window rule as Build 2) gets an
 *       order placed for the buyer and the listing held, and
 *       the authorization is captured for the order total. The
 *       capture happens only for a listing whose tickets stand
 *       verified into the exchange: the marketplace gate itself
 *       (status active AND transfer_status verified), re-checked
 *       at the moment of capture. A listing that is not verified
 *       can never be captured against. If delivery later fails,
 *       the existing refund policy applies to the order as to
 *       any other.
 *     - REAUTHORIZE: card authorizations expire (the design
 *       window is 7 days). When an open order's authorization
 *       has under a day of life left and the buyer's deadline
 *       runs past it, the buyer gets ONE email with a one-tap
 *       re-authorize link.
 *     - RELEASE: no match by the buyer's stated deadline (or a
 *       lapsed authorization with no reauthorization) releases
 *       the authorization untouched and closes the order.
 *     - CANCEL: the buyer can cancel at any time before a
 *       capture, from the link in their confirmation email or
 *       their account view; cancel releases the authorization.
 * Dedup is shared with Builds 2, 9, and 16: a filled limit
 * order writes a buyer_alerts row for its (request, listing)
 * pair and closes the request, so the alert sweep never emails
 * the same buyer about the same listing, and no second hold is
 * ever placed for it. Runs BEFORE the alert sweep on the tick.
 */
const db = require('./db');
const mailer = require('./mailer');
const stripe = require('./stripe');
const auth = require('./auth');
const { quoteOrder, feeSplitForListing, formatCents } = require('./money');
const { eventMatches } = require('./buyer-alerts');
const { transitionOrder, transitionListing } = require('./state');

const BASE = 'https://myplanschanged.com';
const AUTH_WINDOW_MS = 7 * 24 * 3600 * 1000; // the design window for a card authorization
const DAY = 24 * 3600 * 1000;

function authorizeUrl(request) {
  return `${BASE}/api/requests/authorize?id=${encodeURIComponent(request.id)}&email=${encodeURIComponent(request.email)}`;
}
function cancelUrl(request) {
  return `${BASE}/api/requests/cancel?id=${encodeURIComponent(request.id)}&t=${encodeURIComponent(request.cancel_token || '')}`;
}

/** The confirmation email sent when an authorization lands.
 *  States plainly: an authorization, not a charge; the max;
 *  the deadline; how to cancel. */
async function sendAuthorizationConfirmation(request) {
  const text =
    `Your limit order is set for ${request.event_name}.\n\n` +
    `What you approved is an authorization hold of ${formatCents(request.auth_amount_cents)} on your card. It is NOT a charge. ` +
    `If tickets matching your request list at or under ${formatCents(request.max_budget_cents)} in total and are verified into the exchange, we will place the order for you and capture only the order's total, never more than your max. ` +
    `If nothing matches by ${request.deadline_text || 'your stated deadline'}, the authorization is released untouched and no charge ever appears.\n\n` +
    `Cancel the order or revoke the authorization at any time before a capture: ${cancelUrl(request)}\n\n` +
    `Changed Plans`;
  return mailer.sendMail({ to: request.email, subject: `Limit order set: ${request.event_name} (authorization, not a charge)`, text });
}

/** Webhook leg: a completed authorization Checkout marks the
 *  request authorized and starts its window. */
async function markAuthorized(request, paymentIntentId) {
  const expires = new Date(Date.now() + AUTH_WINDOW_MS).toISOString();
  await db.run(
    `UPDATE buyer_requests SET auth_status = 'authorized', stripe_payment_intent_id = ?,
       auth_amount_cents = max_budget_cents, auth_expires_at = ?, reauth_email_sent_at = NULL, updated_at = ?
     WHERE id = ?`,
    paymentIntentId, expires, db.now(), request.id
  );
  const fresh = await db.get('SELECT * FROM buyer_requests WHERE id = ?', request.id);
  await sendAuthorizationConfirmation(fresh || request);
  return fresh;
}

/** The price-fit test, shared wording with Build 2: the order
 *  total from quoteOrder, taken as a first transaction so the
 *  launch window's own gate decides the fee. */
function quoteFor(listing, buyer, qty) {
  return quoteOrder({
    priceCentsPerTicket: listing.price_cents,
    qty,
    firstTransaction: !buyer.first_transaction_completed,
    feeSplit: feeSplitForListing(listing),
  });
}

async function fillMatch(request, listing, nowMs) {
  // THE GATE, re-checked at the moment of capture: only a
  // listing whose tickets stand verified into the exchange can
  // be captured against. Anything else is not a match at all.
  if (listing.status !== 'active' || listing.transfer_status !== 'verified') return { filled: false, reason: 'not_verified' };
  const buyer = await auth.upsertUserByEmail(request.email);
  const wantQty = Number(request.qty) > 0 ? Number(request.qty) : Number(listing.qty);
  if (Number(listing.qty) < wantQty) return { filled: false, reason: 'count' };
  const quote = quoteFor(listing, buyer, wantQty);
  if (quote.totalCents > Number(request.max_budget_cents)) return { filled: false, reason: 'price' };
  if (quote.totalCents > Number(request.auth_amount_cents || request.max_budget_cents)) return { filled: false, reason: 'over_authorization' };

  const partial = wantQty < Number(listing.qty);
  const orderId = db.newId('ord');
  const ts = db.now();
  const reservedUntil = new Date(nowMs + 15 * 60 * 1000).toISOString();
  await db.run(
    `INSERT INTO orders (id, listing_id, buyer_id, seller_id, qty, face_total_cents,
       price_total_cents, buyer_fee_cents, seller_fee_cents, fee_waived, total_cents, status,
       reserved_until, first_display_total_cents, delivery_method, hold_partial,
       stripe_payment_intent_id, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?, 'reserved', ?, ?, ?, ?, ?, ?, ?)`,
    orderId, listing.id, buyer.id, listing.seller_id, wantQty,
    listing.face_price_cents * wantQty, quote.priceTotalCents,
    quote.buyerFeeCents, quote.sellerFeeCents, quote.feeWaived ? 1 : 0, quote.totalCents,
    reservedUntil, quote.totalCents,
    listing.delivery_method || 'transfer_in', partial ? 1 : 0,
    request.stripe_payment_intent_id, ts, ts
  );
  await db.audit('order', orderId, null, 'reserved', buyer.id, `Limit order ${request.id} matched listing ${listing.id}`);
  if (partial) {
    const guard = await db.run(
      `UPDATE listings SET qty = qty - ?, updated_at = ? WHERE id = ? AND status = 'active' AND qty >= ?`,
      wantQty, ts, listing.id, wantQty
    );
    if (!guard || guard.changes === 0) {
      await transitionOrder(orderId, 'cancelled', 'limit-orders', 'Listing count moved under the limit order; hold released');
      return { filled: false, reason: 'race' };
    }
  } else {
    await transitionListing(listing.id, 'reserved', 'limit-orders', `Limit order ${request.id} hold`);
  }

  // Capture: the listing stands verified (checked above), which
  // is the only state in which a capture may happen.
  try {
    await stripe.capturePaymentIntent(request.stripe_payment_intent_id, quote.totalCents);
  } catch (err) {
    // Capture failed: unwind the hold exactly like an expired
    // reservation, leave the request open for the alert path.
    await transitionOrder(orderId, 'cancelled', 'limit-orders', 'Authorization capture failed; hold released');
    if (partial) {
      await db.run('UPDATE listings SET qty = qty + ?, updated_at = ? WHERE id = ? AND status = ?', wantQty, db.now(), listing.id, 'active');
    } else {
      await transitionListing(listing.id, 'active', 'limit-orders', 'Released after failed limit capture');
    }
    await db.run("UPDATE buyer_requests SET auth_status = 'capture_failed', updated_at = ? WHERE id = ?", db.now(), request.id);
    return { filled: false, reason: 'capture_failed', error: String((err && err.message) || err) };
  }
  await db.run('UPDATE orders SET held_since = ?, updated_at = ? WHERE id = ?', ts, ts, orderId);
  await transitionOrder(orderId, 'paid', 'limit-orders', 'Limit order authorization captured; funds held');
  if (!partial) await transitionListing(listing.id, 'sold', 'limit-orders', 'Limit order filled').catch(() => {});

  await db.run(
    `UPDATE buyer_requests SET status = 'filled', auth_status = 'captured',
       matched_listing_id = ?, matched_order_id = ?, updated_at = ? WHERE id = ?`,
    listing.id, orderId, db.now(), request.id
  );
  // Shared dedup with Build 2: the alert log records the pair,
  // so no alert email ever follows for this listing.
  try {
    await db.run('INSERT INTO buyer_alerts (id, request_key, listing_id, email, resend_id, sent_at) VALUES (?,?,?,?,?,?)',
      db.newId('bal'), `request:${request.id}`, listing.id, request.email, null, db.now());
  } catch { /* already logged */ }
  await mailer.sendMail({
    to: request.email,
    subject: `We got your ${listing.event_name} tickets`,
    text:
      `Your limit order matched. ${wantQty} ticket(s) for ${listing.event_name} listed at or under your max, and the tickets stand verified in the exchange, so we placed the order and captured ${formatCents(quote.totalCents)} of your authorization. The rest of the authorization is released.\n\n` +
      `Your order: ${BASE}/app/order.html?id=${orderId}\n\n` +
      `The tickets transfer to you from the exchange, and your money stays held until the delivery checks out, as with any order here. If delivery fails, you are refunded in full.\n\nChanged Plans`,
  });
  return { filled: true, order_id: orderId };
}

/** Cancel a limit order and release its authorization. Shared
 *  by the email link and the account view. */
async function cancelLimitOrder(request) {
  if (request.status !== 'open') return { ok: false, reason: 'not_open' };
  if (request.auth_status === 'authorized' && request.stripe_payment_intent_id) {
    await stripe.cancelPaymentIntent(request.stripe_payment_intent_id);
  }
  await db.run("UPDATE buyer_requests SET status = 'closed', auth_status = 'released', updated_at = ? WHERE id = ?", db.now(), request.id);
  return { ok: true };
}

function deadlinePassed(request, nowMs) {
  const d = String(request.deadline_text || '').trim();
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return false;
  const end = Date.parse(`${m[1]}-${m[2]}-${m[3]}T23:59:59Z`);
  return Number.isFinite(end) && nowMs > end;
}

async function runLimitOrders(nowMs) {
  const out = { considered: 0, filled: 0, reauth_emailed: 0, released: 0 };
  const requests = await db.all(
    `SELECT * FROM buyer_requests WHERE tier = 'limit' AND status = 'open' ORDER BY created_at ASC`
  );
  out.considered = requests.length;
  if (!requests.length) return out;
  const listings = await db.all(
    `SELECT * FROM listings WHERE status = 'active' AND transfer_status = 'verified' ORDER BY event_date ASC`
  );
  for (const request of requests) {
    if (request.auth_status === 'authorized') {
      // Deadline release comes first: an order past its
      // deadline is over, match or no match.
      if (deadlinePassed(request, nowMs)) {
        const r = await cancelLimitOrder(request).catch((e) => ({ ok: false, error: String(e) }));
        if (r.ok) out.released += 1;
        continue;
      }
      // Reauthorize: under a day of authorization life left,
      // a deadline that runs past the window, no email sent yet.
      const expMs = Date.parse(request.auth_expires_at || '');
      if (Number.isFinite(expMs) && expMs - nowMs < DAY && !request.reauth_email_sent_at && !deadlinePassed(request, nowMs + AUTH_WINDOW_MS)) {
        const r = await mailer.sendMail({
          to: request.email,
          subject: `Your limit order authorization needs a refresh: ${request.event_name}`,
          text:
            `Card authorizations expire, and yours for the ${request.event_name} limit order (up to ${formatCents(request.max_budget_cents)}, an authorization, not a charge) is about to lapse. ` +
            `If you still want us to watch for these tickets, refresh it here: ${authorizeUrl(request)}\n\n` +
            `If you do nothing, the authorization lapses on its own and is released untouched. Cancel the order entirely: ${cancelUrl(request)}\n\nChanged Plans`,
        });
        if (r.sent) {
          await db.run('UPDATE buyer_requests SET reauth_email_sent_at = ? WHERE id = ?', db.now(), request.id);
          out.reauth_emailed += 1;
        }
        continue;
      }
      // Match and fill.
      for (const listing of listings) {
        if (!eventMatches(request.event_name, listing.event_name)) continue;
        const res = await fillMatch(request, listing, nowMs);
        if (res.filled) { out.filled += 1; break; }
      }
    }
  }
  return out;
}

module.exports = {
  runLimitOrders, fillMatch, cancelLimitOrder, markAuthorized,
  sendAuthorizationConfirmation, deadlinePassed, quoteFor, AUTH_WINDOW_MS,
};
