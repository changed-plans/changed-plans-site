'use strict';
/**
 * GET /sitemap-listings.xml — the dynamic half of the sitemap
 * (Build 1, 2026-12-29): one URL per LIVE listing page, so search
 * engines can find a listing while it can still be bought and stop
 * being sent to it once it is gone. The static sitemap.xml carries
 * the standing pages; robots.txt names both files.
 *
 * Live uses the marketplace gate (status='active' AND
 * transfer_status='verified') plus the performance-end anchor, the
 * same test listing-page.js renders by.
 */
const db = require('./_lib/db');
const { eventEndAnchorMs } = require('./_lib/event-time');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

exports.handler = async () => {
  let rows = [];
  try {
    rows = await db.all(
      `SELECT * FROM listings
        WHERE status = 'active' AND transfer_status = 'verified'
        ORDER BY event_date ASC`
    );
  } catch (err) {
    console.error('[sitemap-listings] query failed:', err);
  }
  const now = Date.now();
  const urls = rows
    .filter((l) => { const e = eventEndAnchorMs(l); return Number.isFinite(e) && e > now; })
    .map((l) => `  <url>\n    <loc>https://myplanschanged.com/listing/${esc(encodeURIComponent(l.id))}</loc>\n    <changefreq>hourly</changefreq>\n    <priority>0.8</priority>\n  </url>`)
    .join('\n');
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=900' },
    body: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`,
  };
};
