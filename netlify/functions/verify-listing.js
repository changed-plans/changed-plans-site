'use strict';
/**
 * GET /api/verify?id=<listing id or listing URL> — Build 14
 * (2026-12-29): the read-only check behind the public /verify
 * page. Answers one of three plain states:
 *   live:            the listing exists and can be bought now
 *   gone:            the listing is genuine but sold or expired
 *   not_found:       no listing carries that id
 * The result carries only what the public listing page already
 * shows (event, date, venue, section and row). No seller or
 * buyer personal data, ever.
 */
const db = require('./_lib/db');
const { ok, badRequest, serverError } = require('./_lib/http');
const { formatEventWhen, eventStartMs } = require('./_lib/event-time');

function extractId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/listing\/([A-Za-z0-9_-]+)/) || s.match(/checkout\.html\?id=([A-Za-z0-9_-]+)/) || s.match(/id=([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  return s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return badRequest('GET only.');
  const id = extractId((event.queryStringParameters || {}).id);
  if (!id) return badRequest('A listing id or link is required.');
  try {
    const l = await db.get('SELECT * FROM listings WHERE id = ?', id);
    if (!l) return ok({ state: 'not_found', id });
    const publicFields = {
      id: l.id,
      event_name: l.event_name,
      when: formatEventWhen(l),
      venue: l.venue || null,
      section: l.section || null,
      row_label: l.row_label || null,
    };
    const start = eventStartMs(l);
    const ended = Number.isFinite(start) && start < Date.now() - 6 * 3600 * 1000;
    if (l.status === 'active' && l.transfer_status === 'verified' && !ended) {
      return ok({ state: 'live', listing: publicFields });
    }
    return ok({ state: 'gone', listing: publicFields });
  } catch (err) { return serverError(err); }
};
