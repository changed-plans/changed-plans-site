'use strict';
/**
 * POST /api/admin/verify-transfer — the desk's core action.
 * Admin-gated (role='admin' session; the actor is the signed-in admin —
 * a named human on every action, Code #8). Body: { transfer_id, action, notes? }
 *
 * INBOUND transfers (seller -> Changed Plans), actions:
 *   mark_received : requested -> received   (ticket seen in our TM account)
 *   verify        : received  -> verified   — THE Code #4 GATE: the listing's
 *                   transfer_status becomes 'verified' and the listing goes
 *                   ACTIVE (buyable) in the same step. Not before. Verify
 *                   also refuses until the listing's delivery details have
 *                   been saved (the go-live step): the account email for
 *                   the listing's delivery route must be on file, and a
 *                   directed share listing must carry its wallet name.
 *                   Restrictions are the seller's optional declaration
 *                   and are NOT part of this gate.
 *
 * OUTBOUND transfers (Changed Plans -> buyer), actions:
 *   mark_sent     : queued -> sent          (transfer initiated to buyer)
 *   confirm       : sent   -> confirmed     — delivery verified; the order
 *                   advances TRANSFER_PENDING -> VERIFIED -> PAYOUT_READY and
 *                   the seller's payout row is created. Code #5: payout can
 *                   only exist after this moment.
 *
 * DIRECTED SHARE listings (Colorado wallet venues; delivery_method on
 * the listing) reuse the same rows with wallet meanings: the INBOUND
 * steps check the seller's wallet holding at intake (nothing transfers
 * in), and the OUTBOUND steps track the seller's share to the named
 * buyer. Confirm on a directed share order requires `proof` in the body
 * (the buyer's acceptance, evidenced by the seller's "Ticket Accepted
 * by" status) and creates the payout WITH a hold until after the
 * performance, because a share stays revocable until the ticket is used.
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, notFound, parseBody, serverError } = require('./_lib/http');
const { transitionOrder, transitionListing } = require('./_lib/state');
const { isDirectedShare, payoutReleaseAt } = require('./_lib/state-rules');
const auth = require('./_lib/auth');
const mailer = require('./_lib/mailer');
const { shareText, shareUrl } = require('./_lib/share');
const { queueSocialPost } = require('./_lib/social-posts');
const referrals = require('./_lib/referrals');

const INBOUND_FLOW = { mark_received: ['requested', 'received'], verify: ['received', 'verified'] };
const OUTBOUND_FLOW = { mark_sent: ['queued', 'sent'], confirm: ['sent', 'confirmed'] };

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  const b = parseBody(event);
  if (!b || !b.transfer_id || !b.action) return badRequest('transfer_id and action are required.');
  const actor = admin.display_name || admin.email;
  const transfer = await db.get('SELECT * FROM transfers WHERE id = ?', b.transfer_id);
  if (!transfer) return notFound('Transfer not found.');

  const flow = transfer.direction === 'inbound' ? INBOUND_FLOW : OUTBOUND_FLOW;
  const step = flow[b.action];
  if (!step) return badRequest(`Action '${b.action}' is not valid for a ${transfer.direction} transfer.`);
  if (transfer.status !== step[0]) {
    return badRequest(`Transfer is '${transfer.status}', but '${b.action}' needs '${step[0]}'.`);
  }

  // DIRECTED SHARE orders (Colorado wallet listings): the outbound
  // "transfer" is the seller sharing to the named buyer in the venue
  // wallet, and delivery is proven by the buyer's acceptance. Confirming
  // one REQUIRES the share proof (the seller's "Ticket Accepted by"
  // status, recorded as a reference: what was seen, where, and when) —
  // no proof, no confirmation, no payout. Checked before any writes.
  let shareProof = null;
  let confirmOrder = null;
  let confirmListing = null;
  if (transfer.direction === 'outbound' && b.action === 'confirm') {
    confirmOrder = await db.get('SELECT * FROM orders WHERE id = ?', transfer.order_id);
    confirmListing = confirmOrder
      ? await db.get('SELECT * FROM listings WHERE id = ?', confirmOrder.listing_id)
      : null;
    if (confirmListing && isDirectedShare(confirmListing)) {
      shareProof = String(b.proof || '').trim();
      if (shareProof.length < 4) {
        return badRequest(
          'A directed share is confirmed on its share proof: record what the seller sent showing ' +
          '"Ticket Accepted by" the buyer (for example: status screenshot received by email, Dec 20, showing the buyer name). ' +
          'No proof, no confirmation.'
        );
      }
    }
  }

  // GO-LIVE GATE (2026-12-27, Scott's ruling): an inbound verify makes
  // the listing buyable, so it runs only once the listing's delivery
  // details have been saved — the go-live step on the Sell page (or the
  // intake itself, for listings created with delivery details). Saved
  // means: the account email for the listing's delivery route is on
  // file (wallet_account_email; both routes record it in that column),
  // and a directed share listing also carries its wallet name. A
  // listing created before the go-live step existed, or by the desk
  // with no delivery details, fails here until they are recorded.
  // Restrictions are NOT gated: they are the seller's optional
  // declaration, disclosed on the listing as given. Checked before
  // any writes, so a refusal changes nothing.
  if (transfer.direction === 'inbound' && b.action === 'verify') {
    const gateListing = await db.get('SELECT * FROM listings WHERE id = ?', transfer.listing_id);
    if (!gateListing) return notFound('Listing not found.');
    const missing = [];
    if (!gateListing.wallet_account_email || !String(gateListing.wallet_account_email).trim()) {
      missing.push('the account email for its delivery route');
    }
    if (isDirectedShare(gateListing) &&
        (!gateListing.wallet_name || !String(gateListing.wallet_name).trim())) {
      missing.push('the wallet name for its directed share route');
    }
    if (missing.length) {
      return badRequest(
        `This listing cannot be verified live yet: its delivery details have not been saved ` +
        `(missing ${missing.join(' and ')}). The seller saves them in the go-live step on the ` +
        `Sell page, 'How your tickets get to us'; for a desk-created listing, record the ` +
        `delivery details on the listing first. Nothing was changed.`
      );
    }
  }

  try {
    // handled_by takes the admin's user id (Code #8: a named human on the
    // work). The local-dev token actor has no users row — skip the FK then.
    await db.run('UPDATE transfers SET status = ?, handled_by = COALESCE(?, handled_by), notes = COALESCE(?, notes), updated_at = ? WHERE id = ?',
      step[1], admin.id || null, b.notes || (shareProof ? `Share proof: ${shareProof}` : null), db.now(), transfer.id);
    await db.audit('transfer', transfer.id, step[0], step[1], actor, b.notes || b.action);

    const result = { transfer_id: transfer.id, direction: transfer.direction, status: step[1] };

    if (transfer.direction === 'inbound' && b.action === 'verify') {
      // Code #4 gate opens: listing becomes buyable now, and only now.
      // For a directed share listing nothing was transferred in (the
      // wallet cannot); what the desk verified is the seller's wallet
      // holding against the listing, and the transfer_ref says so.
      const inListing = await db.get('SELECT * FROM listings WHERE id = ?', transfer.listing_id);
      const directedIn = inListing && isDirectedShare(inListing);
      await db.run("UPDATE listings SET transfer_status = 'verified', transfer_ref = ?, updated_at = ? WHERE id = ?",
        b.notes || (directedIn
          ? `Directed share: seller's ${inListing.wallet_name || 'venue wallet'} holding checked at intake (account ${inListing.wallet_account_email || 'on file'}). Delivery is verified per order at buyer acceptance.`
          : 'Verified in Changed Plans Ticketmaster account'),
        db.now(), transfer.listing_id);
      await transitionListing(transfer.listing_id, 'active', actor,
        directedIn ? 'Wallet holding verified at intake — directed share listing is live' : 'Inbound transfer verified — listing is live');
      result.listing_status = 'active';

      // Build 6 (2026-12-29): the listing is live, so the seller
      // gets the share block: the public listing page link and
      // ready share text, in one email through the site mailer.
      // This verify transition runs once per listing, so the
      // email goes once. A failed send never fails the verify.
      try {
        const seller = await db.get('SELECT email FROM users WHERE id = ?', inListing.seller_id);
        if (seller && seller.email) {
          const r = await mailer.sendMail({
            to: seller.email,
            subject: `Your ${inListing.event_name} listing is live`,
            text:
              `Your listing is live: ${inListing.event_name}.\n\n` +
              `Share it with your own networks, in your own words or with this ready text:\n\n${shareText(inListing)}\n\n` +
              `Your listing page: ${shareUrl(inListing)}\n` +
              `Manage your listing: https://myplanschanged.com/app/share.html?id=${inListing.id}`,
          });
          console.log(`[share] seller -> ${seller.email}: ${JSON.stringify(r)}`);
        }
      } catch (mailErr) { console.error('[share] seller send failed:', mailErr); }

      // Build 17 (2026-12-29): queue the social post package for
      // the exchange's own accounts (Desk queue; the connectors
      // publish from there, since the site's functions hold no
      // platform tokens). Once per listing.
      await queueSocialPost(inListing);
    }

    if (transfer.direction === 'outbound' && b.action === 'confirm') {
      // Code #5: verification is what makes the seller's money payable.
      const order = confirmOrder || await db.get('SELECT * FROM orders WHERE id = ?', transfer.order_id);
      const listing = confirmListing || await db.get('SELECT * FROM listings WHERE id = ?', order.listing_id);
      const directedOut = listing && isDirectedShare(listing);
      if (directedOut) {
        // The share proof IS the verification record for this order.
        await db.run('UPDATE orders SET share_proof_ref = ?, share_verified_at = ?, updated_at = ? WHERE id = ?',
          shareProof, db.now(), db.now(), order.id);
      }
      await transitionOrder(order.id, 'verified', actor,
        directedOut ? 'Wallet share accepted by the buyer; share proof on the order' : 'Outbound transfer confirmed delivered to buyer');
      await transitionOrder(order.id, 'payout_ready', actor, 'Seller payout is now payable');
      const payoutId = db.newId('pay');
      const ts = db.now();
      // Directed share payouts carry a HOLD: the share stays revocable
      // until the ticket is used, so the payout cannot release before
      // the performance is over (hold_until, enforced in
      // admin-mark-paid-out and shown in the desk queue).
      const holdUntil = directedOut ? payoutReleaseAt(listing) : null;
      // The payout is the price total minus the seller's share of the
      // fee (order.seller_fee_cents, set at checkout from the listing's
      // fee split). Under the standard split the share is zero and the
      // seller is paid 100% of the price, as before.
      const sellerFeeCents = order.seller_fee_cents || 0;
      const payoutCents = order.price_total_cents - sellerFeeCents;
      await db.run(
        `INSERT INTO payouts (id, order_id, seller_id, amount_cents, method, status, hold_until, created_at, updated_at)
         VALUES (?,?,?,?,'manual_bank','pending',?,?,?)`,
        payoutId, order.id, order.seller_id, payoutCents, holdUntil, ts, ts
      );
      await db.audit('payout', payoutId, null, 'pending', actor,
        (holdUntil
          ? `Payable to seller for order ${order.id}, HELD until ${holdUntil} (directed share: payout releases after the performance)`
          : `Payable to seller for order ${order.id}`) +
        (sellerFeeCents > 0
          ? ` Amount is the price total minus the seller's share of the fee (${sellerFeeCents} cents), per the listing's fee split.`
          : ''));
      result.order_status = 'payout_ready';
      result.payout_id = payoutId;
      result.payout_cents = payoutCents;
      result.payout_hold_until = holdUntil;

      // Buyer thank-you (2026-12-16): delivery is confirmed, so the
      // buyer's side of the transaction is complete. This is the
      // site's post-transaction thank-you to the buyer, and it carries
      // the review ask. A failed email never fails the confirmation:
      // the mailer never throws, and the send is logged either way,
      // the barter notify pattern.
      try {
        const buyer = await db.get('SELECT email FROM users WHERE id = ?', order.buyer_id);
        if (buyer && buyer.email) {
          const r = await mailer.sendMail({
            to: buyer.email,
            subject: `Thank you. Your ${listing.event_name} tickets are delivered`,
            text:
              `Thank you for buying through myplanschanged.com. Your tickets for ${listing.event_name} are confirmed delivered, and your order is complete.\n\n` +
              'If we did right by you, would you write a short review? It takes a minute, and a few honest words from a real buyer help the next fan trust the exchange.\n\n' +
              'Write a review: https://myplanschanged.com/app/reviews.html\n\n' +
              'Face value or less, never above.',
          });
          console.log(`[thankyou] buyer -> ${buyer.email}: ${JSON.stringify(r)}`);
        }
      } catch (mailErr) { console.error('[thankyou] buyer send failed:', mailErr); }

      // Build 18 (2026-12-29): the referral invitation rides
      // alongside the review prompt, as its own email, once per
      // completed transaction per party (referral_invites is the
      // log). Never blocks the confirmation.
      try {
        const buyerFull = await db.get('SELECT * FROM users WHERE id = ?', order.buyer_id);
        const sellerFull = await db.get('SELECT * FROM users WHERE id = ?', order.seller_id);
        await referrals.sendReferralInvites(order, listing, buyerFull, sellerFull);
      } catch (refErr) { console.error('[referral] invite failed:', refErr); }
    }

    return ok(result);
  } catch (err) { return serverError(err); }
};
