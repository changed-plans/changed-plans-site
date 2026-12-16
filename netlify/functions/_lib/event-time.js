'use strict';
/**
 * Event date handling for stored listing dates.
 *
 * listings.event_date is TEXT and arrives in two shapes: a true instant
 * ('2027-01-11T01:30:00.000Z', the performance's actual start) and a
 * bare calendar date ('2027-01-10'), which the Sell form also produces
 * as a midnight-UTC instant. Date.parse on a bare date yields midnight
 * UTC: rendered in any US timezone that is the PREVIOUS day (the
 * 1/9-for-1/10 bug a buyer reported on 2026-12-15), and every clock
 * keyed to the performance start fires about a day early.
 *
 * These helpers keep the calendar date honest. A bare date means "this
 * calendar date, in the event's own timezone": its day starts at local
 * midnight (so the late-seating disclosure is never late) and ends at
 * local 23:59:59.999 (so sales-close and payout clocks never run
 * early). A true instant is used exactly as stored.
 */
const STATE_TZ = {
  CO: 'America/Denver',
  CA: 'America/Los_Angeles',
  NY: 'America/New_York',
  MA: 'America/New_York',
  IL: 'America/Chicago',
};

/** The listing's US state code, from its stored state or its location. */
function stateOf(listing) {
  if (!listing) return null;
  const raw = String(listing.event_state || '').toUpperCase();
  const m = raw.match(/[A-Z]{2}/);
  if (m && STATE_TZ[m[0]]) return m[0];
  const loc = String(listing.location || '').match(/,\s*([A-Za-z]{2})\s*$/);
  if (loc && STATE_TZ[loc[1].toUpperCase()]) return loc[1].toUpperCase();
  return null;
}

/**
 * Classify a stored event_date: { kind: 'instant', ms } for a real
 * start time, { kind: 'date', y, mo, d } for a bare calendar date or a
 * midnight-UTC instant (the shapes that carry a date but no time).
 */
function storedParts(v) {
  if (!v) return null;
  const s = String(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) {
    const ms = Date.parse(s);
    return Number.isFinite(ms) ? { kind: 'instant', ms } : null;
  }
  const dateOnly = !m[4];
  const midnightUtc =
    m[4] === '00' && m[5] === '00' && (!m[6] || m[6] === '00') && /(Z|[+-]00:?00)$/.test(s);
  if (dateOnly || midnightUtc) return { kind: 'date', y: +m[1], mo: +m[2], d: +m[3] };
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? { kind: 'instant', ms } : null;
}

/** UTC offset (ms) of an IANA timezone at an instant, via Intl. */
function tzOffsetMs(tz, ms) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const parts = {};
  for (const p of dtf.formatToParts(new Date(ms))) parts[p.type] = p.value;
  const asUTC = Date.UTC(
    +parts.year,
    +parts.month - 1,
    +parts.day,
    +parts.hour % 24,
    +parts.minute,
    +parts.second
  );
  return asUTC - Math.floor(ms / 1000) * 1000;
}

/**
 * The UTC instant of a local wall-clock edge (start or end) of the
 * calendar date (y, mo, d) in tz. Without a known timezone, falls back
 * to a mid-US offset so the edge still lands on the right local date
 * for every continental US zone.
 */
function localDayEdgeMs(y, mo, d, tz, endOfDay) {
  const base = Date.UTC(y, mo - 1, d);
  const target = endOfDay ? base + 86399999 : base;
  if (!tz) return target + 6 * 3600 * 1000;
  let u = target - tzOffsetMs(tz, target);
  u = target - tzOffsetMs(tz, u);
  return u;
}

/**
 * When the performance starts, for clocks that must not fire late
 * (the late-seating disclosure). A bare date resolves to local
 * midnight at the start of the stated date.
 */
function eventStartMs(listing) {
  const p = storedParts(listing && listing.event_date);
  if (!p) return NaN;
  if (p.kind === 'instant') return p.ms;
  return localDayEdgeMs(p.y, p.mo, p.d, STATE_TZ[stateOf(listing)], false);
}

/**
 * The anchor for clocks that must not fire early (sales close, payout
 * release, price-drop end, haggle window close). A bare date resolves
 * to the end of the stated date in the event's timezone, so the
 * caller's own hour margins run from there.
 */
function eventEndAnchorMs(listing) {
  const p = storedParts(listing && listing.event_date);
  if (!p) return NaN;
  if (p.kind === 'instant') return p.ms;
  return localDayEdgeMs(p.y, p.mo, p.d, STATE_TZ[stateOf(listing)], true);
}

/**
 * The event date and time as a person should read it (haggle emails):
 * a true instant in the event's own timezone; a bare date as its
 * calendar date with no invented time.
 */
function formatEventWhen(listing) {
  const p = storedParts(listing && listing.event_date);
  if (!p) return '';
  if (p.kind === 'date') {
    return new Date(Date.UTC(p.y, p.mo - 1, p.d)).toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }
  const tz = STATE_TZ[stateOf(listing)];
  try {
    return tz
      ? new Date(p.ms).toLocaleString('en-US', { timeZone: tz })
      : new Date(p.ms).toLocaleString('en-US');
  } catch (e) {
    return new Date(p.ms).toLocaleString('en-US');
  }
}

module.exports = { STATE_TZ, stateOf, storedParts, eventStartMs, eventEndAnchorMs, formatEventWhen };
