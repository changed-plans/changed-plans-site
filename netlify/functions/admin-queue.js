'use strict';
/**
 * GET /api/admin/queue — the transfer desk's three work lists + disputes.
 * Admin-gated: signed-in user with role='admin' (Phase 2; see _lib/auth.js).
 * Every list is exactly the work a named human owes:
 *   inbound  — tickets sellers sent us, awaiting verification (Code #4)
 *   outbound — paid orders whose buyer is waiting for the ticket
 *   payouts  — verified orders whose seller is waiting for money (Code #5)
 *   disputes — open disputes, soonest deadline first (Code #8)
 *   holds    — orders in `reserved`, inside (or past) their 15-minute hold;
 *              listed so a stuck reservation is VISIBLE, not just inferable
 *              from a listing vanishing off the Buy page (added 2026-11-04
 *              after a Stripe-failed checkout stranded a hold for 2 hours
 *              with no scheduler to release it and no desk view of it).
 */
const db = require('./_lib/db');
const { ok, forbidden, serverError } = require('./_lib/http');
const { formatCents } = require('./_lib/money');
const auth = require('./_lib/auth');

exports.handler = async (event) => {
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  try {
    const inbound = (await db.all(
      `SELECT t.id AS transfer_id, t.status AS transfer_status_step, l.*,
              su.email AS seller_email, su.display_name AS seller_name
         FROM transfers t JOIN listings l ON l.id = t.listing_id
         JOIN users su ON su.id = l.seller_id
        WHERE t.direction = 'inbound' AND t.status != 'verified' AND l.status = 'awaiting_transfer'
        ORDER BY t.created_at ASC`
    )).map((r) => ({
      transfer_id: r.transfer_id, step: r.transfer_status_step,
      listing_id: r.id, event_name: r.event_name, event_date: r.event_date,
      event_state: r.event_state || null,
      venue: r.venue || null, location: r.location || null,
      seats: r.seats, qty: r.qty, face_value: formatCents(r.face_price_cents),
      seller_id: r.seller_id,
      // The seller is a signed-in account holder, never a stranger:
      // the desk row names them and carries their account email, the
      // same way outbound rows carry the buyer's (added 2026-12-27,
      // after two inbound records sat un-chaseable with no contact
      // path shown).
      seller_email: r.seller_email,
      seller_name: r.seller_name || null,
      // Chase state (2026-12-27): whether the one automatic transfer
      // reminder (_lib/transfer-chase.js) has gone out for this
      // listing, and when. The order fulfilment watch reads this off
      // the inbound record every run and escalates to Scott when a
      // chased transfer is still missing an hour later, so the field
      // must ride the record, not just the database.
      transfer_chase_sent_at: r.transfer_chase_sent_at || null,
      delivery_method: r.delivery_method || 'transfer_in',
      wallet_name: r.wallet_name || null,
      wallet_account_email: r.wallet_account_email || null,
      seller_postal_address: r.seller_postal_address || null,
      source_channel: r.source_channel || null,
    }));

    const outbound = (await db.all(
      `SELECT t.id AS transfer_id, t.status AS step, o.id AS order_id, o.total_cents,
              o.delivery_method AS order_delivery_method, o.buyer_full_name,
              o.buyer_wallet_email, o.share_proof_ref,
              l.event_name, l.seats, l.delivery_method AS listing_delivery_method,
              l.wallet_name, bu.email AS buyer_email
         FROM transfers t
         JOIN orders o ON o.id = t.order_id
         JOIN listings l ON l.id = o.listing_id
         JOIN users bu ON bu.id = o.buyer_id
        WHERE t.direction = 'outbound' AND t.status != 'confirmed'
        ORDER BY t.created_at ASC`
    )).map((r) => ({
      transfer_id: r.transfer_id, step: r.step, order_id: r.order_id,
      event_name: r.event_name, seats: r.seats, buyer_email: r.buyer_email,
      held_amount: formatCents(r.total_cents),
      delivery_method: r.order_delivery_method || r.listing_delivery_method || 'transfer_in',
      wallet_name: r.wallet_name || null,
      buyer_full_name: r.buyer_full_name || null,
      buyer_wallet_email: r.buyer_wallet_email || null,
      share_proof_ref: r.share_proof_ref || null,
    }));

    const payouts = (await db.all(
      `SELECT p.*, o.id AS order_id, o.seller_postal_address, su.email AS seller_email, l.event_name
         FROM payouts p
         JOIN orders o ON o.id = p.order_id
         JOIN users su ON su.id = p.seller_id
         JOIN listings l ON l.id = o.listing_id
        WHERE p.status = 'pending'
        ORDER BY p.created_at ASC`
    )).map((r) => ({
      payout_id: r.id, order_id: r.order_id, seller_email: r.seller_email,
      seller_postal_address: r.seller_postal_address || null,
      event_name: r.event_name, amount: formatCents(r.amount_cents), method: r.method,
      // Directed share payouts are held until after the performance;
      // the desk sees the hold here, and mark-paid-out refuses early.
      hold_until: r.hold_until || null,
      held: !!(r.hold_until && Date.parse(r.hold_until) > Date.now()),
    }));

    const disputes = (await db.all(
      `SELECT d.*, o.status AS order_status FROM disputes d
         JOIN orders o ON o.id = d.order_id
        WHERE d.status = 'open' ORDER BY d.due_at ASC`
    )).map((r) => ({
      dispute_id: r.id, order_id: r.order_id, order_status: r.order_status,
      category: r.category, description: r.description,
      assigned_to: r.assigned_to, answer_by: r.due_at,
    }));

    // Refunds in flight: orders in refund_pending are money owed back to
    // a buyer RIGHT NOW (statutory refunds, C.R.S. 6-1-718(2) — see
    // _lib/refunds.js). Listed so a stuck refund is as visible as a
    // stuck hold; the charge.refunded webhook clears them to refunded.
    const refunds = (await db.all(
      `SELECT o.id AS order_id, o.refund_trigger, o.refund_amount_cents, o.refund_reason,
              l.event_name, bu.email AS buyer_email
         FROM orders o
         JOIN listings l ON l.id = o.listing_id
         JOIN users bu ON bu.id = o.buyer_id
        WHERE o.status = 'refund_pending'
        ORDER BY o.updated_at ASC`
    )).map((r) => ({
      order_id: r.order_id, event_name: r.event_name, buyer_email: r.buyer_email,
      trigger: r.refund_trigger, reason: r.refund_reason,
      amount: formatCents(r.refund_amount_cents || 0),
    }));

    // Seller recoveries: orders refunded AFTER the seller was paid out.
    // The exchange funded the buyer; this amount is owed back by the
    // seller, recorded on the payout row by _lib/refunds.js.
    const recoveries = (await db.all(
      `SELECT p.id AS payout_id, p.order_id, p.recovery_due_cents,
              su.email AS seller_email, l.event_name
         FROM payouts p
         JOIN users su ON su.id = p.seller_id
         JOIN orders o ON o.id = p.order_id
         JOIN listings l ON l.id = o.listing_id
        WHERE p.recovery_status = 'due'
        ORDER BY p.updated_at ASC`
    )).map((r) => ({
      payout_id: r.payout_id, order_id: r.order_id, seller_email: r.seller_email,
      event_name: r.event_name, amount_due: formatCents(r.recovery_due_cents || 0),
    }));

    const holds = (await db.all(
      `SELECT o.id AS order_id, o.total_cents, o.reserved_until,
              l.event_name, l.seats, bu.email AS buyer_email
         FROM orders o
         JOIN listings l ON l.id = o.listing_id
         JOIN users bu ON bu.id = o.buyer_id
        WHERE o.status = 'reserved'
        ORDER BY o.reserved_until ASC`
    )).map((r) => {
      const msLeft = Date.parse(r.reserved_until) - Date.now();
      return {
        order_id: r.order_id, event_name: r.event_name, seats: r.seats,
        buyer_email: r.buyer_email, total: formatCents(r.total_cents),
        reserved_until: r.reserved_until,
        minutes_left: Math.max(0, Math.round(msLeft / 60000)),
        expired: msLeft <= 0,
      };
    });

    // Live listings: everything currently on the Buy page, so the desk can
    // take one down (seller pulled it, show passed, verified by mistake).
    // Added 2026-12-11 alongside /api/admin/close-listing.
    const live = (await db.all(
      `SELECT l.*, su.email AS seller_email FROM listings l
         JOIN users su ON su.id = l.seller_id
        WHERE l.status = 'active' ORDER BY l.event_date ASC`
    )).map((r) => ({
      listing_id: r.id, event_name: r.event_name, event_date: r.event_date,
      venue: r.venue || null, location: r.location || null,
      seats: r.seats, qty: r.qty, price: formatCents(r.price_cents),
      face_value: formatCents(r.face_price_cents),
      delivery_method: r.delivery_method || 'transfer_in',
      wallet_name: r.wallet_name || null,
      seller_email: r.seller_email,
      seller_postal_address: r.seller_postal_address || null,
      source_channel: r.source_channel || null,
      obstructed_view: r.obstructed_view ? true : false,
    }));

    // Build 17 (2026-12-29): the social post queue. One package
    // per listing that went live, waiting for the operator to
    // publish from here (the site's functions hold no platform
    // tokens, so publishing rides the connected connectors from
    // this desk). The admin console renders per-platform routes.
    const socialPosts = (await db.all(
      "SELECT * FROM social_posts WHERE status = 'queued' ORDER BY created_at ASC"
    )).map((r) => ({
      id: r.id, listing_id: r.listing_id, caption: r.caption,
      image_note: r.image_note, created_at: r.created_at,
      listing_url: 'https://myplanschanged.com/listing/' + r.listing_id,
    }));

    // Build 23 (2026-12-29): holder batches at a glance: the
    // listings sharing a batch_id, with the shared floor set the
    // desk works from.
    const batchRows = await db.all(
      `SELECT batch_id, COUNT(*) AS n, MIN(pocket_floor_cents) AS pocket, MIN(endgame_floor_cents) AS endgame,
              MIN(event_name) AS event_name
         FROM listings WHERE batch_id IS NOT NULL GROUP BY batch_id ORDER BY MIN(created_at) DESC`
    );
    const batches = batchRows.map((r) => ({
      batch_id: r.batch_id, count: Number(r.n), event_name: r.event_name,
      pocket_floor: r.pocket == null ? null : formatCents(r.pocket),
      endgame_floor: r.endgame == null ? null : formatCents(r.endgame),
    }));

    return ok({ admin: auth.publicUser(admin), inbound, outbound, payouts, disputes, holds, refunds, recoveries, live, social_posts: socialPosts, batches });
  } catch (err) { return serverError(err); }
};
