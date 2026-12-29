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
  // Build 19 (2026-12-29): the standing discovery pages ride the
  // same dynamic sitemap: the city browse pages, the venue
  // partner page, the group admin page, and the verify page.
  const standing = ['denver', 'san-francisco-oakland', 'boston', 'san-diego', 'new-york', 'los-angeles', 'chicago']
    .map((slug) => `  <url>\n    <loc>https://myplanschanged.com/city/${slug}</loc>\n    <changefreq>daily</changefreq>\n    <priority>0.6</priority>\n  </url>`)
    .concat(['venues', 'group-admins', 'verify'].map((p) => `  <url>\n    <loc>https://myplanschanged.com/${p}</loc>\n    <changefreq>monthly</changefreq>\n    <priority>0.5</priority>\n  </url>`))
    .join('\n');
  const now = Date.now();
  const listingUrls = rows
    .filter((l) => { const e = eventEndAnchorMs(l); return Number.isFinite(e) && e > now; })
    .map((l) => `  <url>\n    <loc>https://myplanschanged.com/listing/${esc(encodeURIComponent(l.id))}</loc>\n    <changefreq>hourly</changefreq>\n    <priority>0.8</priority>\n  </url>`)
    .join('\n');
  const urls = [standing, listingUrls].filter(Boolean).join('\n');
  return {
    statusCode: 200,
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=900' },
    body: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`,
  };
};
