'use strict';
/**
 * GET /api/orders/:id — order status for buyer or seller (sign-in required,
 * must be a party to the order; admins via token may view any).
 * Buyer-facing status text explains the hold in plain language (Code #5).
 */
const db = require('./_lib/db');
const { ok, unauthorized, forbidden, notFound, serverError } = require('./_lib/http');
const { formatCents } = require('./_lib/money');
const auth = require('./_lib/auth');

const STATUS_EXPLAINER = {
  reserved: 'Waiting for payment. Your tickets are held for 15 minutes.',
  paid: 'Paid. Your money is held by Changed Plans until your ticket transfer is verified — the seller is not paid before that.',
  transfer_pending: 'Paid and held. Your tickets are being transferred to you now.',
  verified: 'Tickets delivered and verified. The seller is being paid.',
  payout_ready: 'Tickets delivered and verified. The seller is being paid.',
  paid_out: 'Complete. Enjoy the show!',
  refund_pending: 'A refund is on its way back to your original payment method.',
  refunded: 'Refunded in full to your original payment method.',
  cancelled: 'This order was cancelled before payment.',
};

exports.handler = async (event) => {
  const id = (event.path || '').split('/').filter(Boolean).pop();
  const order = id ? await db.get('SELECT * FROM orders WHERE id = ?', id) : null;
  if (!order) return notFound('Order not found.');
  try {
    // Which party is looking (2026-12-27): the order page is shared by
    // buyer and seller, and the seller-fee row is the seller's business,
    // so the page needs to know whether its viewer is this order's
    // buyer, its seller, or an admin.
    let viewerRole = 'admin';
    if (!(await auth.isAdmin(event))) {
      const user = await auth.userFromEvent(event);
      if (!user) return unauthorized('Sign in to view an order.');
      if (user.id !== order.buyer_id && user.id !== order.seller_id) {
        return forbidden('This order belongs to someone else.');
      }
      viewerRole = user.id === order.buyer_id ? 'buyer' : 'seller';
    }
    const listing = await db.get('SELECT * FROM listings WHERE id = ?', order.listing_id);
    const transfer = await db.get(
      "SELECT * FROM transfers WHERE order_id = ? AND direction = 'outbound'", order.id);
    const payout = await db.get('SELECT * FROM payouts WHERE order_id = ?', order.id);
    const directed = (order.delivery_method || (listing && listing.delivery_method)) === 'directed_share';
    // Directed share orders explain themselves in wallet terms: the
    // ticket moves as a share to the buyer's own wallet account, and
    // the seller is paid after the performance.
    let explainer = STATUS_EXPLAINER[order.status] || '';
    if (directed && order.status === 'transfer_pending') {
      explainer = 'Paid and held. The seller is sharing the tickets to your DCPA Ticket Wallet account. There is no Accept button to look for. Follow the share link, log in with your wallet email, and the tickets will already be in your account. Your money stays held until the tickets standing in your wallet are verified, and the seller is paid after the performance. The QR code appears three hours before the performance.';
    } else if (directed && (order.status === 'verified' || order.status === 'payout_ready')) {
      explainer = 'The tickets are in your wallet and delivery is verified. The QR code appears three hours before the performance. The seller is paid after the performance, which is the term that keeps a wallet share honest.';
    }
    return ok({
      order: {
        id: order.id,
        viewer_role: viewerRole,
        status: order.status,
        status_explainer: explainer,
        qty: order.qty,
        face_total: formatCents(order.face_total_cents),
        price_total: formatCents(order.price_total_cents),
        buyer_fee: formatCents(order.buyer_fee_cents),
        seller_fee: formatCents(order.seller_fee_cents || 0),
        seller_payout: formatCents(order.price_total_cents - (order.seller_fee_cents || 0)),
        fee_waived: !!order.fee_waived,
        total_paid: formatCents(order.total_cents),
        held_since: order.held_since,
        refund_reason: order.refund_reason,
        created_at: order.created_at,
      },
      listing: listing && {
        event_name: listing.event_name, event_date: listing.event_date,
        venue: listing.venue, location: listing.location, seats: listing.seats,
        restrictions: listing.restrictions,
      },
      transfer: transfer && { status: transfer.status, handled_by: transfer.handled_by },
      delivery: {
        method: order.delivery_method || (listing && listing.delivery_method) || 'transfer_in',
        wallet_name: listing ? (listing.wallet_name || null) : null,
        buyer_full_name: order.buyer_full_name || null,
        buyer_wallet_email: order.buyer_wallet_email || null,
        share_proof_verified: !!order.share_verified_at,
        share_verified_at: order.share_verified_at || null,
        payout_hold_until: payout ? (payout.hold_until || null) : null,
      },
    });
  } catch (err) { return serverError(err); }
};

// Shared with orders-list.js so the buyer's order list and the order
// detail page can never explain a status two different ways.
exports.STATUS_EXPLAINER = STATUS_EXPLAINER;
