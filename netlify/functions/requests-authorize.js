'use strict';
/**
 * /api/requests/authorize — Build 26 (2026-12-29): start (or
 * refresh) a limit order's card authorization.
 *   GET ?id=&email=  -> 302 to the Stripe authorization page.
 *     This is the target of the re-authorize email link and of
 *     the Ask form's Tier B continuation.
 *   POST { id, email } -> { url } for clients that fetch first.
 * The email must match the request's email (the link in the
 * buyer's own mailbox is the credential, as with the sign-in
 * links). The authorization itself is a Stripe Checkout Session
 * with a manual-capture PaymentIntent for the request's max
 * all-in; completion lands in the Stripe webhook, which marks
 * the request authorized and sends the confirmation email.
 */
const db = require('./_lib/db');
const stripe = require('./_lib/stripe');
const { ok, badRequest, parseBody, serverError } = require('./_lib/http');

async function start(request) {
  const session = await stripe.createAuthorizationSession({ request });
  return session.url;
}

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  const id = String((event.httpMethod === 'GET' ? q.id : (parseBody(event) || {}).id) || '').trim();
  const email = String((event.httpMethod === 'GET' ? q.email : (parseBody(event) || {}).email) || '').trim().toLowerCase();
  if (!id || !email) return badRequest('id and email are required.');
  try {
    const request = await db.get('SELECT * FROM buyer_requests WHERE id = ?', id);
    if (!request || request.email !== email || request.tier !== 'limit' || request.status !== 'open') {
      return badRequest('That limit order is not open for authorization.');
    }
    const url = await start(request);
    if (event.httpMethod === 'GET') {
      return { statusCode: 302, headers: { location: url }, body: '' };
    }
    return ok({ url });
  } catch (err) { return serverError(err); }
};
