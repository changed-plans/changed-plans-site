'use strict';
/**
 * GET /api/admin/site-activity — the Desk's Site activity section:
 * the GoatCounter snapshots the nightly poll stores (see
 * _lib/site-stats.js). Admin-gated: signed-in user with
 * role='admin', exactly like every other /api/admin/* handler.
 *
 * Reads only our own snapshot tables; it never calls GoatCounter.
 * "Yesterday" is the most recent complete day (today's row is the
 * partial day in progress and is excluded from the totals, though
 * it rides at the end of the daily series for the graph). The 7
 * and 30 day totals sum the most recent complete days on file.
 * With no snapshots yet, has_data is false and the Desk shows its
 * plain "No stats collected yet" line.
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, serverError } = require('./_lib/http');
const auth = require('./_lib/auth');

function parseList(text) {
  try {
    const v = JSON.parse(text || '[]');
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return badRequest('GET only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  try {
    const rows = (await db.all(
      'SELECT date, visits, polled_at FROM site_stats_daily ORDER BY date DESC LIMIT 40'
    )).map((r) => ({ date: r.date, visits: Number(r.visits || 0), polled_at: r.polled_at }));
    if (!rows.length) {
      return ok({ has_data: false, daily: [], yesterday: null, last_7_days: null, last_30_days: null });
    }
    const today = new Date().toISOString().slice(0, 10);
    const complete = rows.filter((r) => r.date < today);
    const yesterday = complete.length
      ? { date: complete[0].date, visits: complete[0].visits }
      : null;
    const sumWindow = (days) => {
      const slice = complete.slice(0, days);
      if (!slice.length) return null;
      return {
        days: slice.length,
        total: slice.reduce((a, r) => a + r.visits, 0),
        from: slice[slice.length - 1].date,
        to: slice[0].date,
      };
    };
    const windows = {};
    for (const w of await db.all('SELECT window_key, top_pages, top_refs, polled_at FROM site_stats_windows')) {
      windows[w.window_key] = {
        top_pages: parseList(w.top_pages),
        top_refs: parseList(w.top_refs),
        polled_at: w.polled_at,
      };
    }
    return ok({
      has_data: true,
      updated_at: rows.reduce((a, r) => (r.polled_at > a ? r.polled_at : a), ''),
      yesterday,
      last_7_days: sumWindow(7),
      last_30_days: sumWindow(30),
      daily: rows.slice(0, 31).reverse().map((r) => ({ date: r.date, visits: r.visits })),
      windows,
    });
  } catch (err) { return serverError(err); }
};
