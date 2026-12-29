'use strict';
/**
 * GET /listing/:id — the public, indexable page for ONE listing
 * (Build 1, 2026-12-29, Scott's approval: search visibility for
 * listings, so a Google search for a show's tickets can land on a
 * real page instead of only the app feed).
 *
 * Server-rendered on purpose: the title, meta description, Open
 * Graph tags and the event details are in the first HTML a crawler
 * receives, which client-side rendering cannot promise. Routed by
 * the /listing/* splat redirect in netlify.toml.
 *
 * LIVE means the same gate as the marketplace feed (Code #4):
 * status='active' AND transfer_status='verified', and the
 * performance has not ended (eventEndAnchorMs, so a bare calendar
 * date stays live through its own evening). A listing that is not
 * live (sold, reserved, expired, or never verified) renders a
 * plain "these tickets are gone" page with a noindex tag and a
 * path to /wanted and /ask, so a shared or indexed link never
 * dead-ends and never advertises tickets that cannot be bought.
 * An unknown id gets the same gone page with a 404 status.
 *
 * The fee sentence is NOT carried here: its website homes are the
 * Code, the About parenthetical, and checkout's fee breakdown
 * (Scott's placement ruling, 2026-12-01). This page states the
 * price and the face value, and checkout states the fee.
 */
const db = require('./_lib/db');
const { formatCents } = require('./_lib/money');
const { eventEndAnchorMs, formatEventWhen } = require('./_lib/event-time');

const SITE = 'https://myplanschanged.com';

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pageShell({ title, description, canonical, noindex, body }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
${noindex ? '<meta name="robots" content="noindex" />\n' : ''}<link rel="canonical" href="${esc(canonical)}" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="myplanschanged.com" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
<meta property="og:url" content="${esc(canonical)}" />
<style>
  body{font-family:Georgia,'Times New Roman',serif;background:#f7f3ea;color:#17243a;margin:0}
  .wrap{max-width:760px;margin:0 auto;padding:32px 20px 56px}
  .micro{font-family:Verdana,sans-serif;font-size:.72rem;letter-spacing:.08em;text-transform:uppercase;color:#6b7280}
  h1{font-size:2rem;line-height:1.15;margin:.3em 0}
  .meta{color:#4b5563}
  .card{background:#fff;border:1px solid #e5e0d0;border-radius:12px;padding:22px;margin-top:20px}
  .row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #eee}
  .row:last-child{border-bottom:0}
  .btn{display:inline-block;background:#17243a;color:#fff;padding:14px 22px;border-radius:10px;text-decoration:none;font-weight:700;margin-top:18px}
  .accent{color:#8a6d1f}
  a{color:#17243a}
</style>
</head>
<body>
<main class="wrap">
<p class="micro"><a href="/">myplanschanged.com</a> · a fan to fan ticket exchange</p>
${body}
<p class="meta" style="margin-top:28px">Looking for something else? <a href="/wanted">See what fans are looking for</a> or <a href="/ask">ask us to look for you</a>. Holding tickets you cannot use? <a href="/app/sell.html">Sell them at face value or less</a>.</p>
</main>
</body>
</html>`;
}

function gonePage(id, statusCode) {
  const body = `
<h1>These tickets are gone</h1>
<p class="meta">This listing is no longer available. It may have sold, or the performance may have passed.</p>
<div class="card">
  <p style="margin-top:0">Two ways to keep looking:</p>
  <p><a class="btn" href="/ask">Ask us to look for tickets</a></p>
  <p><a href="/wanted">See the wanted board</a>, where fans post what they are looking for.</p>
</div>`;
  return {
    statusCode,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' },
    body: pageShell({
      title: 'These tickets are gone | myplanschanged.com',
      description: 'This listing is no longer available. Ask us to look for tickets, or see what other fans are looking for on the wanted board.',
      canonical: `${SITE}/listing/${encodeURIComponent(id)}`,
      noindex: true,
      body,
    }),
  };
}

exports.handler = async (event) => {
  const path = String((event && event.path) || '');
  const id = decodeURIComponent(path.split('/').filter(Boolean).pop() || '');
  if (!id) return gonePage('', 404);
  let listing;
  try {
    listing = await db.get('SELECT * FROM listings WHERE id = ?', id);
  } catch (err) {
    console.error('[listing-page] lookup failed:', err);
    return gonePage(id, 404);
  }
  if (!listing) return gonePage(id, 404);

  const endMs = eventEndAnchorMs(listing);
  const live = listing.status === 'active'
    && listing.transfer_status === 'verified'
    && Number.isFinite(endMs)
    && endMs > Date.now();
  if (!live) return gonePage(id, 200);

  const when = formatEventWhen(listing);
  const title = `${listing.event_name} tickets at ${listing.venue}, ${listing.location} | myplanschanged.com`;
  const description = `${listing.qty} ticket(s) for ${listing.event_name} at ${listing.venue} in ${listing.location}, ${when}. ${listing.seats}. ${formatCents(listing.price_cents)} each, at face value or less, from a fan who cannot go.`;
  const canonical = `${SITE}/listing/${encodeURIComponent(listing.id)}`;
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Event',
    name: listing.event_name,
    location: { '@type': 'Place', name: listing.venue, address: listing.location },
    offers: {
      '@type': 'Offer',
      url: `${SITE}/app/checkout.html?id=${encodeURIComponent(listing.id)}`,
      price: (listing.price_cents / 100).toFixed(2),
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
    },
  };
  const body = `
<h1>${esc(listing.event_name)}</h1>
<p class="meta">${esc(when)} · ${esc(listing.venue)} · ${esc(listing.location)}</p>
<div class="card">
  <div class="row"><span>Seats</span><strong>${esc(listing.seats)}</strong></div>
  <div class="row"><span>Tickets</span><strong>${esc(listing.qty)}</strong></div>
  <div class="row"><span>Price each</span><strong>${esc(formatCents(listing.price_cents))}</strong></div>
  <div class="row"><span>Face value each</span><strong>${esc(formatCents(listing.face_price_cents))}</strong></div>
  ${listing.restrictions ? `<div class="row"><span>Good to know</span><span>${esc(listing.restrictions)}</span></div>` : ''}
  <a class="btn" href="/app/checkout.html?id=${encodeURIComponent(listing.id)}">Buy these tickets</a>
  <p class="meta">A fan who cannot go listed these at face value or less, never above. Your money stays held until the transfer checks out, and a buyer whose ticket proves invalid is refunded in full.</p>
</div>
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`;
  return {
    statusCode: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' },
    body: pageShell({ title, description, canonical, noindex: false, body }),
  };
};
