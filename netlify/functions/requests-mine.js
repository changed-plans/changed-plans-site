'use strict';
/**
 * GET /api/requests/mine — Build 26 (2026-12-29): the signed-in
 * member's own buy orders (both tiers), for the account view on
 * the order page. Only the member's own rows, keyed by their
 * account email; budgets stay off every other surface.
 */
const db = require('./_lib/db');
const auth = require('./_lib/auth');
const { ok, serverError } = require('./_lib/http');
const { formatCents } = require('./_lib/money');

exports.handler = async (event) => {
  try {
    const user = await auth.userFromEvent(event);
    if (!user) return ok({ requests: [] });
    const rows = await db.all('SELECT * FROM buyer_requests WHERE email = ? ORDER BY created_at DESC', user.email);
    return ok({
      requests: rows.map((r) => ({
        id: r.id, event_name: r.event_name, tier: r.tier || 'alert', status: r.status,
        auth_status: r.auth_status || 'none',
        max_all_in: r.max_budget_cents ? formatCents(r.max_budget_cents) : null,
        deadline: r.deadline_text || null,
        matched_order_id: r.matched_order_id || null,
        can_cancel: r.status === 'open',
      })),
    });
  } catch (err) { return serverError(err); }
};
