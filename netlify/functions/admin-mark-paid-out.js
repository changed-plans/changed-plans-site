'use strict';
/**
 * POST /api/admin/mark-paid-out — record a manual seller payout.
 * Admin-gated (role='admin'; the paying admin's name goes in the audit
 * log). Body: { order_id, external_ref }
 *
 * Launch model (Scott's decision): seller payout is MANUAL — paid from the
 * LLC business bank account (Zelle/ACH/check) after verification, and the
 * bank reference is recorded here as the audit trail. Only an order in
 * PAYOUT_READY with a pending payout row can be marked paid out.
 * Completing an order also completes the buyer's "first transaction"
 * (relevant to the first-transaction-free fee waiver on their NEXT order —
 * a completed first purchase means the waiver has been used).
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, notFound, conflict, parseBody, serverError } = require('./_lib/http');
const { transitionOrder, transitionListing } = require('./_lib/state');
const auth = require('./_lib/auth');
const mailer = require('./_lib/mailer');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  const b = parseBody(event);
  if (!b || !b.order_id || !b.external_ref) {
    return badRequest('order_id and external_ref (the bank/Zelle reference) are required.');
  }
  const actor = admin.display_name || admin.email;
  const order = await db.get('SELECT * FROM orders WHERE id = ?', b.order_id);
  if (!order) return notFound('Order not found.');
  if (order.status !== 'payout_ready') {
    return conflict(`Order is '${order.status}', not 'payout_ready'. Verify the transfer first.`);
  }
  const payout = await db.get("SELECT * FROM payouts WHERE order_id = ? AND status = 'pending'", order.id);
  if (!payout) return conflict('No pending payout row for this order.');
  // DIRECTED SHARE payout hold: a wallet share stays revocable until
  // the ticket is used, so these payouts carry hold_until (performance
  // end, set when the payout row was created). Releasing early would
  // pay for a ticket the seller can still take back; the hold is the
  // control, and this refusal is its enforcement.
  if (payout.hold_until && Date.parse(payout.hold_until) > Date.now()) {
    return conflict(
      `This payout is held until ${payout.hold_until}. It is a directed share payout: ` +
      'the seller is paid after the performance, because a wallet share can be taken back until the ticket is used. ' +
      'It cannot be released before then.'
    );
  }

  try {
    await db.run("UPDATE payouts SET status = 'sent', external_ref = ?, updated_at = ? WHERE id = ?",
      b.external_ref, db.now(), payout.id);
    await db.audit('payout', payout.id, 'pending', 'sent', actor, `Manual bank payout, ref ${b.external_ref}`);
    await transitionOrder(order.id, 'paid_out', actor, `Seller paid manually (ref ${b.external_ref})`);
    await transitionListing(order.listing_id, 'closed', actor, 'Order complete');
    await db.run('UPDATE users SET first_transaction_completed = 1 WHERE id = ?', order.buyer_id);

    // Seller thank-you (2026-12-16): the payout is recorded, so the
    // seller's side of the transaction is complete. This is the
    // site's post-transaction thank-you to the seller, and it carries
    // the review ask. A failed email never fails the payout record:
    // the mailer never throws, and the send is logged either way,
    // the barter notify pattern.
    try {
      const seller = await db.get('SELECT email FROM users WHERE id = ?', order.seller_id);
      const listing = await db.get('SELECT event_name FROM listings WHERE id = ?', order.listing_id);
      if (seller && seller.email && listing) {
        const r = await mailer.sendMail({
          to: seller.email,
          subject: `Thank you. Your ${listing.event_name} payout is recorded`,
          text:
            `Thank you for selling through myplanschanged.com. Your payout for ${listing.event_name} has been recorded (reference ${b.external_ref}), and your order is complete.\n\n` +
            'If we did right by you, would you write a short review? It takes a minute, and a few honest words from a real seller help the next fan trust the exchange.\n\n' +
            'Write a review: https://myplanschanged.com/app/reviews.html\n\n' +
            'Face value or less, never above.',
        });
        console.log(`[thankyou] seller -> ${seller.email}: ${JSON.stringify(r)}`);
      }
    } catch (mailErr) { console.error('[thankyou] seller send failed:', mailErr); }

    return ok({ order_id: order.id, status: 'paid_out', payout_id: payout.id, external_ref: b.external_ref });
  } catch (err) { return serverError(err); }
};
