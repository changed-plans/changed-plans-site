'use strict';
/**
 * GET /api/orders — the signed-in buyer's own orders (sign-in required).
 *
 * Added 2026-12-27 (buyer-side simplicity build): the order and dispute
 * pages used to make a buyer type an "ord_…" id out of their email to
 * see a purchase we already know is theirs. orders-get.js authorizes by
 * session, so the id was never a security need, only a finding need —
 * and the session already holds the buyer's identity. This list is
 * scoped to that identity and nothing else: the query filters on the
 * session user's id, and no client-supplied buyer parameter is read,
 * let alone trusted, so one buyer can never list another's orders.
 * The typed-id path on /api/orders/:id stays as the fallback for
 * anyone not signed in.
 */
const db = require('./_lib/db');
const { ok, badRequest, unauthorized, serverError } = require('./_lib/http');
const { formatCents } = require('./_lib/money');
const auth = require('./_lib/auth');
const { STATUS_EXPLAINER } = require('./orders-get');

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return badRequest('GET only.');
  const user = await auth.userFromEvent(event);
  if (!user) return unauthorized('Sign in to view your orders.');
  try {
    const rows = await db.all(
      `SELECT o.id AS id, o.status, o.qty, o.total_cents, o.fee_waived,
              o.created_at, o.buyer_full_name,
              l.event_name, l.event_date, l.venue, l.location, l.seats,
              l.event_state
         FROM orders o
         LEFT JOIN listings l ON l.id = o.listing_id
        WHERE o.buyer_id = ?
        ORDER BY o.created_at DESC`,
      user.id
    );
    return ok({
      orders: rows.map((o) => ({
        id: o.id,
        status: o.status,
        status_explainer: STATUS_EXPLAINER[o.status] || '',
        qty: o.qty,
        total_paid: formatCents(o.total_cents),
        fee_waived: !!o.fee_waived,
        created_at: o.created_at,
        buyer_full_name: o.buyer_full_name || null,
        listing: {
          event_name: o.event_name, event_date: o.event_date,
          venue: o.venue, location: o.location, seats: o.seats,
          event_state: o.event_state,
        },
      })),
    });
  } catch (err) { return serverError(err); }
};
