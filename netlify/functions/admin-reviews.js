'use strict';
/**
 * /api/admin/reviews — the desk's Reviews moderation (2026-12-16).
 * Admin-gated (role='admin'; the acting admin's name lands on the
 * review's moderated_by and in the audit log, Code #8). One function
 * dispatches on method, the listings.js pattern:
 *
 *   GET  — every review, grouped by status (pending, approved,
 *          hidden), newest first inside each group. Pending is the
 *          work queue: nothing is public until it is approved here.
 *   POST — one moderation action on one review. Body:
 *          { review_id, action, author_name?, rating?, body?,
 *            event_name?, reviewer_role? }
 *          Actions:
 *            approve — pending or hidden -> approved (goes public)
 *            hide    — approved or pending -> hidden (pulls a live
 *                      review down at once; the row is kept)
 *            edit    — update any of the text fields in place;
 *                      the status does not change
 *            delete  — remove the row outright
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, notFound, parseBody, serverError } = require('./_lib/http');
const auth = require('./_lib/auth');

const NAME_MAX = 80;
const BODY_MAX = 2000;
const EVENT_MAX = 120;
const ROLES = ['buyer', 'seller'];
const ACTIONS = ['approve', 'hide', 'edit', 'delete'];

function cleanStr(v, max) {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

async function listAll(admin) {
  const rows = await db.all('SELECT * FROM reviews ORDER BY created_at DESC LIMIT 300');
  const grouped = { pending: [], approved: [], hidden: [] };
  for (const r of rows) (grouped[r.status] || grouped.hidden).push(r);
  return ok({ admin: { email: admin.email, displayName: admin.display_name || null }, reviews: grouped });
}

async function moderate(admin, event) {
  const b = parseBody(event);
  if (!b || !b.review_id || !ACTIONS.includes(b.action)) {
    return badRequest('review_id and a valid action (approve, hide, edit, delete) are required.');
  }
  const review = await db.get('SELECT * FROM reviews WHERE id = ?', b.review_id);
  if (!review) return notFound('Review not found.');
  const actor = admin.display_name || admin.email;
  const ts = db.now();
  try {
    if (b.action === 'delete') {
      await db.run('DELETE FROM reviews WHERE id = ?', review.id);
      await db.audit('review', review.id, review.status, 'deleted', actor, `Deleted review by ${review.author_name}`);
      return ok({ review_id: review.id, status: 'deleted' });
    }
    if (b.action === 'approve' || b.action === 'hide') {
      const to = b.action === 'approve' ? 'approved' : 'hidden';
      if (review.status === to) return ok({ review_id: review.id, status: to });
      await db.run('UPDATE reviews SET status = ?, moderated_by = ?, updated_at = ? WHERE id = ?',
        to, actor, ts, review.id);
      await db.audit('review', review.id, review.status, to, actor,
        to === 'approved' ? 'Approved for the public Reviews page' : 'Pulled down from the public Reviews page');
      return ok({ review_id: review.id, status: to });
    }
    // edit: only the fields sent are changed; validation matches the
    // public form (name and body can never be emptied, rating 1 to 5).
    const sets = [];
    const vals = [];
    const name = cleanStr(b.author_name, NAME_MAX);
    if (name !== undefined) {
      if (!name) return badRequest('The author name cannot be emptied.');
      sets.push('author_name = ?'); vals.push(name);
    }
    if (b.rating !== undefined) {
      const rating = Number(b.rating);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return badRequest('The rating must be a whole number from 1 to 5.');
      }
      sets.push('rating = ?'); vals.push(rating);
    }
    const body = cleanStr(b.body, BODY_MAX);
    if (body !== undefined) {
      if (!body) return badRequest('The review text cannot be emptied.');
      sets.push('body = ?'); vals.push(body);
    }
    const eventName = cleanStr(b.event_name, EVENT_MAX);
    if (eventName !== undefined) { sets.push('event_name = ?'); vals.push(eventName); }
    if (b.reviewer_role !== undefined) {
      sets.push('reviewer_role = ?');
      vals.push(ROLES.includes(b.reviewer_role) ? b.reviewer_role : null);
    }
    if (!sets.length) return badRequest('Nothing to edit: send at least one field.');
    sets.push('moderated_by = ?', 'updated_at = ?');
    vals.push(actor, ts, review.id);
    await db.run(`UPDATE reviews SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    await db.audit('review', review.id, review.status, review.status, actor, 'Review text edited at the desk');
    return ok({ review_id: review.id, status: review.status, edited: true });
  } catch (err) { return serverError(err); }
}

exports.handler = async (event) => {
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  try {
    if (event.httpMethod === 'GET') return await listAll(admin);
    if (event.httpMethod === 'POST') return await moderate(admin, event);
    return badRequest('GET or POST only.');
  } catch (err) { return serverError(err); }
};
