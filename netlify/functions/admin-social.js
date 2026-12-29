'use strict';
/**
 * POST /api/admin/social-posts — Build 17 (2026-12-29): mark a
 * queued social post package published or dismissed from the
 * Desk. Body: { id, action: 'published' | 'dismissed' }.
 * Admin only, like every /api/admin/* route.
 */
const db = require('./_lib/db');
const auth = require('./_lib/auth');
const { ok, badRequest, parseBody, serverError, forbidden } = require('./_lib/http');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  if (!(await auth.isAdmin(event))) return forbidden('Admins only.');
  const b = parseBody(event);
  if (!b || !b.id) return badRequest('id is required.');
  const status = b.action === 'published' ? 'published' : b.action === 'dismissed' ? 'dismissed' : null;
  if (!status) return badRequest("action must be 'published' or 'dismissed'.");
  try {
    const r = await db.run('UPDATE social_posts SET status = ?, updated_at = ? WHERE id = ? AND status = ?', status, db.now(), b.id, 'queued');
    return ok({ ok: true, changed: r.changes > 0 });
  } catch (err) { return serverError(err); }
};
