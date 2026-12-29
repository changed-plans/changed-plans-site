'use strict';
/**
 * Build 13 (2026-12-29): seller show-approach nudges. Two
 * automatic emails per live listing, through the site mailer
 * from noreply@: one in the 48-hour window before the
 * performance, one in the show-day window (the last 12 hours
 * before the start, which for an evening show is that morning).
 * Each is short and factual: the listing is live, its current
 * price, the drop state if the price engine has moved it, the
 * view count from the listing page counter (Build 20, same
 * numbers the seller's manage view shows), and links to the
 * listing page and the sell/manage page.
 *
 * Once per listing per nudge type: the marker column is written
 * only after the mailer confirms, and a listing with a marker is
 * never selected again. A listing whose performance time cannot
 * be determined is skipped and counted in the result, never
 * emailed. Rides the scheduled sweep beside the transfer chase,
 * the buyer alerts, and the hold recovery.
 */
const db = require('./db');
const mailer = require('./mailer');
const { eventStartMs, formatEventWhen } = require('./event-time');
const { listingViews } = require('./listing-views');

const BASE = 'https://myplanschanged.com';
const H48 = 48 * 3600 * 1000;
const H12 = 12 * 3600 * 1000;

function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }

function nudgeKindFor(listing, nowMs) {
  const start = eventStartMs(listing);
  if (!Number.isFinite(start)) return 'skip-unknown-time';
  const until = start - nowMs;
  if (until <= 0) return null; // performance has started or passed
  if (until <= H12) return listing.nudge_showday_sent_at ? null : 'showday';
  if (until <= H48) return listing.nudge_48h_sent_at ? null : 'h48';
  return null;
}

function nudgeText(listing, kind, views) {
  const when = formatEventWhen(listing) || 'soon';
  const lines = [
    kind === 'showday'
      ? `Your listing is live for today's performance: ${listing.event_name}, ${when}.`
      : `Your listing is live: ${listing.event_name}, ${when}.`,
    `Current price: ${money(listing.price_cents)} per ticket.`,
  ];
  if (Number(listing.initial_price_cents) > Number(listing.price_cents)) {
    lines.push(`The price has moved down from ${money(listing.initial_price_cents)} on the drop schedule you set.`);
  } else if (listing.price_drops_enabled) {
    lines.push('Your drop schedule is on; the price has not moved yet.');
  } else {
    lines.push('Price drops are off for this listing.');
  }
  if (views && views.total > 0) {
    lines.push(`Fans have viewed the listing page ${views.total} time${views.total === 1 ? '' : 's'}${views.last24h > 0 ? `, ${views.last24h} of them in the last 24 hours` : ''}.`);
  }
  lines.push(`Your listing page: ${BASE}/listing/${listing.id}`);
  lines.push(`Manage, change the price, or pull the listing: ${BASE}/app/sell.html`);
  return lines.join('\n');
}

async function runShowNudges(nowMs) {
  const rows = await db.all(
    `SELECT l.*, u.email AS seller_email
       FROM listings l JOIN users u ON u.id = l.seller_id
      WHERE l.status = 'active' AND l.transfer_status = 'verified'
        AND (l.nudge_48h_sent_at IS NULL OR l.nudge_showday_sent_at IS NULL)`
  );
  const out = { considered: rows.length, sent48: 0, sentShowday: 0, skippedUnknownTime: 0 };
  for (const listing of rows) {
    const kind = nudgeKindFor(listing, nowMs);
    if (kind === 'skip-unknown-time') { out.skippedUnknownTime += 1; continue; }
    if (!kind) continue;
    if (!listing.seller_email) continue;
    const views = await listingViews(listing.id, nowMs).catch(() => ({ total: 0, last24h: 0 }));
    const subject = kind === 'showday'
      ? `Today: your ${listing.event_name} listing is live`
      : `Your ${listing.event_name} listing is live`;
    const r = await mailer.sendMail({ to: listing.seller_email, subject, text: nudgeText(listing, kind, views) });
    if (!r.sent) continue;
    const col = kind === 'showday' ? 'nudge_showday_sent_at' : 'nudge_48h_sent_at';
    await db.run(`UPDATE listings SET ${col} = ? WHERE id = ?`, db.now(), listing.id);
    if (kind === 'showday') out.sentShowday += 1; else out.sent48 += 1;
  }
  return out;
}

module.exports = { runShowNudges, nudgeKindFor, nudgeText };
