'use strict';
/**
 * site-stats.js — the nightly GoatCounter poll behind the Desk's
 * Site activity section (Scott approved the build on 2026-12-27: he
 * asked for the site's activity graphs in the Desk each morning
 * rather than a separate dashboard trip).
 *
 * Once per UTC day, on the scheduled-sweep tick, this reads the
 * trailing 31 days from the GoatCounter API for myplanschanged
 * (total visitors per day, top pages, top referrers) and stores
 * snapshots in Neon:
 *   - site_stats_daily: one row per day (date, visits, polled_at),
 *     upserted by date, so the first poll seeds the full trailing
 *     month and later polls only refresh it;
 *   - site_stats_windows: the top pages and top referrers for the
 *     trailing 7 and 30 day windows, replaced whole on each poll.
 * The Desk reads the snapshots back through
 * functions/admin-site-activity.js; nothing in the read path talks
 * to GoatCounter, so the Desk stays fast and works even when
 * GoatCounter is down.
 *
 * The API token lives ONLY in the GOATCOUNTER_API_TOKEN Netlify
 * environment variable. It is never committed, never logged, and
 * never returned. With no token set the poll is a silent no-op, so
 * the sweep is unaffected until the variable exists.
 *
 * The once-a-day gate is the newest polled_at in site_stats_daily:
 * a poll runs only when that marker predates the current UTC day.
 * The poll never throws (the transfer-chase pattern): a GoatCounter
 * or database problem is logged and reported in the return value,
 * and must not break the reservation sweep it rides on.
 *
 * GoatCounter counts visitors (sessions), not unique people, and
 * its day boundaries follow the site's configured timezone; the
 * dates stored here are the days GoatCounter itself reports.
 *
 * Entry point: functions/scheduled-sweep.js, on the same 5-minute
 * Netlify schedule as the reservation-expiry sweep and the transfer
 * chase (declared in netlify.toml). The Desk can also force one poll
 * at any time via POST /api/admin/stats-poll
 * (functions/admin-stats-poll.js, added 2026-12-29), which passes
 * { force: true } to skip the once-a-day gate and returns this
 * poll's result to the admin — the repair surface for a poll whose
 * failures otherwise reach only the function log.
 *
 * The five calls are spaced ~300ms apart and a 429 is retried
 * (honoring GoatCounter's own "try again in" guidance, up to 3
 * retries per call): the API's 4 requests/second limit otherwise
 * killed the poll mid-burst, after the token was fixed, at
 * /stats/toprefs (repair, 2026-12-29).
 */
const db = require('./db');

const GC_API = 'https://myplanschanged.goatcounter.com/api/v0';
const TRAILING_DAYS = 31; // daily rows kept fresh: today + 30 back
const TOP_LIMIT = 10;
// GoatCounter's API allows 4 requests/second. The poll spaces its
// five calls out and retries a 429 instead of failing the whole
// poll before anything is written (repair, 2026-12-29).
const INTER_CALL_DELAY_MS = 300;
const MAX_429_RETRIES = 3;

function utcDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function shiftDay(day, delta) {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return utcDay(d.getTime());
}

// GoatCounter wants range bounds rounded to the hour.
function hourFloorIso(ms) {
  return new Date(Math.floor(ms / 3600000) * 3600000).toISOString();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// How long to wait before retrying a 429. GoatCounter names its
// own wait in the error body ("rate limited exceeded; try again in
// 492.53625ms") and reports the reset window in its rate-limit
// headers (seconds); honor either when it can be read, with a
// small cushion, and otherwise back off ~600ms, ~1200ms, ~2400ms.
function retryWaitMs(res, data, attempt) {
  const m = /try again in\s+([\d.]+)\s*(ms|s)\b/i.exec((data && data.error) || '');
  if (m) {
    const ms = parseFloat(m[1]) * (m[2].toLowerCase() === 's' ? 1000 : 1);
    if (ms > 0) return Math.ceil(ms) + 50;
  }
  const headers = res && res.headers;
  if (headers && typeof headers.get === 'function') {
    const retryAfter = Number(headers.get('retry-after'));
    if (retryAfter > 0) return retryAfter * 1000 + 50;
    const reset = Number(headers.get('x-rate-limit-reset'));
    if (reset > 0) return reset * 1000 + 50;
  }
  return 600 * (2 ** attempt);
}

async function gcGet(path, token, fetchImpl) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(GC_API + path, {
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) return data;
    if (res.status === 429 && attempt < MAX_429_RETRIES) {
      await sleep(retryWaitMs(res, data, attempt));
      continue;
    }
    throw new Error(`GoatCounter ${path.split('?')[0]} failed (${res.status}): ${(data && data.error) || 'unknown error'}`);
  }
}

