'use strict';
/**
 * GET /api/admin/users — the members list: who has signed up.
 * Admin-gated: signed-in user with role='admin' (Phase 2; see
 * _lib/auth.js), exactly like every other /api/admin/* handler.
 *
 * The companion to /api/admin/stats: stats answers "how many" and
 * never shows a row; this handler answers "who", for the owner at
 * his own desk (Scott asked for the actual list on 2026-12-25 — the
 * counts alone could not tell him who had joined). Rows carry the
 * account's email, display name when the member set one, role, join
 * date, whether their first transaction has completed, and their
 * listing and order counts. Nothing here is reachable without an
 * admin session, and nothing is logged.
 *
 * Newest first, capped at 500 rows; `total` always carries the full
 * account count (the same number /api/admin/stats reports), so the
 * desk can say when the list is showing a subset.
 *
 * created_at is ISO text (db.now()); ordering and display treat it
 * as stored, identically in Postgres and sqlite. Per-user counts are
 * correlated subqueries: listings by seller, orders split by the
 * side of the trade the member stood on.
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, serverError } = require('./_lib/http');
const auth = require('./_lib/auth');

const LIMIT = 500;

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return badRequest('GET only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  try {
    const totalRow = await db.get('SELECT COUNT(*) AS n FROM users');
    const total = Number((totalRow && totalRow.n) || 0);

    // Postgres COUNT(*) arrives as a string over the Neon HTTP API and
    // as a number from sqlite; Number() reads both the same way.
    const users = (await db.all(
      `SELECT u.email, u.display_name, u.role, u.created_at,
              u.first_transaction_completed,
              (SELECT COUNT(*) FROM listings l WHERE l.seller_id = u.id) AS listings_count,
              (SELECT COUNT(*) FROM orders ob WHERE ob.buyer_id = u.id) AS orders_bought,
              (SELECT COUNT(*) FROM orders os WHERE os.seller_id = u.id) AS orders_sold
         FROM users u
        ORDER BY u.created_at DESC
        LIMIT ${LIMIT}`
    )).map((r) => ({
      email: r.email,
      display_name: r.display_name || null,
      role: r.role,
      created_at: r.created_at,
      first_transaction_completed: !!r.first_transaction_completed,
      listings: Number(r.listings_count || 0),
      orders_bought: Number(r.orders_bought || 0),
      orders_sold: Number(r.orders_sold || 0),
    }));

    return ok({ total, returned: users.length, users });
  } catch (err) { return serverError(err); }
};
