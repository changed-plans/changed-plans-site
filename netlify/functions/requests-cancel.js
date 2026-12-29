'use strict';
/**
 * /api/requests/cancel — Build 26 (2026-12-29): cancel a buy
 * order (either tier) and, for a limit order, release the card
 * authorization untouched. Two doors:
 *   GET ?id=&t=<cancel token> — the link in the confirmation
 *     email; answers with a plain confirmation page.
 *   POST { id, t } or an authenticated session whose email owns
 *     the request — the account view's cancel button.
 * A capture that already happened is not a cancel: the order
 * stands and its own refund path governs.
 */
const db = require('./_lib/db');
const auth = require('./_lib/auth');
const { ok, badRequest, parseBody, serverError } = require('./_lib/http');
const { cancelLimitOrder } = require('./_lib/limit-orders');

function page(title, text) {
  return {
    statusCode: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title} | myplanschanged.com</title></head><body style="font-family:Georgia,serif;background:#fffaf0;color:#17243a"><main style="max-width:640px;margin:40px auto;padding:0 20px"><h1>${title}</h1><p>${text}</p><p><a href="/">myplanschanged.com</a></p></main></body></html>`,
  };
}

exports.handler = async (event) => {
  const q = event.queryStringParameters || {};
  const b = event.httpMethod === 'POST' ? (parseBody(event) || {}) : {};
  const id = String(q.id || b.id || '').trim();
  const token = String(q.t || b.t || '').trim();
  if (!id) return badRequest('id is required.');
  try {
    const request = await db.get('SELECT * FROM buyer_requests WHERE id = ?', id);
    if (!request) return event.httpMethod === 'GET' ? page('Not found', 'No buy order carries that link.') : badRequest('Not found.');
    let allowed = token && request.cancel_token && token === request.cancel_token;
    if (!allowed && event.httpMethod === 'POST') {
      const user = await auth.userFromEvent(event);
      allowed = !!(user && user.email === request.email);
    }
    if (!allowed) return badRequest('That cancel link is not valid for this order.');
    if (request.status !== 'open') {
      return event.httpMethod === 'GET'
        ? page('Already closed', 'This buy order is no longer open, so there is nothing to cancel.')
        : ok({ ok: true, already: true });
    }
    if (request.tier === 'limit') {
      const r = await cancelLimitOrder(request);
      if (!r.ok) return badRequest('This order could not be cancelled: ' + (r.reason || 'unknown'));
    } else {
      await db.run("UPDATE buyer_requests SET status = 'closed', updated_at = ? WHERE id = ?", db.now(), id);
    }
    return event.httpMethod === 'GET'
      ? page('Buy order cancelled', request.tier === 'limit'
          ? 'Your limit order is cancelled and the authorization has been released untouched. No charge was made.'
          : 'Your buy order is cancelled. We will not email you about this show again.')
      : ok({ ok: true });
  } catch (err) { return serverError(err); }
};
