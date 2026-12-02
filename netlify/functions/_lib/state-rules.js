'use strict';
/**
 * state-rules.js — per-state legal rules for the exchange, keyed by the
 * US state the EVENT is in (listings.event_state, parsed from the
 * listing's "City, ST" location when not stored explicitly).
 *
 * This is the one place state law turns into code. A state with no entry
 * here trades under the general Code rules only. New state rules (for
 * example a fee cap tier) slot in as new entries in STATE_RULES; the
 * consumers are money/checkout/listings/refunds, which ask this module
 * what applies instead of hardcoding state law in the order flow.
 *
 * COLORADO (added 2026-12-01, Scott's build order; gate memo
 * hidden_files/gate-colorado-2026-11-30.md): C.R.S. section 6-1-718(2)
 * makes the reseller of record responsible for a FULL refund on four
 * triggers, and HB24-1378 makes all-in pricing at first display, with no
 * upward repricing after first display, a deceptive-trade-practice rule.
 * The refund amount here is the FULL amount the buyer paid, buyer fee
 * included: the Code commitment (Code #6/#7, "made whole means whole")
 * is broader than the statute's "ticket price" wording, and Scott ruled
 * we proceed on the broader reading (counsel question deferred).
 */
const { quoteOrder } = require('./money');

const US_STATES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI',
  'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN',
  'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH',
  'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA',
  'WV', 'WI', 'WY',
];

/** "Boulder, CO" -> "CO". Returns null when no state can be read. */
function parseStateFromLocation(location) {
  if (!location) return null;
  const s = String(location).trim();
  const m = s.match(/,\s*([A-Za-z]{2})\s*$/) || s.match(/^([A-Za-z]{2})$/);
  if (!m) return null;
  const st = m[1].toUpperCase();
  return US_STATES.includes(st) ? st : null;
}

/** Prefer an explicit state value; fall back to parsing the location. */
function normalizeState(input, location) {
  if (input) {
    const st = String(input).trim().toUpperCase();
    if (US_STATES.includes(st)) return st;
  }
  return parseStateFromLocation(location);
}

/**
 * The four refund triggers of C.R.S. section 6-1-718(2), verbatim in
 * substance. `label` is what lands on the order (refund_reason) and in
 * the audit log. Trigger (b) carries the statute's own exception: no
 * refund duty when non-admission is due to the purchaser's own act or
 * omission (the admin refund action takes that assertion explicitly).
 */
const REFUND_TRIGGERS = {
  event_cancelled: {
    clause: '(a)',
    label: 'Event canceled (C.R.S. 6-1-718(2)(a))',
    buyerText: 'the event is canceled',
  },
  no_admission: {
    clause: '(b)',
    label: 'Ticket did not grant admission (C.R.S. 6-1-718(2)(b))',
    buyerText: 'your ticket does not get you into the event',
    purchaserFaultException: true,
  },
  counterfeit: {
    clause: '(c)',
    label: 'Counterfeit ticket (C.R.S. 6-1-718(2)(c))',
    buyerText: 'the ticket turns out to be counterfeit or invalid',
  },
  description_mismatch: {
    clause: '(d)',
    label: 'Ticket did not match its description (C.R.S. 6-1-718(2)(d))',
    buyerText: 'the ticket is not what its listing described',
  },
};

/**
 * The posted Colorado commitment. Buyer-facing, stated before purchase.
 * Plain words only: the statute's word for this duty is its own, and our
 * copy never uses it; no em dashes. The refund is of EVERYTHING the
 * buyer paid (ticket price and buyer fee alike) per the Code promise.
 */
const CO_REFUND_COMMITMENT =
  'For this Colorado event, our refund commitment is set by Colorado law ' +
  '(C.R.S. section 6-1-718(2)), and we state it here, before you pay: if the ' +
  'event is canceled, if your ticket does not get you into the event, if the ' +
  'ticket turns out to be counterfeit or invalid, or if the ticket is not ' +
  'what its listing described, you receive a full refund of everything you ' +
  'paid, the ticket price and the buyer fee alike. The one exception the law ' +
  'itself writes: if you are turned away because of your own act or ' +
  'omission, the admission refund does not apply.';

const STATE_RULES = {
  CO: {
    state: 'CO',
    // HB24-1378: the total cost, buyer fee included, is the price shown
    // at first display, at least as prominent as any component.
    allInFirstDisplay: true,
    // HB24-1378: the total may not increase after first display (the
    // statute's tax and disclosed-delivery exceptions aside; we charge
    // neither, so the lock here is absolute).
    totalLock: true,
    statutoryRefund: {
      statute: 'C.R.S. section 6-1-718(2)',
      triggers: REFUND_TRIGGERS,
      commitment: CO_REFUND_COMMITMENT,
    },
  },
  // Future state rules slot in here (a fee-cap tier, a licensing duty)
  // without touching the order flow.
};

function rulesForState(state) {
  return state ? STATE_RULES[state] || null : null;
}

function stateOfListing(listing) {
  if (!listing) return null;
  return normalizeState(listing.event_state, listing.location);
}

function rulesForListing(listing) {
  return rulesForState(stateOfListing(listing));
}

/**
 * The most any buyer can be charged for this listing right now: the full
 * total at the standard, unwaived buyer fee. This is the first-display
 * figure the buy flow shows ("you pay at most"), and for total-lock
 * states it is recorded on the order as first_display_total_cents: the
 * charged total may never exceed it. By construction the actual quote
 * can only be lower (a first-transaction waiver, or a price drop, which
 * the engine may only ever move downward).
 */
function displayCeilingCents(listing) {
  return quoteOrder({
    priceCentsPerTicket: listing.price_cents,
    qty: listing.qty,
    firstTransaction: false,
  }).totalCents;
}

/** All-in per-ticket and whole-order figures at the standard fee, for
 *  first-display rendering in states with the all-in rule. */
function allInFigures(listing) {
  const perTicket = quoteOrder({
    priceCentsPerTicket: listing.price_cents,
    qty: 1,
    firstTransaction: false,
  });
  const whole = quoteOrder({
    priceCentsPerTicket: listing.price_cents,
    qty: listing.qty,
    firstTransaction: false,
  });
  return {
    perTicketTotalCents: perTicket.totalCents,
    orderTotalCents: whole.totalCents,
  };
}

module.exports = {
  US_STATES,
  REFUND_TRIGGERS,
  CO_REFUND_COMMITMENT,
  STATE_RULES,
  parseStateFromLocation,
  normalizeState,
  rulesForState,
  stateOfListing,
  rulesForListing,
  displayCeilingCents,
  allInFigures,
};
