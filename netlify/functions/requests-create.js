'use strict';
/**
 * POST /api/requests — record a ticket request in the database
 * (Build 2, 2026-12-29: automatic buyer alerts).
 *
 * The Ask page and the homepage ticket-request form still submit to
 * the Netlify "ticket-request" form exactly as before; alongside
 * that submit, the page sends the same fields here (best effort:
 * sendBeacon / keepalive fetch, and a failure here never blocks or
 * fails the form). This table is the machine-readable register the
 * buyer-alert sweep (_lib/buyer-alerts.js) matches live listings
 * against. The human register in the goal workspace is unchanged.
 *
 * Body: { event_name, performance_dates?, ticket_count?,
 *         max_budget?, email }
 * max_budget arrives in dollars (the form's field) and is stored
 * as cents. The request is born 'open'; it closes when the buyer
 * asks us to close it (the alert email says how) and the desk
 * marks it, or when the desk closes it as filled or stale.
 */
const db = require('./_lib/db');
const { created, badRequest, parseBody, serverError } = require('./_lib/http');
const { dollarsToCents } = require('./_lib/money');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const b = parseBody(event);
  if (!b) return badRequest('Invalid JSON.');
  const email = String(b.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return badRequest('A valid email address is required.');
  const eventName = String(b.event_name || '').trim().slice(0, 200);
  if (!eventName) return badRequest('The event is required.');
  const datesText = String(b.performance_dates || '').trim().slice(0, 200) || null;
  let qty = parseInt(b.ticket_count, 10);
  if (!Number.isFinite(qty) || qty < 1 || qty > 8) qty = null;
  let maxBudgetCents = null;
  if (b.max_budget != null && String(b.max_budget).trim() !== '') {
    const cents = dollarsToCents(b.max_budget);
    if (Number.isFinite(cents) && cents > 0) maxBudgetCents = cents;
  }
  try {
    const id = db.newId('req');
    const ts = db.now();
    await db.run(
      `INSERT INTO buyer_requests (id, email, event_name, dates_text, qty, max_budget_cents, status, created_at, updated_at)
       VALUES (?,?,?,?,?,'open',?,?)`,
      id, email, eventName, datesText, qty, maxBudgetCents, ts, ts
    );
    return created({ ok: true, request_id: id });
  } catch (err) { return serverError(err); }
};
