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
 */
const db = require('./db');
const { transitionOrder } = require('./state');
const { formatCents } = require('./money');
const { REFUND_TRIGGERS } = require('./state-rules');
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
 * admin. `purchaserFault` is the admin's assertion, for the no_admission
 * trigger only, that the venue turned the buyer away because of the
 * buyer's own act or omission: section 6-1-718(2)(b) writes that case
 * OUT of the refund duty, so the statutory path refuses it (the desk
 * may still decide a Code remedy separately, on the record).
 *
 * Returns { refund_id, amount_cents, trigger, recovery } where recovery
 * is null unless the seller had already been paid out.
 */
async function issueRefund({ order, trigger, actor, note, purchaserFault }) {
  const t = REFUND_TRIGGERS[trigger];
  if (!t) {
    throw refundError(
      `Unknown refund trigger '${trigger}'. Valid triggers: ${Object.keys(REFUND_TRIGGERS).join(', ')}.`,
      400
    );
  }
  if (!REFUNDABLE_STATES.includes(order.status)) {
    throw refundError(`Order is '${order.status}'; no refund can be issued from that state.`, 409);
  }
  if (trigger === 'no_admission' && purchaserFault) {
    throw refundError(
      'Section 6-1-718(2)(b) excepts non-admission due to the purchaser\u2019s own act or omission ' +
      'from the refund duty, so the statutory refund does not issue on that assertion. ' +
      'Record the facts on the dispute instead.',
      409
    );
  }
  if (!order.stripe_payment_intent_id) {
    throw refundError('Order has no Stripe payment intent on file; there is nothing to refund against.', 409);
  }

  const amountCents = order.total_cents;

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
        `${formatCents(payout.amount_cents)} to be recovered from the seller; the exchange funds the buyer refund now.`);
      recovery = { payout_id: payout.id, due_cents: payout.amount_cents };
    }
  }

  await db.run(
    'UPDATE orders SET refund_trigger = ?, refund_amount_cents = ?, refund_reason = ?, updated_at = ? WHERE id = ?',
    trigger, amountCents, t.label, db.now(), order.id
  );
  await transitionOrder(order.id, 'refund_pending', actor,
    `${t.label}. Full refund of ${formatCents(amountCents)} (ticket price and buyer fee) initiated.` +
    (note ? ` ${note}` : ''));

  const refund = await stripe.createRefund(order.stripe_payment_intent_id);
  return { refund_id: refund.id, amount_cents: amountCents, trigger, recovery };
}

module.exports = { REFUNDABLE_STATES, issueRefund };
