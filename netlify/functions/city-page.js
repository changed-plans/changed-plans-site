'use strict';
/**
 * GET /city/<slug> — Build 19 (2026-12-29): one public browse
 * page per active test metro (the consumer-test metros in the
 * rollout record: Denver, San Francisco/Oakland, Boston, plus
 * San Diego, New York, Los Angeles, and Chicago as the Tier 1
 * test metros). Each page lists the metro's live listings
 * soonest first, its public wants from wanted.json (public ads
 * only, no contacts), and links to sell, wanted, and ask. A
 * metro with nothing live shows those paths and the
 * verification line, never an empty void. Generated from the
 * same listings data as the listing pages and the homepage
 * strip.
 */
const db = require('./_lib/db');
const { formatEventWhen, eventStartMs } = require('./_lib/event-time');

const BASE = 'https://myplanschanged.com';

const METROS = [
  { slug: 'denver', name: 'Denver', states: ['CO'], cities: ['denver', 'aurora', 'boulder', 'lakewood'] },
  { slug: 'san-francisco-oakland', name: 'San Francisco and Oakland', states: ['CA'], cities: ['san francisco', 'oakland', 'berkeley', 'san jose'] },
  { slug: 'boston', name: 'Boston', states: ['MA'], cities: ['boston', 'cambridge', 'somerville', 'worcester'] },
  { slug: 'san-diego', name: 'San Diego', states: ['CA'], cities: ['san diego', 'chula vista', 'oceanside'] },
  { slug: 'new-york', name: 'New York', states: ['NY'], cities: ['new york', 'brooklyn', 'queens', 'bronx'] },
  { slug: 'los-angeles', name: 'Los Angeles', states: ['CA'], cities: ['los angeles', 'hollywood', 'inglewood', 'pasadena', 'anaheim'] },
  { slug: 'chicago', name: 'Chicago', states: ['IL'], cities: ['chicago', 'evanston', 'rosemont'] },
];

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }

const STYLE = `
  :root{--ink:#17243a;--paper:#fffaf0;--card:#ffffff;--line:#e5ddcb;--accent:#f5cb5c;--muted:#5b6572}
  *{box-sizing:border-box} body{margin:0;font-family:Georgia,'Times New Roman',serif;background:var(--paper);color:var(--ink);line-height:1.55}
  .wrap{max-width:760px;margin:0 auto;padding:28px 20px 48px}
  .brand{font-weight:700;text-decoration:none;color:var(--ink)} .brand span{color:#8a6d1f}
  h1{font-size:2rem;line-height:1.15;margin:18px 0 6px} h2{font-size:1.25rem;margin:28px 0 8px}
  .muted{color:var(--muted)} .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin:14px 0}
  .price{font-size:1.25rem;font-weight:700}
  .btn{display:inline-block;background:var(--ink);color:var(--accent);padding:12px 18px;border-radius:8px;font-weight:700;text-decoration:none;margin:6px 8px 6px 0;min-height:48px}
  .btn.light{background:var(--card);color:var(--ink);border:1px solid var(--ink)}
  a{color:var(--ink)} footer{margin-top:36px;font-size:.85rem;color:var(--muted)}
`;

function inMetro(listing, metro) {
  const loc = String(listing.location || '').toLowerCase();
  const state = String(listing.event_state || '').toUpperCase();
  if (metro.cities.some((c) => loc.includes(c))) return true;
  return metro.states.includes(state) && metro.cities.some((c) => loc.includes(c));
}

function render(metro, listings, wants) {
  const cards = listings.map((l) => `
    <div class="card">
      <strong>${esc(l.event_name)}</strong><br>
      <span class="muted">${esc(formatEventWhen(l) || '')}${l.venue ? ' · ' + esc(l.venue) : ''}</span><br>
      <span class="price">${money(l.price_cents)}</span> <span class="muted">per ticket, face value or less${Number(l.face_price_cents) > 0 ? ` · Face value ${money(l.face_price_cents)}` : ''}</span><br>
      <a class="btn" href="/listing/${esc(l.id)}">See these tickets</a>
    </div>`).join('');
  const wantRows = wants.map((w) => `<div class="card"><strong>${esc(w.event || '')}</strong><br><span class="muted">${esc(w.city || metro.name)}${w.dates ? ' · ' + esc(w.dates) : ''}${w.qty ? ' · ' + esc(String(w.qty)) + ' wanted' : ''}</span></div>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(metro.name)} tickets at face value or less | MyPlansChanged.com</title>
<meta name="description" content="Fan to fan tickets in ${esc(metro.name)} at face value or less on MyPlansChanged.com. Every listing is held and verified before it can be bought.">
<link rel="canonical" href="${BASE}/city/${metro.slug}">
<style>${STYLE}</style></head>
<body><div class="wrap">
<a class="brand" href="/">MyPlansChanged<span>.com</span></a>
<h1>${esc(metro.name)} tickets</h1>
<p class="muted">Fan to fan tickets at face value or less. Every listing is held and verified before it can be bought, and a buyer whose ticket proves invalid is refunded in full.</p>
<h2>Live now</h2>
${listings.length ? cards : `<div class="card"><strong>No listings are live in ${esc(metro.name)} right now.</strong><br><span class="muted">New listings appear here the moment they go live.</span></div>`}
${wants.length ? `<h2>Buyers looking in ${esc(metro.name)}</h2>${wantRows}` : ''}
<h2>Your plans changed?</h2>
<p><a class="btn" href="/app/sell.html?utm_source=city-page&utm_medium=${metro.slug}">Sell your tickets</a>
<a class="btn light" href="/wanted">Wanted board</a>
<a class="btn light" href="/ask">Ask us to look</a></p>
<footer>MyPlansChanged.com is an independent fan to fan ticket exchange. Event names, venues and dates identify the event only. <a href="/verify">Verify a listing</a></footer>
</div></body></html>`;
}

exports.handler = async (event) => {
  const slug = (event.path || '').replace(/^\/city\/?/, '').replace(/\/$/, '');
  const metro = METROS.find((m) => m.slug === slug);
  if (!metro) {
    return { statusCode: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Not found</title></head><body><p>That city page does not exist. <a href="/">MyPlansChanged.com</a></p></body></html>' };
  }
  try {
    const rows = await db.all(
      `SELECT * FROM listings WHERE status = 'active' AND transfer_status = 'verified'`
    );
    const nowMs = Date.now();
    const listings = rows
      .filter((l) => inMetro(l, metro))
      .filter((l) => { const s = eventStartMs(l); return !Number.isFinite(s) || s >= nowMs - 6 * 3600 * 1000; })
      .sort((a, b) => (eventStartMs(a) || Infinity) - (eventStartMs(b) || Infinity));
    let wants = [];
    try {
      const res = await fetch(`${BASE}/wanted.json`);
      if (res.ok) {
        const data = await res.json();
        const ads = Array.isArray(data) ? data : (data.wants || data.ads || []);
        wants = ads.filter((w) => {
          const city = String(w.city || '').toLowerCase();
          return metro.cities.some((c) => city.includes(c)) || city.includes(metro.name.toLowerCase());
        }).slice(0, 6);
      }
    } catch { /* wants are a bonus on this page, never a dependency */ }
    return { statusCode: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: render(metro, listings, wants) };
  } catch (err) {
    return { statusCode: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: render(metro, [], []) };
  }
};

module.exports.METROS = METROS;
