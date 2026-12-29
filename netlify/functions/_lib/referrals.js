'use strict';
/**
 * Build 18 (2026-12-29): member referral. Terms (Scott,
 * 2026-12-29): when a member's referred new member completes a
 * transaction, the referrer earns ONE fee-free transaction (the
 * 14% buyer fee waived on one future transaction where they are
 * the buyer).
 *
 * Mechanics:
 * - Each member's referral code is their user id; the link is
 *   https://myplanschanged.com/app/?ref=<user id>. A signup
 *   through it records users.referred_by and a referrals row.
 * - A completed transaction = an order whose delivery confirmed
 *   (status payout_ready or beyond) AND whose performance has
 *   passed. The credit lands at that moment: the sweep settles
 *   it, sets referrals.credited_at, and increments the
 *   referrer's referral_credit_count. One credit per referred
 *   member, ever (referred_id is UNIQUE).
 * - Redemption is automatic at checkout: a buyer holding a
 *   credit gets the fee waived by the credit UNLESS the
 *   first-transaction-free waiver also applies to that order, in
 *   which case the first-transaction waiver is the one used and
 *   the credit stays banked (the two never stack; both waive the
 *   whole fee, so the better single waiver is the same dollars,
 *   and the credit is worth more later). The credit is consumed
 *   when the order is created (orders.referral_credit_used) and
 *   restored if the hold expires unpaid.
 * - Credits never expire and have no cash value.
 * - Invitation: when a member's own transaction completes
 *   (delivery confirms), each party gets ONE email inviting them
 *   to refer, separate from the review prompt, once per
 *   completed transaction per party (referral_invites).
 */
const db = require('./db');
const mailer = require('./mailer');
const { firstTransactionWaiverApplies, FEE_BPS } = require('./money');
const { eventEndAnchorMs } = require('./event-time');

const BASE = 'https://myplanschanged.com';

function referralLink(userId) { return `${BASE}/app/?ref=${userId}`; }

/** Record the referrer on a brand-new signup. No-ops for
 *  existing users, self-referral, or an unknown code. */
async function recordReferral(newUser, referrerId) {
  try {
    if (!newUser || !referrerId || referrerId === newUser.id) return false;
    if (newUser.referred_by) return false;
    const referrer = await db.get('SELECT id FROM users WHERE id = ?', referrerId);
    if (!referrer) return false;
    await db.run('UPDATE users SET referred_by = ? WHERE id = ?', referrerId, newUser.id);
    await db.run(
      `INSERT INTO referrals (id, referrer_id, referred_id, created_at) VALUES (?,?,?,?)
       ON CONFLICT(referred_id) DO NOTHING`,
      db.newId('ref'), referrerId, newUser.id, db.now()
    );
    return true;
  } catch { return false; }
}

/** The waiver decision for a checkout: which single waiver, if
 *  any, zeroes this buyer's fee, and whether a referral credit
 *  is consumed by it. Pure; harness-tested. */
function decideWaiver(buyer, nowMs) {
  const firstTx = firstTransactionWaiverApplies(!buyer.first_transaction_completed, nowMs);
  const credits = Number(buyer.referral_credit_count || 0);
  if (firstTx) return { waived: true, source: 'first_transaction', useCredit: false };
  if (credits > 0) return { waived: true, source: 'referral_credit', useCredit: true };
  return { waived: false, source: null, useCredit: false };
}

/** Consume one credit for an order being created. Returns true
 *  when a credit was actually taken. */
async function consumeCredit(buyerId, orderId) {
  const r = await db.run(
    'UPDATE users SET referral_credit_count = referral_credit_count - 1 WHERE id = ? AND referral_credit_count > 0',
    buyerId
  );
  if (!r || r.changes === 0) return false;
  await db.run('UPDATE orders SET referral_credit_used = 1 WHERE id = ?', orderId);
  return true;
}

/** Give a consumed credit back (hold expired, payment failed). */
async function restoreCredit(order) {
  if (!order || !order.referral_credit_used) return false;
  const flipped = await db.run('UPDATE orders SET referral_credit_used = 0 WHERE id = ? AND referral_credit_used = 1', order.id);
  if (!flipped || flipped.changes === 0) return false;
  await db.run('UPDATE users SET referral_credit_count = referral_credit_count + 1 WHERE id = ?', order.buyer_id);
  return true;
}

/** Sweep leg: award credits for referred members whose orders
 *  have fully settled (delivery confirmed and performance
 *  passed). One per referred member. */
async function settleReferralCredits(nowMs) {
  const pending = await db.all('SELECT * FROM referrals WHERE credited_at IS NULL');
  const out = { pending: pending.length, awarded: 0 };
  for (const ref of pending) {
    const order = await db.get(
      `SELECT o.id FROM orders o JOIN listings l ON l.id = o.listing_id
        WHERE o.buyer_id = ? AND o.status IN ('payout_ready','paid_out','verified')
        ORDER BY o.created_at ASC LIMIT 1`,
      ref.referred_id
    );
    if (!order) continue;
    const full = await db.get(
      `SELECT l.* FROM orders o JOIN listings l ON l.id = o.listing_id WHERE o.id = ?`, order.id);
    const end = eventEndAnchorMs(full);
    if (!Number.isFinite(end) || nowMs < end) continue;
    const flipped = await db.run('UPDATE referrals SET credited_at = ? WHERE id = ? AND credited_at IS NULL', db.now(), ref.id);
    if (!flipped || flipped.changes === 0) continue;
    await db.run('UPDATE users SET referral_credit_count = referral_credit_count + 1 WHERE id = ?', ref.referrer_id);
    out.awarded += 1;
  }
  return out;
}

/** The referral invitation that rides alongside (separately
 *  from) the review prompt when a transaction's delivery
 *  confirms. Once per completed transaction per party. */
async function sendReferralInvites(order, listing, buyer, seller) {
  const out = { sent: 0 };
  const parties = [
    { party: 'buyer', user: buyer },
    { party: 'seller', user: seller },
  ];
  for (const { party, user } of parties) {
    if (!user || !user.email || !user.id) continue;
    try {
      const already = await db.get('SELECT id FROM referral_invites WHERE order_id = ? AND party = ?', order.id, party);
      if (already) continue;
      const text =
        `Your ${listing.event_name} transaction is complete.\n\n` +
        `If you know someone whose plans change, send them your referral link:\n${referralLink(user.id)}\n\n` +
        `When a new member who joins through your link completes a transaction, you earn one fee-free transaction: the buyer fee is waived on one future purchase where you are the buyer. One credit per referred member, no cash value, and it never expires.\n\n` +
        `Changed Plans`;
      const r = await mailer.sendMail({
        to: user.email,
        subject: 'Refer a friend, earn a fee-free transaction',
        text,
      });
      if (!r.sent) continue;
      await db.run('INSERT INTO referral_invites (id, order_id, party, sent_at) VALUES (?,?,?,?)',
        db.newId('rinv'), order.id, party, db.now());
      out.sent += 1;
    } catch { /* the invite never blocks the confirmation flow */ }
  }
  return out;
}

module.exports = {
  referralLink, recordReferral, decideWaiver, consumeCredit, restoreCredit,
  settleReferralCredits, sendReferralInvites, FEE_BPS,
};
