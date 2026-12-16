'use strict';
/**
 * /api/reviews — the public Reviews page's one endpoint (2026-12-16).
 *
 * Netlify redirects cannot branch on HTTP method, so this module is
 * the single redirect target and dispatches on event.httpMethod,
 * the listings.js pattern.
 *
 *   POST — write a review. Body: { author_name, rating, body,
 *          event_name?, reviewer_role? }. No sign-in: the thank-you
 *          emails ask anyone we helped with tickets to write one, and
 *          a sign-in wall would stop most of them. The control is
 *          moderation instead: a review is stored as 'pending' and
 *          is NEVER public until the desk approves it in the admin
 *          Reviews section (functions/admin-reviews.js).
 *   GET  — the public read: approved reviews only, newest first,
 *          plus the average rating and the count.
 */
const db = require('./_lib/db');
const { ok, created, badRequest, serverError, parseBody } = require('./_lib/http');

const NAME_MAX = 80;
const BODY_MAX = 2000;
const EVENT_MAX = 120;
const ROLES = ['buyer', 'seller'];

function cleanStr(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

async function createReview(event) {
  const b = parseBody(event);
  if (!b) return badRequest('Invalid JSON.');
  const authorName = cleanStr(b.author_name, NAME_MAX);
  if (!authorName) return badRequest('Your name is required.');
  const rating = Number(b.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return badRequest('A star rating from 1 to 5 is required.');
  }
  const body = cleanStr(b.body, BODY_MAX);
  if (!body) return badRequest('A few words about how it went are required.');
  const eventName = cleanStr(b.event_name, EVENT_MAX);
  const role = ROLES.includes(b.reviewer_role) ? b.reviewer_role : null;
  try {
    const id = db.newId('rev');
    const ts = db.now();
    await db.run(
      `INSERT INTO reviews (id, author_name, rating, body, event_name, reviewer_role, status, created_at, updated_at)
       VALUES (?,?,?,?,?,?,'pending',?,?)`,
      id, authorName, rating, body, eventName, role, ts, ts
    );
    await db.audit('review', id, null, 'pending', 'public-form', `Review submitted by ${authorName} (${rating} stars)`);
    return created({
      ok: true,
      review_id: id,
      message: 'Thank you. Your review is in. It will appear on the Reviews page once we have checked it, which is usually quick.',
    });
  } catch (err) { return serverError(err); }
}

async function listReviews() {
  try {
    const rows = await db.all(
      `SELECT id, author_name, rating, body, event_name, reviewer_role, created_at
         FROM reviews WHERE status = 'approved' ORDER BY created_at DESC LIMIT 100`
    );
    const count = rows.length;
    const average = count
      ? Math.round((rows.reduce((sum, r) => sum + r.rating, 0) / count) * 10) / 10
      : null;
    return ok({ reviews: rows, count, average_rating: average });
  } catch (err) { return serverError(err); }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'POST') return createReview(event);
  if (event.httpMethod === 'GET') return listReviews();
  return badRequest('GET or POST only.');
};
