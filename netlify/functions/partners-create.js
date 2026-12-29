'use strict';
/**
 * POST /api/partners — the venue partner page's "start a pilot"
 * form (Build 5, 2026-12-29). The form also submits to its Netlify
 * form, where it lands with the site's other form submissions; this
 * endpoint is the immediate half: it emails Scott at
 * scott@myplanschanged.com through the site mailer so a pilot note
 * is never waiting on someone reading a forms inbox.
 *
 * Body: { venue, name, role, email, phone?, message? }
 * The reply-to is the sender, so Scott's answer threads straight
 * back to the venue.
 */
const db = require('./_lib/db');
const mailer = require('./_lib/mailer');
const { created, badRequest, parseBody, serverError } = require('./_lib/http');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SCOTT = 'scott@myplanschanged.com';

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return badRequest('POST only.');
  const b = parseBody(event);
  if (!b) return badRequest('Invalid JSON.');
  const venue = String(b.venue || '').trim().slice(0, 200);
  const name = String(b.name || '').trim().slice(0, 120);
  const role = String(b.role || '').trim().slice(0, 120);
  const email = String(b.email || '').trim().toLowerCase();
  const phone = String(b.phone || '').trim().slice(0, 40);
  const message = String(b.message || '').trim().slice(0, 2000);
  if (!venue || !name || !role) return badRequest('Venue, name, and role are required.');
  if (!EMAIL_RE.test(email)) return badRequest('A valid email address is required.');
  try {
    const text =
      `A venue partner note from the /venues page.\n\n` +
      `Venue: ${venue}\nName: ${name}\nRole: ${role}\nEmail: ${email}\n` +
      (phone ? `Phone: ${phone}\n` : '') +
      (message ? `\nMessage:\n${message}\n` : '\nNo message.\n');
    const r = await mailer.sendMail({
      to: SCOTT,
      subject: `Pilot note from ${venue} (${name})`,
      text,
    });
    if (!r.sent) return serverError(new Error(r.error || 'mail failed'));
    return created({ ok: true });
  } catch (err) { return serverError(err); }
};
