'use strict';
/**
 * POST /api/interest — register interest from a per-show landing page.
 *
 * Body: { show_slug, email, name?, side?, utm? } where side is 'buy'
 * (tell me when seats list) or 'sell' (I hold tickets I may not use).
 * No sign-in: this is the top of the funnel for a consumer test, and the
 * register is how a show with no listings yet still collects its crowd.
 * Rows land in the interests table with their channel fields attached,
 * so a registration can be credited to the channel that produced it.
 * The show list is the two consumer tests' shows: the DCPA test's
 * three, and the San Francisco / Oakland test's three (added
 * 2026-12-03), plus Kodo (added 2026-12-04 on the policy-first
 * scan). A slug outside the list is refused rather than stored
 * as noise. There is deliberately no Nutcracker slug: that show's
 * transfer question is unresolved, so it has no page and no register.
 */
const db = require('./_lib/db');
const { created, badRequest, parseBody, serverError } = require('./_lib/http');

const SHOWS = {
  'a-christmas-carol': 'A Christmas Carol',
  'elf-the-musical': 'Elf The Musical',
  'the-book-of-mormon': 'The Book of Mormon',
  'hadestown': 'Hadestown',
  'kodo': 'Kodo',
  'primus': 'Primus',
  'the-outsiders': 'The Outsiders',
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const b = parseBody(event);
  if (!b) return badRequest('Invalid JSON.');

  const showName = SHOWS[b.show_slug];
  if (!showName) return badRequest('Unknown show. Interest is registered per show, from its page.');
  const email = String(b.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return badRequest('A valid email address is required.');
  const side = b.side === 'sell' ? 'sell' : 'buy';
  const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 120) : null;

  const src = b.utm && typeof b.utm === 'object' ? b.utm : b;
  const pick = (k) => {
    const v = src[k];
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null;
  };

  try {
    const id = db.newId('int');
    await db.run(
      `INSERT INTO interests (id, show_slug, email, name, side,
         utm_source, utm_medium, utm_campaign, utm_content, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id, b.show_slug, email, name, side,
      pick('utm_source'), pick('utm_medium'), pick('utm_campaign'), pick('utm_content'),
      db.now()
    );
    return created({ ok: true, interest_id: id, show: showName, side });
  } catch (err) { return serverError(err); }
};
