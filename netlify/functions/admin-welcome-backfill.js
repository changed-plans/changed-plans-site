'use strict';
/**
 * /api/admin/welcome-backfill — the one-time welcome-letter catch-up
 * (Scott, 2026-12-25). The automatic welcome send in _lib/auth.js
 * covers accounts created from its deploy onward; the accounts that
 * already existed (24 on the morning of 2026-12-25) are covered here,
 * at the desk, by the signed-in admin — the only session that can
 * read the member list at all.
 *
 *   GET  -> { total, pending } — how many accounts exist and how
 *           many have not received the letter yet (the Members
 *           section prints the count on its send button).
 *   POST -> sends the letter to every account whose
 *           users.welcome_sent_at is still NULL, oldest first,
 *           through _lib/welcome.js — the same code path, From
 *           identity, and marker as the automatic send — and
 *           returns { pending_before, sent, failed, failures }.
 *
 * Admin-gated by auth.adminUser() exactly like every other
 * /api/admin/* handler. Idempotent by construction: the marker is
 * the record, so a second POST sends only to accounts still
 * unmarked (for example, ones whose first send failed). Nobody is
 * excluded: Scott's own and the desk's operational accounts receive
 * the letter like any other member, and the desk can see exactly
 * who they are in the Members list above the button.
 */
const db = require('./_lib/db');
const { ok, badRequest, forbidden, serverError } = require('./_lib/http');
const auth = require('./_lib/auth');
const welcome = require('./_lib/welcome');

const LIMIT = 500;

exports.handler = async (event) => {
  const admin = await auth.adminUser(event);
  if (!admin) return forbidden('Admin only.');
  try {
    if (event.httpMethod === 'GET') {
      const totalRow = await db.get('SELECT COUNT(*) AS n FROM users');
      const pendingRow = await db.get('SELECT COUNT(*) AS n FROM users WHERE welcome_sent_at IS NULL');
      return ok({
        total: Number((totalRow && totalRow.n) || 0),
        pending: Number((pendingRow && pendingRow.n) || 0),
      });
    }
    if (event.httpMethod !== 'POST') return badRequest('GET or POST only.');

    const users = await db.all(
      `SELECT * FROM users WHERE welcome_sent_at IS NULL ORDER BY created_at ASC LIMIT ${LIMIT}`
    );
    let sent = 0;
    const failures = [];
    for (const user of users) {
      const result = await welcome.sendWelcomeOnce(user);
      if (result && result.sent) {
        sent += 1;
      } else {
        failures.push({ email: user.email, error: (result && result.error) || 'not sent' });
      }
    }
    return ok({ pending_before: users.length, sent, failed: failures.length, failures });
  } catch (err) { return serverError(err); }
};
