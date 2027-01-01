'use strict';
/**
 * GET /v/<venue-slug> — Build 10 (2026-12-29): a per-venue
 * landing page. Generated from the listings data: the venue's
 * name, its live listings on the exchange (each linking to its
 * listing page), and the sell path. A venue with no live
 * listings gets the clean fallback: the sell path plus the
 * wanted and ask paths. A slug that matches no venue in the data
 * renders the same fallback generically. The slug is the venue
 * name lowercased, non-alphanumerics collapsed to hyphens.
 *
 * Server-rendered for the same reason as the listing page
 * (Build 1): the content must exist in the first response.
 * Only public listing fields are rendered. No tracking beyond
 * the utm source tag the embed kit and the links carry.
 */
const db = require('./_lib/db');
const { formatEventWhen } = require('./_lib/event-time');

const BASE = 'https://myplanschanged.com';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }
function slugify(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

const STYLE = `
  :root{--ink:#17243a;--paper:#fffaf0;--card:#ffffff;--line:#e5ddcb;--accent:#f5cb5c;--muted:#5b6572}
  *{box-sizing:border-box} body{margin:0;font-family:Georgia,'Times New Roman',serif;background:var(--paper);color:var(--ink);line-height:1.55}
  .wrap{max-width:760px;margin:0 auto;padding:28px 20px 48px}
  .brand{font-weight:700;text-decoration:none;color:var(--ink)} .brand span{color:#8a6d1f}
  h1{font-size:2rem;line-height:1.15;margin:18px 0 6px} h2{font-size:1.25rem;margin:28px 0 8px}
  .muted{color:var(--muted)} .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin:14px 0}
  .price{font-size:1.3rem;font-weight:700}
  .btn{display:inline-block;background:var(--ink);color:var(--accent);padding:12px 18px;border-radius:8px;font-weight:700;text-decoration:none;margin:6px 8px 6px 0;min-height:48px}
  .btn.light{background:var(--card);color:var(--ink);border:1px solid var(--ink)}
  a{color:var(--ink)} footer{margin-top:36px;font-size:.85rem;color:var(--muted)}
`;

function page({ title, venueName, listings }) {
  const cards = listings.map((l) => `
    <div class="card">
      <strong>${esc(l.event_name)}</strong><br>
      <span class="muted">${esc(formatEventWhen(l) || '')}</span><br>
      <span class="price">${money(l.price_cents)}</span> <span class="muted">per ticket, face value or less${Number(l.face_price_cents) > 0 ? ` · Face value ${money(l.face_price_cents)}` : ''}</span><br>
      <a class="btn" href="/listing/${esc(l.id)}">See these tickets</a>
    </div>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} | MyPlansChanged.com</title>
<meta name="description" content="Tickets at ${esc(venueName)} listed by fans at face value or less on MyPlansChanged.com, held and verified before they can be bought.">
<link rel="canonical" href="${BASE}/v/${esc(slugify(venueName))}">
<style>${STYLE}</style></head>
<body><div class="wrap">
<a class="brand" href="/">MyPlansChanged<span>.com</span></a>
<h1>${esc(venueName)}</h1>
<p class="muted">Fan to fan tickets for this venue, listed at face value or less. Every listing is held and verified before it can be bought.</p>
${listings.length ? `<h2>Live now</h2>${cards}` : `<div class="card"><strong>No listings are live for this venue right now.</strong><br><span class="muted">When a fan lists tickets here, they will appear on this page.</span></div>`}
<h2>Can't use your tickets?</h2>
<p>List them at face value or less. The tickets transfer in first, the buyer's money is held until the transfer confirms, and a buyer whose ticket proves invalid is refunded in full.</p>
<p><a class="btn" href="/app/sell.html?utm_source=venue-page&utm_medium=venue">Sell your tickets</a>
<a class="btn light" href="/wanted">See who is looking</a>
<a class="btn light" href="/ask">Ask us to look</a></p>
<footer>MyPlansChanged.com is an independent fan to fan ticket exchange. Event names, venues and dates identify the event only. <a href="/verify">Verify a listing</a></footer>
</div></body></html>`;
}

exports.handler = async (event) => {
  const slug = (event.path || '').replace(/^\/v\/?/, '').replace(/\/$/, '');
  try {
    const rows = await db.all('SELECT * FROM listings');
    const bySlug = new Map();
    for (const l of rows) {
      if (!l.venue) continue;
      const s = slugify(l.venue);
      if (!bySlug.has(s)) bySlug.set(s, { venue: l.venue, listings: [] });
      if (l.status === 'active' && l.transfer_status === 'verified') bySlug.get(s).listings.push(l);
    }
    const hit = bySlug.get(slug);
    if (!hit) {
      return { statusCode: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: page({ title: 'Venue tickets', venueName: 'Venue tickets', listings: [] }) };
    }
    hit.listings.sort((a, b) => String(a.event_date || '').localeCompare(String(b.event_date || '')));
    return { statusCode: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: page({ title: hit.venue, venueName: hit.venue, listings: hit.listings }) };
  } catch (err) {
    return { statusCode: 500, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: page({ title: 'Venue tickets', venueName: 'Venue tickets', listings: [] }) };
  }
};

module.exports.slugify = slugify;
