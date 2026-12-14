'use strict';
/**
 * GET /api/admin/stats — the desk's headline counts, readable on demand.
 * Admin-gated: signed-in user with role='admin' (Phase 2; see
 * _lib/auth.js), exactly like every other /api/admin/* handler.
 *
 * Counts only. No user rows, no emails, nothing personal leaves this
 * handler — it answers "how many", never "who":
 *   users.total                  — every account row. A row is created
 *                                  when an email first requests a
 *                                  sign-in link (upsertUserByEmail in
 *                                  _lib/auth.js), whether or not the
 *                                  link is ever clicked.
 *   users.november_2026          — accounts created in November 2026.
 *   users.december_1_to_13_2026  — accounts created Dec 1 to 13, 2026.
 *   users.by_month               — accounts per creation month, all
 *                                  months, oldest first.
 *   listings.total               — every listing ever created.
 *   orders.total                 — every order ever created.
 *
 * created_at is stored as ISO text (db.now()), so the month windows
 * are plain string ranges and substr(created_at, 1, 7) groups by
 * month identically in Postgres and sqlite.
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, serverError } = require('./_lib/http');
const auth = require('./_lib/auth');

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return badRequest('GET only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  try {
    // Postgres COUNT(*) arrives as a string over the Neon HTTP API and
    // as a number from sqlite; Number() reads both the same way.
    const count = async (sql, ...params) => {
      const row = await db.get(sql, ...params);
      return Number((row && row.n) || 0);
    };

    const usersTotal = await count('SELECT COUNT(*) AS n FROM users');
    const usersNovember2026 = await count(
      "SELECT COUNT(*) AS n FROM users WHERE created_at >= '2026-11-01' AND created_at < '2026-12-01'");
    const usersDecember1To13 = await count(
      "SELECT COUNT(*) AS n FROM users WHERE created_at >= '2026-12-01' AND created_at < '2026-12-14'");
    const byMonth = (await db.all(
      'SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS n FROM users GROUP BY month ORDER BY month ASC'
    )).map((r) => ({ month: r.month, count: Number(r.n || 0) }));
    const listingsTotal = await count('SELECT COUNT(*) AS n FROM listings');
    const ordersTotal = await count('SELECT COUNT(*) AS n FROM orders');

    return ok({
      users: {
        total: usersTotal,
        november_2026: usersNovember2026,
        december_1_to_13_2026: usersDecember1To13,
        by_month: byMonth,
      },
      listings: { total: listingsTotal },
      orders: { total: ordersTotal },
    });
  } catch (err) { return serverError(err); }
};
