'use strict';
/**
 * pricing.js — the price-drop engine, ported from the concierge playbook
 * (hidden_files/price_engine.py + listings.yaml) into the working site's
 * data model.
 *
 * The playbook rules being ported:
 *  - Staged drops on a clock: 10% off the original ask at T-48h, 20% at
 *    T-24h, the floor at T-6h (the Scott-approved default ladder,
 *    2026-10-18). Percent steps are computed from initial_price_cents —
 *    the seller's ask when the listing activated — never compounded.
 *  - A price NEVER drops below the applicable floor, and never rises:
 *    the engine only lowers, and only for listings whose seller granted
 *    drop authority (price_drops_enabled) at intake.
 *
 * The floor is the THREE-NUMBER INTAKE (rewritten 2026-10-31 after the
 * Kat Vierzba SeatGeek lesson — a $300 listing-price floor was not a
 * pocket floor, and she netted ~$202.50/ticket elsewhere):
 *  1. pocket_floor_cents  — the least the seller must NET per ticket.
 *     Under the standard fee split Changed Plans pays sellers 100% of
 *     the listing price, so the price floor on this channel IS the
 *     pocket floor. Under a split where the seller carries part of the
 *     fee (2026-12-05), the seller nets price minus their share, so
 *     the engine binds on the price that NETS the floor (the gross-up
 *     in computeTargetPrice). This is the standard floor at all times.
 *  2. endgame_floor_cents — the game-morning floor. Inside the endgame
 *     window (default: opens 12 hours before the event and, since
 *     Scott's 2026-12-09 ruling, runs to performance end) it REPLACES
 *     the pocket floor — floors decay as unsold risk rises.
 *  3. endgame_authorized  — the seller's pre-authorization to use the
 *     endgame floor without a consult round-trip. Without it, the engine
 *     may NOT cross below the pocket floor even in the endgame window:
 *     the endgame number only takes effect with the pre-authorization.
 *     (In a self-serve system this pre-authorized drop IS the "accept at
 *     or above the endgame floor on the spot" rule from the intake.)
 *
 * Only ACTIVE listings are repriced (active implies transfer-verified —
 * Code #4), and a listing with no pocket floor on file is never touched:
 * no floor settled at intake, no automatic drops, ever.
 *
 * Every change writes an audit_log row (entity 'listing', note carries
 * the old/new price, the ladder step, and the floor that bounded it).
 *
 * Entry points: netlify/functions/admin-price-run.js (POST
 * /api/admin/run-pricing, admin-gated, manual/local) and
 * netlify/functions/scheduled-pricing.js (every 15 minutes in
 * production — the same cadence the concierge engine ran on).
 */
const db = require('./db');
const { formatCents, feeSplitForListing, minPriceForNetCents } = require('./money');
const { PERFORMANCE_END_HOURS_AFTER_EVENT_START, priceCeilingCents } = require('./state-rules');
const { eventEndAnchorMs } = require('./event-time');

/**
 * The moment this listing's performance is over, in epoch ms: the
 * event start plus the shared tail from state-rules.js. Drops run
 * until this moment, NOT until the start: Scott ruled on 2026-12-09
 * that the drops keep running into the show, matching the directed
 * share sales close, which ends at the same performance end. Only the
 * window's end moved; drop amounts, steps, and floors are unchanged,
 * and a drop still never crosses the applicable floor.
 */
function performanceEndMs(listing) {
  const eventMs = eventEndAnchorMs(listing);
  if (!Number.isFinite(eventMs)) return NaN;
  return eventMs + PERFORMANCE_END_HOURS_AFTER_EVENT_START * 3600 * 1000;
}

/** The default ladder: [hours before event, % off the initial ask].
 *  The final step (pctOff = null) means "go to the applicable floor". */
const LADDER = [
  { hoursBefore: 48, pctOff: 10 },
  { hoursBefore: 24, pctOff: 20 },
  { hoursBefore: 6, pctOff: null },
];

/** Is `now` inside this listing's endgame window? The window opens
 *  the configured hours before the start and, since Scott's
 *  2026-12-09 ruling, closes at performance end rather than at the
 *  start, so the endgame floor governs the into-the-show drops too. */
function inEndgameWindow(listing, nowMs) {
  const eventMs = eventEndAnchorMs(listing);
  if (!Number.isFinite(eventMs)) return false;
  const windowMs = (listing.endgame_window_hours || 12) * 3600 * 1000;
  return nowMs >= eventMs - windowMs && nowMs < performanceEndMs(listing);
}

/**
 * The floor the engine may not cross for this listing right now.
 * Endgame floor applies only inside the window AND with pre-authorization.
 */
function applicableFloor(listing, nowMs) {
  if (
    listing.endgame_authorized &&
    listing.endgame_floor_cents != null &&
    inEndgameWindow(listing, nowMs)
  ) {
    return { floorCents: listing.endgame_floor_cents, kind: 'endgame' };
  }
  return { floorCents: listing.pocket_floor_cents, kind: 'pocket' };
}

