'use strict';
/**
 * POST /api/admin/stats-poll — run the GoatCounter site-stats poll on
 * demand and return its result verbatim. Admin-gated (role='admin'),
 * exactly like every other /api/admin/* handler.
 *
 * Added 2026-12-29 (Desk Site activity repair): the nightly poll
 * rides the scheduled sweep and its outcome reaches only the
 * function log, so when the section stayed empty for two days there
 * was no surface that showed WHY. This endpoint forces one poll
 * (bypassing the once-a-day gate, nothing else) and returns the
 * poll's own result: polled:true with the day counts on success, or
 * the exact failure the poll hit. The result never contains the
 * GoatCounter token. See _lib/site-stats.js.
 */
const { ok, badRequest, forbidden, serverError } = require('./_lib/http');
const { pollSiteStats } = require('./_lib/site-stats');
const auth = require('./_lib/auth');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  try {
    const actor = admin.display_name || admin.email;
    return ok(await pollSiteStats(actor, undefined, { force: true }));
  } catch (err) { return serverError(err); }
};
