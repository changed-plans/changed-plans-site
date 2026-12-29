'use strict';
/**
 * Build 20 (2026-12-29): per-listing page view counts, from the
 * site's own collection only (a row in listing_views written by
 * the public listing page function when it renders a live
 * listing; no third-party dependency). One counter feeds the
 * seller's manage view and the show-approach nudges (Build 13),
 * so the numbers a seller sees are the same everywhere.
 */
const db = require('./db');

const DAY = 24 * 3600 * 1000;

async function recordListingView(listingId) {
  try {
    await db.run('INSERT INTO listing_views (id, listing_id, at) VALUES (?,?,?)',
      db.newId('lvw'), listingId, db.now());
  } catch { /* a view count never blocks the page */ }
}

async function listingViews(listingId, nowMs) {
  const totalRow = await db.get('SELECT COUNT(*) AS n FROM listing_views WHERE listing_id = ?', listingId);
  const since = new Date((nowMs || Date.now()) - DAY).toISOString();
  const dayRow = await db.get('SELECT COUNT(*) AS n FROM listing_views WHERE listing_id = ? AND at > ?', listingId, since);
  return { total: Number(totalRow && totalRow.n || 0), last24h: Number(dayRow && dayRow.n || 0) };
}

module.exports = { recordListingView, listingViews };