/**
 * Pure pricing decision for one listing at one moment.
 * Returns { targetCents, step, floorCents, floorKind } or null when the
 * engine has no business touching this listing (no authority, no floor,
 * performance already over, or no drop due yet). The performance runs
 * to performanceEndMs, not to the start (Scott's ruling, 2026-12-09:
 * drops keep running into the show); past the start every ladder step
 * is due, so the deepest step, the applicable floor, is the target.
 */
function computeTargetPrice(listing, nowMs = Date.now()) {
  if (!listing.price_drops_enabled) return null;
  if (listing.pocket_floor_cents == null) return null;
  const eventMs = eventEndAnchorMs(listing);
  if (!Number.isFinite(eventMs) || nowMs >= performanceEndMs(listing)) return null;

  const anchor = listing.initial_price_cents != null ? listing.initial_price_cents : listing.price_cents;
  const { floorCents, kind } = applicableFloor(listing, nowMs);
  const hoursLeft = (eventMs - nowMs) / 3600000;

  // Deepest due step wins (steps are evaluated from the event backwards).
  let step = null;
  for (const s of LADDER) {
    if (hoursLeft <= s.hoursBefore) step = s;
  }
  if (!step) return null;

  // The floor is a NET floor (what the seller must pocket), and under
  // a fee split where the seller carries a share of the fee, the
  // seller nets the price MINUS that share. The binding PRICE floor
  // is therefore the net floor grossed up by the share (money.js
  // minPriceForNetCents): dropping to the bare net floor would pay
  // the seller less than the floor they settled at intake. Under the
  // standard split the share is zero and the two floors are the same
  // number, exactly as before the split existed.
  const priceFloorCents = minPriceForNetCents(floorCents, feeSplitForListing(listing));

  const rawTarget = step.pctOff === null
    ? priceFloorCents
    : Math.round(anchor * (100 - step.pctOff) / 100);
  // The floor binds from below; the face-value cap can never be crossed
  // by a drop, but clamp defensively anyway (Code #1 is absolute).
  let target = Math.min(Math.max(rawTarget, priceFloorCents), listing.face_price_cents);
  // State price ceiling (Illinois, Route C; _lib/state-rules.js): an
  // Illinois listing's price may never sit above its mode's ceiling
  // (face / 1.14 in buyer-fee mode, face itself in seller-fee mode),
  // so the target clamps to the ceiling as well. Intake already refuses a
  // listing above the ceiling, so in the ordinary run this clamp
  // changes nothing; it exists so no drift (a floor settled above
  // the ceiling, a face value corrected after intake) can leave the
  // engine holding or setting a non-compliant Illinois price. Where
  // the seller's floor sits above the ceiling the clamp binds at
  // the ceiling, and runPriceEngine's drops-only rule then leaves
  // the listing where it is: its price is already at or under the
  // ceiling, so no drop is due and no non-compliant total can be
  // produced.
  const ceilingCents = priceCeilingCents(listing);
  if (ceilingCents !== null && target > ceilingCents) target = ceilingCents;
  return { targetCents: target, step, floorCents, priceFloorCents, floorKind: kind, ceilingCents };
}

/**
 * Apply due drops to every eligible active listing.
 * Returns { checked, changed: [{ listing_id, from_cents, to_cents, ... }] }.
 */
async function runPriceEngine(actor = 'price-engine') {
  const nowMs = Date.now();
  const rows = await db.all(
    "SELECT * FROM listings WHERE status = 'active' AND transfer_status = 'verified' AND price_drops_enabled = 1"
  );
  const changed = [];
  for (const listing of rows) {
    const decision = computeTargetPrice(listing, nowMs);
    if (!decision) continue;
    if (decision.targetCents >= listing.price_cents) continue; // drops only, never a raise
    await db.run('UPDATE listings SET price_cents = ?, updated_at = ? WHERE id = ?',
      decision.targetCents, db.now(), listing.id);
    const stepLabel = decision.step.pctOff === null ? 'floor step (T-6h)' : `${decision.step.pctOff}% step (T-${decision.step.hoursBefore}h)`;
    await db.audit('listing', listing.id, listing.status, listing.status, actor,
      `Price drop ${formatCents(listing.price_cents)} -> ${formatCents(decision.targetCents)} ` +
      `(${stepLabel}; ${decision.floorKind} floor ${formatCents(decision.floorCents)} binds)`);
    changed.push({
      listing_id: listing.id,
      from_cents: listing.price_cents,
      to_cents: decision.targetCents,
      floor_kind: decision.floorKind,
    });
  }
  return { checked: rows.length, changed };
}

module.exports = { LADDER, performanceEndMs, inEndgameWindow, applicableFloor, computeTargetPrice, runPriceEngine };
