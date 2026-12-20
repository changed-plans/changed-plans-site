'use strict';
/**
 * POST /api/admin/refund-order — the desk's refund action.
 * Admin-gated (role='admin'; the acting admin's name goes in the audit
 * log). Body: { order_id, trigger, note?, purchaser_fault?,
 * substitution_approved? }
 *
 * `trigger` is resolved against the ORDER'S OWN state rules (see
 * _lib/state-rules.js): for a Colorado order, one of the four C.R.S.
 * section 6-1-718(2) triggers (event_cancelled, no_admission,
 * counterfeit, description_mismatch); for a California order, one of
 * the Cal. Bus. & Prof. Code section 22507 triggers (event_cancelled,
 * with the 30-day clock, or event_postponed, on the purchaser's
 * request); for a Massachusetts order, one of the four M.G.L. c. 140,
 * section 185D(b) triggers (event_cancelled, no_admission,
 * not_delivered, description_mismatch), with the purchaser's-own-act
 * exception riding on not_delivered; for a New York order, one of
 * the Arts & Cult. Aff. Law section 25.07(2) triggers
 * (event_cancelled, no_admission, description_mismatch), with the
 * purchaser's-own-act exception on no_admission and the
 * buyer-approved-substitution exception on description_mismatch, or
 * the section 25.10(2) trigger (not_supplied_at_price), with its 10
 * business day clock; for a Florida order, one of the Fla. Stat.
 * section 817.36(1)(d)1 triggers (event_cancelled, no_admission,
 * delivery_failure), with the purchaser's-own-act exception on
 * no_admission. The refund is the full amount the buyer paid, buyer fee
 * included, issued through Stripe; the webhook completes the order to
 * REFUNDED when Stripe confirms. If the seller was already paid out,
 * the exchange funds the refund and a recovery against the seller is
 * recorded on the payout (see _lib/refunds.js).
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, notFound, conflict, parseBody, serverError } = require('./_lib/http');
const { issueRefund } = require('./_lib/refunds');
const auth = require('./_lib/auth');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  const b = parseBody(event);
  if (!b || !b.order_id || !b.trigger) return badRequest('order_id and trigger are required.');
  const actor = admin.display_name || admin.email;
  const order = await db.get('SELECT * FROM orders WHERE id = ?', b.order_id);
  if (!order) return notFound('Order not found.');

  try {
    const result = await issueRefund({
      order,
      trigger: b.trigger,
      actor,
      note: b.note ? String(b.note) : null,
      purchaserFault: !!b.purchaser_fault,
      substitutionApproved: !!b.substitution_approved,
    });
    return ok({
      order_id: order.id,
      status: 'refund_pending',
      refund_id: result.refund_id,
      refund_amount_cents: result.amount_cents,
      trigger: result.trigger,
      seller_recovery: result.recovery,
      refund_due_by: result.refund_due_by || null,
      payout_finality: result.payout_finality || null,
    });
  } catch (err) {
    if (err.httpStatus === 400) return badRequest(err.message);
    if (err.httpStatus === 409) return conflict(err.message);
    return serverError(err);
  }
};