// Pure shaping helpers, exported for the harness. Each tolerates a
// missing or malformed payload by returning the empty shape.
function shapeDaily(totalResp) {
  const byDay = {};
  const stats = (totalResp && totalResp.stats) || [];
  for (const s of stats) {
    if (s && s.day) byDay[s.day] = Number(s.daily || 0);
  }
  return byDay;
}

function shapeTopPages(hitsResp) {
  const hits = (hitsResp && hitsResp.hits) || [];
  return hits
    .filter((h) => h && h.path)
    .slice(0, TOP_LIMIT)
    .map((h) => ({ path: h.path, count: Number(h.count || 0) }));
}

function shapeTopRefs(refsResp) {
  const stats = (refsResp && refsResp.stats) || [];
  return stats
    .filter((r) => r && (r.name || r.id))
    .slice(0, TOP_LIMIT)
    .map((r) => ({ name: r.name || r.id, count: Number(r.count || 0) }));
}

async function pollSiteStats(actor = 'site-stats', fetchImpl, options = {}) {
  const doFetch = fetchImpl || fetch;
  try {
    const token = process.env.GOATCOUNTER_API_TOKEN;
    if (!token) return { polled: false, actor, reason: 'GOATCOUNTER_API_TOKEN is not set' };

    const nowMs = Date.now();
    const today = utcDay(nowMs);
    const marker = await db.get('SELECT MAX(polled_at) AS last FROM site_stats_daily');
    if (!options.force && marker && marker.last && marker.last >= `${today}T00:00:00`) {
      return { polled: false, actor, reason: 'already polled today', last_polled_at: marker.last };
    }

    const end = hourFloorIso(nowMs);
    const startDay = shiftDay(today, -(TRAILING_DAYS - 1));
    const start = `${startDay}T00:00:00.000Z`;
    const start7 = `${shiftDay(today, -6)}T00:00:00.000Z`;
    const range = `start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
    const range7 = `start=${encodeURIComponent(start7)}&end=${encodeURIComponent(end)}`;

    const totalResp = await gcGet(`/stats/total?${range}`, token, doFetch);
    await sleep(INTER_CALL_DELAY_MS);
    const hits30 = await gcGet(`/stats/hits?${range}&limit=${TOP_LIMIT}`, token, doFetch);
    await sleep(INTER_CALL_DELAY_MS);
    const refs30 = await gcGet(`/stats/toprefs?${range}&limit=${TOP_LIMIT}`, token, doFetch);
    await sleep(INTER_CALL_DELAY_MS);
    const hits7 = await gcGet(`/stats/hits?${range7}&limit=${TOP_LIMIT}`, token, doFetch);
    await sleep(INTER_CALL_DELAY_MS);
    const refs7 = await gcGet(`/stats/toprefs?${range7}&limit=${TOP_LIMIT}`, token, doFetch);

    const byDay = shapeDaily(totalResp);
    const polledAt = db.now();
    let daysWritten = 0;
    for (let i = 0; i < TRAILING_DAYS; i++) {
      const day = shiftDay(startDay, i);
      await db.run(
        `INSERT INTO site_stats_daily (date, visits, polled_at) VALUES (?, ?, ?)
         ON CONFLICT (date) DO UPDATE SET visits = excluded.visits, polled_at = excluded.polled_at`,
        day, byDay[day] || 0, polledAt
      );
      daysWritten++;
    }
    const windows = [
      ['7d', shapeTopPages(hits7), shapeTopRefs(refs7)],
      ['30d', shapeTopPages(hits30), shapeTopRefs(refs30)],
    ];
    for (const [key, pages, refs] of windows) {
      await db.run(
        `INSERT INTO site_stats_windows (window_key, top_pages, top_refs, polled_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (window_key) DO UPDATE SET top_pages = excluded.top_pages, top_refs = excluded.top_refs, polled_at = excluded.polled_at`,
        key, JSON.stringify(pages), JSON.stringify(refs), polledAt
      );
    }
    return {
      polled: true, actor, polled_at: polledAt, days_written: daysWritten,
      yesterday: shiftDay(today, -1), yesterday_visits: byDay[shiftDay(today, -1)] || 0,
    };
  } catch (err) {
    console.error('[site-stats] poll failed:', err);
    return { polled: false, actor, error: String((err && err.message) || err) };
  }
}

module.exports = { pollSiteStats, shapeDaily, shapeTopPages, shapeTopRefs, TRAILING_DAYS, TOP_LIMIT };
