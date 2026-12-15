'use strict';
/**
 * refunds.js — issue a full refund on an order, against a named trigger.
 *
 * Built for the Colorado statutory duty (C.R.S. section 6-1-718(2); see
 * _lib/state-rules.js), and usable wherever the Code's own made-whole
 * promise (Code #6/#7) calls for the same remedy. The refund is always
 * the FULL amount the buyer paid, ticket price AND buyer fee: the Code
 * commitment is broader than the statute's "ticket price" wording and
 * governs (Scott's ruling, 2026-12-01; the counsel question on the
 * statutory wording is deferred, never narrowed here).
 *
 * The trigger set is resolved from the ORDER'S OWN state rules (added
 * 2026-12-03 for California, Cal. Bus. & Prof. Code section 22507): a
 * Colorado order answers to the four C.R.S. triggers, a California
 * order to the section 22507 pair (cancelled, with its 30-day clock;
 * postponed, on the purchaser's request, with the seller payout not
 * final until the request window resolves). A Massachusetts order
 * (added 2026-12-13) answers to the four M.G.L. c. 140, section
 * 185D(b) triggers, where the purchaser-fault exception rides on
 * non-delivery rather than non-admission. A New York order (added
 * 2026-12-14) answers to the Arts & Cult. Aff. Law section 25.07(2)
 * triggers (cancelled; no admission, with counterfeit and
 * issuer-canceled tickets folded into it and the purchaser-fault
 * exception on that trigger; description mismatch, with the
 * buyer-approved-substitution exception), plus the section 25.10(2)
 * trigger (the ticket cannot be supplied at the contracted price),
 * which carries a 10 business day clock from the purchaser's
 * request. An order whose state has
 * no statutory refund entry falls back to the Colorado trigger set,
 * which is the Code-remedy vocabulary the desk already uses.
 *
 * Mechanics, on the existing rails only:
 *   order -> REFUND_PENDING (trigger + amount recorded on the order)
 *   Stripe refund issued against the order's payment intent
 *   the charge.refunded webhook completes REFUND_PENDING -> REFUNDED
 *   and voids a still-pending payout, exactly as it already does.
 *
 * Cancellation after payout (the hard case): when the seller has
 * already been paid (order PAID_OUT, payout 'sent'), the exchange funds
 * the buyer's refund immediately and records the recovery against the
 * seller on the payout row itself (recovery_due_cents +
 * recovery_status='due'), with audit rows on both the payout and the
 * order. The desk queue surfaces open recoveries; collecting them is a
 * desk action against that record, the same manual-bank model as the
 * payout itself. The buyer's refund never waits on the seller.
 *
 * Fee split on a CANCELLATION (2026-12-05): no fee is kept on a
 * cancelled event, on either side. The buyer is refunded everything
 * they paid (price + their fee share), as always. The seller's share
 * is returned to the seller as well: when the payout is still pending
 * it is voided whole by the refund webhook, so the share is never
 * withheld at all; when the seller was already paid, the recovery is
 * the NET payout only (price minus the share), so the exchange keeps
 * none of the fee and the seller is not out the share either. The
 * returned share is named on the refund result and the order's
 * transition note, so the desk sees the whole wash on the record.
 */
const db = require('./db');
const { transitionOrder } = require('./state');
const { formatCents } = require('./money');
const { REFUND_TRIGGERS, rulesForListing, refundDueBy } = require('./state-rules');
const stripe = require('./stripe');

/** States from which money can still go back to the buyer. */
const REFUNDABLE_STATES = ['paid', 'transfer_pending', 'verified', 'payout_ready', 'paid_out'];

function refundError(message, httpStatus) {
  const err = new Error(message);
  err.httpStatus = httpStatus;
  return err;
}

/**
 * Issue the refund. `order` is the full orders row. `actor` is the named
 * admin. `purchaserFault` is the admin's assertion, for a trigger that
 * carries the purchaser-fault exception, that the venue turned the
 * buyer away because of the buyer's own act or omission: section
 * 6-1-718(2)(b) writes that case OUT of the refund duty, so the
 * statutory path refuses it (the desk may still decide a Code remedy
 * separately, on the record). `substitutionApproved` is the parallel
 * assertion for New York's description trigger: section 25.07(2)
 * writes a substitution the purchaser approved in advance OUT of the
 * description duty, and the statutory path refuses that too.
 *
 * Returns { refund_id, amount_cents, trigger, recovery, refund_due_by,
 * payout_finality, seller_fee_returned_cents } where recovery is null
 * unless the seller had already been paid out, refund_due_by is set
 * only for a trigger with a clock (California's cancelled event, 30
 * calendar days; New York's cannot-supply trigger, 10 business days),
 * payout_finality is set only for California's postponed trigger, and
 * seller_fee_returned_cents is set only on a cancellation where the
 * seller carried a share of the fee.
 */
async function issueRefund({ order, trigger, actor, note, purchaserFault, substitutionApproved }) {
  // The order's own state rules name the trigger set. The listing is
  // fetched for its state; an order with no resolvable state rules
  // falls back to the Colorado set, as before.
  const listing = order.listing_id
    ? await db.get('SELECT * FROM listings WHERE id = ?', order.listing_id)
    : null;
  const rules = rulesForListing(listing);
  const triggers = rules && rules.statutoryRefund ? rules.statutoryRefund.triggers : REFUND_TRIGGERS;
  const t = triggers[trigger];
  if (!t) {
    throw refundError(
      `Unknown refund trigger '${trigger}'. Valid triggers: ${Object.keys(triggers).join(', ')}.`,
      400
    );
  }
  if (!REFUNDABLE_STATES.includes(order.status)) {
    throw refundError(`Order is '${order.status}'; no refund can be issued from that state.`, 409);
  }
  if (t.purchaserFaultException && purchaserFault) {
    throw refundError(
      `${t.label} excepts non-admission due to the purchaser\u2019s own act or omission ` +
      'from the refund duty, so the statutory refund does not issue on that assertion. ' +
      'Record the facts on the dispute instead.',
      409
    );
  }
  if (t.buyerApprovedSubstitutionException && substitutionApproved) {
    throw refundError(
      `${t.label} excepts a ticket that does not conform to its description where ` +
      'the purchaser approved the substitution in advance, so the statutory refund ' +
      'does not issue on that assertion. Record the facts on the dispute instead.',
      409
    );
  }
  if (!order.stripe_payment_intent_id) {
    throw refundError('Order has no Stripe payment intent on file; there is nothing to refund against.', 409);
  }

  const amountCents = order.total_cents;

  // The seller's share of the fee on this order (zero under the
  // standard split and on orders written before the split existed).
  // On a cancellation it is returned to the seller (see the header):
  // the exchange keeps no fee on a cancelled event.
  const sellerFeeCents = order.seller_fee_cents || 0;
  const sellerFeeReturnedCents = (trigger === 'event_cancelled' && sellerFeeCents > 0)
    ? sellerFeeCents
    : null;

  // Cancellation after payout: record the seller recovery FIRST, so the
  // ledger never shows the refund without its recovery beside it.
  let recovery = null;
  if (order.status === 'paid_out') {
    const payout = await db.get('SELECT * FROM payouts WHERE order_id = ?', order.id);
    if (payout && payout.status === 'sent') {
      await db.run(
        'UPDATE payouts SET recovery_due_cents = ?, recovery_status = ?, updated_at = ? WHERE id = ?',
        payout.amount_cents, 'due', db.now(), payout.id
      );
      await db.audit('payout', payout.id, 'sent', 'sent', actor,
        `Seller recovery due: order ${order.id} refunded after payout (${t.label}). ` +
        `${formatCents(payout.amount_cents)} to be recovered from the seller; the exchange funds the buyer refund now.` +
        (sellerFeeReturnedCents
          ? ` The recovery is the net payout only: the seller's share of the fee (${formatCents(sellerFeeReturnedCents)}) ` +
            'is returned to the seller, because no fee is kept on a cancelled event.'
          : ''));
      recovery = { payout_id: payout.id, due_cents: payout.amount_cents };
    }
  }

  // California's postponed-event rule (section 22507): the seller
  // payout is NOT final until the refund-request window resolves. When
  // the seller has not been paid yet, the pending payout row carries
  // that fact on the record, so the desk does not treat the payout as
  // the seller's money while a buyer's request can still land. (When
  // the seller WAS already paid, the recovery block above is the same
  // rule from the other side: the exchange funds the refund and the
  // recovery is due from the seller.)
  let payoutFinality = null;
  if (t.payoutNotFinalUntilRequestWindowResolves) {
    payoutFinality = 'not_final_until_request_window_resolves';
    if (order.status !== 'paid_out') {
      const payout = await db.get('SELECT * FROM payouts WHERE order_id = ?', order.id);
      if (payout && payout.status === 'pending') {
        await db.audit('payout', payout.id, 'pending', 'pending', actor,
          `Payout not final: order ${order.id} is on a postponed event (${t.label}). ` +
          'The payout does not become final until the refund-request window resolves.');
      }
    }
  }

  // The statutory clock, when the trigger carries one (California's
  // cancelled event: full refund due within 30 days; New York's
  // cannot-supply trigger: all monies due within 10 business days of
  // the purchaser's request). Recorded on the order's transition
  // note so the deadline is on the record, and returned to the desk
  // with the refund.
  const dueBy = refundDueBy(listing, trigger);

  await db.run(
    'UPDATE orders SET refund_trigger = ?, refund_amount_cents = ?, refund_reason = ?, updated_at = ? WHERE id = ?',
    trigger, amountCents, t.label, db.now(), order.id
  );
  await transitionOrder(order.id, 'refund_pending', actor,
    `${t.label}. Full refund of ${formatCents(amountCents)} (ticket price and buyer fee) initiated.` +
    (sellerFeeReturnedCents
      ? ` The seller's share of the fee (${formatCents(sellerFeeReturnedCents)}) is returned to the seller: no fee is kept on a cancelled event.`
      : '') +
    (dueBy ? ` Statutory clock: the full refund is due by ${dueBy}.` : '') +
    (payoutFinality ? ' Seller payout is not final until the refund-request window resolves.' : '') +
    (note ? ` ${note}` : ''));

  const refund = await stripe.createRefund(order.stripe_payment_intent_id);
  return {
    refund_id: refund.id, amount_cents: amountCents, trigger, recovery,
    refund_due_by: dueBy, payout_finality: payoutFinality,
    seller_fee_returned_cents: sellerFeeReturnedCents,
  };
}

module.exports = { REFUNDABLE_STATES, issueRefund };
