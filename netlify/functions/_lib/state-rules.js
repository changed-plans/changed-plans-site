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
 *
 * CALIFORNIA (added 2026-12-03, Scott's build order; gate memo
 * hidden_files/gate-california-2026-12-01.md, verdict WATCH proceed;
 * scope memo hidden_files/consumer-test-sf-oakland-scope-2026-12-02.md):
 * California has no resale price cap and no percentage cap on a resale
 * buyer fee, so the standard 14% buyer fee applies in full. What
 * California adds is conduct duties on a regulated ticket seller
 * (Bus. & Prof. Code sections 22500 to 22511) and clock discipline in
 * escrow: section 22507 requires a FULL refund within 30 days for a
 * cancelled event, and a full refund ON THE PURCHASER'S REQUEST for a
 * postponed event, which means a seller payout on a postponed event
 * cannot be treated as final until the request window resolves. Civil
 * Code section 1770(a)(29) (SB 478) requires the all-in total at first
 * display, the same display discipline the Colorado build satisfies, so
 * the all-in display and the total lock carry over unchanged.
 *
 * MASSACHUSETTS (added 2026-12-13, Scott's build order; gate memo
 * hidden_files/gate-massachusetts-2026-11-24.md, launch conditions 3
 * to 5): M.G.L. c. 140, section 185D(b) makes the licensee responsible
 * for a FULL refund of the amount paid, ALL service charges included,
 * on four triggers, and section 185D(c) requires the total price, fees
 * included, at the initial presentation of the price, with the fee
 * portion stated in dollars and nothing shown more prominently than
 * the total. The refund amount here is the FULL amount the buyer paid,
 * ticket price and every fee alike, which is exactly what section
 * 185D(b) writes ("including all service charges"), so statute and
 * Code promise coincide. Section 185E records are addressed in the MA
 * entry below, including the one gap found (seller postal addresses).
 *
 * NEW YORK (added 2026-12-14, Scott's build order; gate memo
 * hidden_files/gate-new-york-2026-12-14.md, launch conditions 2, 3,
 * and 4): Arts and Cultural Affairs Law section 25.07(2) binds any
 * person who resells tickets or facilitates a resale, licensed or
 * not, to a FULL refund of the amount paid, all fees included
 * regardless of how characterized, on three triggers (the event is
 * canceled; the ticket does not grant admission, counterfeit and
 * issuer-canceled tickets included; the ticket does not conform to
 * its description), with section 25.07(3)'s good faith dispute step
 * before a refund is paid, and section 25.10(2) adds a refund of all
 * monies within 10 business days of the purchaser's request when a
 * contracted ticket cannot be supplied at the contracted price.
 * Section 25.07(4) requires the all-in total and the dollar fee
 * portion in the listing before the ticket is selected for
 * purchase, nothing shown more prominently than the total, and no
 * price increase during the purchase process. Section 25.13
 * licensing versus the platform exemption is a counsel question
 * and is NOT resolved by this build.
 *
 * NEW YORK LISTING-LEVEL RULES (added 2026-12-15, Scott's build
 * order; gate memo launch condition 5, findings 10 and 11):
 * section 25.06 makes it unlawful to resell a ticket initially
 * offered to the public at no charge, so intake refuses a New
 * York listing whose ticket was free or complimentary; and
 * sections 25.13(3) and 25.30(4) require an obstructed view the
 * operator disclosed to be disclosed again on the resale, so
 * intake records the seller's answer on the listing and a
 * flagged New York listing carries the disclosure to its card
 * and checkout. Both live in the NY entry's listingRules below.
 *
 * ILLINOIS (added 2026-12-15, Scott's build order; gate memo
 * hidden_files/gate-illinois-2026-12-14.md, findings 1, 5, 7, and
 * 8): section 1.5(a) of the Ticket Sale and Resale Act (815 ILCS
 * 414) caps the resale PRICE at the price printed on the face of
 * the ticket, and the gate reads a marketplace buyer fee as inside
 * that price, so face plus 14% is an above-face sale outside a
 * statutory route. Route C, the under-face route Scott adopted on
 * 2026-12-15, is the route this build implements: an Illinois
 * listing is permitted only where the buyer's all-in total stays
 * at or under the printed face value, which caps the listing price
 * at face / 1.14 (see the IL entry's priceCeiling below).
 * Subsection (f-5) adds the pre-payment IMPORTANT NOTICE and the
 * refund duty, built here on any Illinois route per the gate
 * posture, and PA 104-0472 brings all-in price display for
 * Illinois on January 1, 2027, switched on in this build ahead of
 * its effective date. Route C carries a second mode from the same
 * day (Scott's extension, 2026-12-15): a seller priced at or under
 * face but not far enough under for the buyer-fee ceiling may
 * instead take the 14% as a SELLER fee (the fee split's seller
 * covers choice, recorded on the listing as fee_bearer), in which
 * case the buyer pays the price alone and the ceiling is face
 * value itself. Both modes live in the IL entry below.
 *
 * FLORIDA (added 2026-12-20, Scott's ruling of the same day; gate
 * memo hidden_files/gate-florida-2026-12-20.md, findings 5, 6, and
 * 7, and hidden_files/gate-florida-addendum-2026-12-20.md): Fla.
 * Stat. section 817.36(1)(d) lifts the section's $1 resale price
 * cap for tickets resold through an Internet website whose
 * operator posts two things, on web pages (or links from pages) a
 * prospective purchaser is directed to before completing the
 * transaction: (1) a guarantee of a full refund of the amount paid
 * for the ticket including any servicing, handling, or processing
 * fees, on three triggers (the event is canceled; the purchaser is
 * denied admission, unless the denial is due to the purchaser's
 * own action or omission; the ticket is not delivered in the
 * manner requested and pursuant to any delivery guarantees made,
 * and the failure results in the purchaser's inability to attend),
 * and (2) the disclosure that the operator is not the issuer,
 * original seller, or reseller of the ticket or items and does not
 * control the pricing of the ticket or items, which may be resold
 * for more than their original value (section 817.36(1)(d)2). The
 * statute's refund sentence ties the fee-inclusive figure to fees
 * "if such fees are not disclosed"; the safe build Scott adopted
 * honors the full refund, ticket price and every fee alike, on all
 * three triggers regardless of disclosure, and discloses the fee
 * in dollars inside the all-in total anyway. Florida therefore
 * takes the all-in first display and the total lock on the same
 * rails as the other all-in states. Scott's ruling excludes
 * section 817.36(1)(a), (b), and (c) inventory from Florida
 * entirely (common carrier passage; multiday or multievent park
 * and entertainment complex tickets; small charitable event
 * tickets bearing the statutory notice); the FL entry records the
 * exclusion, and intake enforcement of it is a separate build.
 * The section 212.04 dealer registration and buyer fee tax
 * treatment item was ruled on by Scott later on December 20, 2026
 * (hold lifted on three conditions; settlement gated on the DR-1
 * dealer registration being recorded as on file); see the FL
 * entry's taxItem below.
 */
const { quoteOrder, feeSplitForListing, TOTAL_FEE_BPS } = require('./money');
const { eventStartMs, eventEndAnchorMs } = require('./event-time');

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

/**
 * The refund triggers of Cal. Bus. & Prof. Code section 22507, verbatim
 * in substance. The section writes two duties, and they are CLOCKS, not
 * just triggers: a cancelled event's full refund is due within 30 days,
 * and a postponed event's full refund is due on the purchaser's request.
 * The postponed trigger therefore also carries the escrow rule the scope
 * memo (section 3) draws from it: seller payout on a postponed event is
 * not final until the refund-request window resolves, so the money to
 * pay the refund is still there when a buyer asks.
 */
const CA_REFUND_TRIGGERS = {
  event_cancelled: {
    statute: 'section 22507',
    label: 'Event canceled (Cal. Bus. & Prof. Code section 22507)',
    buyerText: 'the event is canceled',
    refundClockDays: 30,
  },
  event_postponed: {
    statute: 'section 22507',
    label: 'Event postponed, refund on purchaser request (Cal. Bus. & Prof. Code section 22507)',
    buyerText: 'the event is postponed and you ask for a refund',
    onPurchaserRequest: true,
    payoutNotFinalUntilRequestWindowResolves: true,
  },
};

/**
 * The posted California commitment. Buyer-facing, stated before
 * purchase, in the same plain-words discipline as the Colorado one. The
 * refund is of EVERYTHING the buyer paid, ticket price and buyer fee
 * alike, per the Code promise (Code #6/#7).
 */
const CA_REFUND_COMMITMENT =
  'For this California event, our refund commitment is set by California law ' +
  '(Business and Professions Code section 22507), and we state it here, before ' +
  'you pay: if the event is canceled, you receive a full refund of everything ' +
  'you paid, the ticket price and the buyer fee alike, within 30 days. If the ' +
  'event is postponed, you receive the same full refund on request. On a ' +
  'postponed event the seller is not paid finally until the time to request ' +
  'a refund has passed, so the money to refund you is there when you ask.';

/**
 * The four refund triggers of M.G.L. c. 140, section 185D(b), verbatim
 * in substance, in the order the gate memo enumerates them. `label` is
 * what lands on the order (refund_reason) and in the audit log. Note
 * where the purchaser-fault exception sits: Massachusetts writes it
 * into the NON-DELIVERY trigger (iii), not the admission trigger as
 * Colorado does, so the flag rides on not_delivered here. The admin
 * refund action takes that assertion explicitly, as in Colorado.
 */
const MA_REFUND_TRIGGERS = {
  event_cancelled: {
    clause: '(i)',
    label: 'Event canceled (M.G.L. c. 140, section 185D(b))',
    buyerText: 'the event is canceled',
  },
  no_admission: {
    clause: '(ii)',
    label: 'Ticket did not grant admission (M.G.L. c. 140, section 185D(b))',
    buyerText: 'your ticket does not get you into the event described',
  },
  not_delivered: {
    clause: '(iii)',
    label: 'Ticket not delivered before the event (M.G.L. c. 140, section 185D(b))',
    buyerText: 'your ticket is not delivered to you before the event',
    purchaserFaultException: true,
  },
  description_mismatch: {
    clause: '(iv)',
    label: 'Ticket did not conform to its description (M.G.L. c. 140, section 185D(b))',
    buyerText: 'the ticket is not what its listing described',
  },
};

/**
 * The posted Massachusetts commitment. Buyer-facing, stated before
 * purchase. Plain words only, no em dashes, and never the word the
 * copy rule bars. The refund is of EVERYTHING the buyer paid, the
 * ticket price and every fee alike: section 185D(b) writes the duty
 * as the amount paid including all service charges, so the statute
 * and the Code promise (Code #6/#7) are the same figure here. Section
 * 185D(b) also counts a comparable-location replacement ticket at no
 * extra cost as a full refund; the commitment states that too.
 */
const MA_REFUND_COMMITMENT =
  'For this Massachusetts event, our refund commitment is set by Massachusetts law ' +
  '(M.G.L. c. 140, section 185D), and we state it here, before you pay: if the ' +
  'event is canceled, if your ticket does not get you into the event described, ' +
  'if your ticket is not delivered to you before the event, or if the ticket ' +
  'is not what its listing described, you receive a full refund of everything ' +
  'you paid, the ticket price and every fee alike. A replacement ticket in a ' +
  'comparable location, at no extra cost to you, also meets this commitment. ' +
  'The one exception the law itself writes: if the ticket was not delivered ' +
  'because of your own act or omission, the delivery refund does not apply.';

/**
 * The refund triggers of Arts and Cultural Affairs Law section
 * 25.07(2), verbatim in substance, in the order the gate memo
 * enumerates them, plus the section 25.10(2) duty as a fourth
 * trigger so the desk's one refund action carries it. `label` is
 * what lands on the order (refund_reason) and in the audit log. Two
 * deliberate differences from the Colorado set, both from the
 * statute as the memo reads it: there is no separate counterfeit
 * trigger (section 25.07(2) folds a counterfeit ticket, and one
 * canceled by the issuer, into the admission trigger), and the
 * description trigger carries its own exception, a substitution
 * the purchaser approved in advance, which the admin refund action
 * takes explicitly (the purchaser-fault exception rides on the
 * admission trigger, as in Colorado: a ticket canceled due to the
 * purchaser's own act or omission sits outside the duty). The
 * section 25.10(2) trigger is a clock, not just a trigger: all
 * monies are refunded within 10 business days of the purchaser's
 * request, and refundDueBy below counts it.
 */
const NY_REFUND_TRIGGERS = {
  event_cancelled: {
    clause: '(a)',
    label: 'Event canceled (N.Y. Arts & Cult. Aff. Law section 25.07(2))',
    buyerText: 'the event is canceled',
  },
  no_admission: {
    clause: '(b)',
    label: 'Ticket did not grant admission (N.Y. Arts & Cult. Aff. Law section 25.07(2))',
    buyerText: 'your ticket does not get you into the event, including because it is counterfeit or was canceled by the issuer',
    purchaserFaultException: true,
  },
  description_mismatch: {
    clause: '(c)',
    label: 'Ticket did not conform to its description (N.Y. Arts & Cult. Aff. Law section 25.07(2))',
    buyerText: 'the ticket is not what its listing described',
    buyerApprovedSubstitutionException: true,
  },
  not_supplied_at_price: {
    statute: 'section 25.10(2)',
    label: 'Ticket could not be supplied at the contracted price (N.Y. Arts & Cult. Aff. Law section 25.10(2))',
    buyerText: 'we cannot supply the ticket at the price you agreed',
    onPurchaserRequest: true,
    refundClockBusinessDays: 10,
  },
};

/**
 * The posted New York commitment. Buyer-facing, stated before
 * purchase. Plain words only, no em dashes, and never the word the
 * copy rule bars; the section 25.07(2) duty is implemented in the
 * terms and the order flow, as the gate memo directs. The refund is
 * of EVERYTHING the buyer paid, the ticket price and every fee
 * alike, regardless of how the fee is characterized: section
 * 25.07(2) writes that figure expressly, so statute and Code
 * promise (Code #6/#7) coincide. The commitment also states the
 * section 25.07(3) good faith dispute step and the section
 * 25.10(2) clock, both of which the memo counts among what a New
 * York listing triggers.
 */
const NY_REFUND_COMMITMENT =
  'For this New York event, our refund commitment is set by New York law ' +
  '(Arts and Cultural Affairs Law section 25.07), and we state it here, ' +
  'before you pay: if the event is canceled, if your ticket does not get ' +
  'you into the event (including because it is counterfeit or was canceled ' +
  'by the issuer), or if the ticket is not what its listing described, you ' +
  'receive a full refund of everything you paid, the ticket price and every ' +
  'fee alike. Two exceptions the law itself writes: if a ticket was canceled ' +
  'because of your own act or omission, the admission refund does not apply, ' +
  'and if you approved a substitute ticket in advance, the description ' +
  'refund does not apply. If something goes wrong, the first step is the ' +
  'dispute process in our terms, where seller and buyer work in good faith ' +
  'to put it right; the refund above is yours when that step does not ' +
  'resolve it. And if we cannot supply the ticket at the price you agreed, ' +
  'all of your money is refunded within 10 business days of your asking ' +
  '(section 25.10).';

/**
 * The obstructed view disclosure a flagged New York listing
 * carries, in plain words (sections 25.13(3) and 25.30(4): where
 * the operator or promoter disclosed an obstructed view, the
 * resale must disclose it). One sentence, no em dashes, stated the
 * same way on the listing card and at checkout; the feed carries
 * it from here so the wording cannot drift between pages.
 */
const NY_OBSTRUCTED_VIEW_DISCLOSURE =
  'Obstructed view: the venue sold these seats as obstructed view.';

/**
 * The refund triggers of the Ticket Sale and Resale Act, section
 * 1.5(f-5) (815 ILCS 414), verbatim in substance, in the order the
 * subsection enumerates them. `label` is what lands on the order
 * (refund_reason) and in the audit log. The duty is a full refund
 * of the amount paid by the purchaser, including handling and
 * delivery fees (we charge neither, so the figure is the whole
 * amount paid, ticket price and buyer fee alike, which is also the
 * Code promise). The purchaser-fault exception rides on the
 * admission trigger, where the subsection writes it. No trigger
 * here carries a clock.
 */
const IL_REFUND_TRIGGERS = {
  no_admission: {
    clause: '(f-5)(1)',
    label: 'Ticket did not grant admission (815 ILCS 414/1.5(f-5))',
    buyerText: 'your ticket does not get you into the event described',
    purchaserFaultException: true,
  },
  description_mismatch: {
    clause: '(f-5)(2)',
    label: 'Ticket did not conform substantially to its description (815 ILCS 414/1.5(f-5))',
    buyerText: 'the ticket is not what its listing described',
  },
  event_cancelled: {
    clause: '(f-5)(3)',
    label: 'Event canceled and not rescheduled (815 ILCS 414/1.5(f-5))',
    buyerText: 'the event is canceled and not rescheduled',
  },
};

/**
 * The posted Illinois commitment. Buyer-facing, stated before
 * purchase. Plain words only, no em dashes, and never the word the
 * copy rule bars; the section 1.5(f-5) duty is implemented in the
 * terms and the order flow, as with the other states. The refund
 * is of EVERYTHING the buyer paid, handling and delivery fees
 * included in the figure as the subsection writes it.
 */
const IL_REFUND_COMMITMENT =
  'For this Illinois event, our refund commitment is set by Illinois law ' +
  '(the Ticket Sale and Resale Act, section 1.5), and we state it here, ' +
  'before you pay: if your ticket does not get you into the event ' +
  'described, if the ticket is not what its listing described, or if ' +
  'the event is canceled and not rescheduled, you receive a full refund ' +
  'of everything you paid, the ticket price and every fee alike, ' +
  'including any handling or delivery fees. The one exception the law ' +
  'itself writes: if you are turned away because of your own act or ' +
  'omission, the admission refund does not apply.';

/**
 * The section 1.5(f-5) IMPORTANT NOTICE statements, elements (2)
 * and (3) of the subsection's four disclosures. Element (2): the
 * reseller is not the venue box office or its licensed ticket
 * agent, and lost or stolen tickets may be reissued only by ticket
 * brokers or resellers. The exchange is a ticket resale
 * marketplace (the Act's own term, section 0.5), so the statement
 * names it that. Element (3): whether the reseller is registered
 * under the Act, stated truthfully: the exchange is not registered
 * under section 1.5(b) or (e), and a Route C listing is offered at
 * a total price at or under the ticket's printed face value, which
 * is what section 1.5(a) allows. Elements (1) and (4) are per
 * listing (the venue's name and city) and per state (the refund
 * commitment above, with the operator's name and contact), and are
 * composed by ilImportantNotice below.
 */
const IL_NOTICE_MARKETPLACE_STATEMENT =
  'MyPlansChanged.com is not the event venue box office or its licensed ' +
  'ticket agent. It is a ticket resale marketplace, where fans resell ' +
  'tickets to other fans. Lost or stolen tickets may be reissued only ' +
  'by ticket brokers or resellers.';

const IL_NOTICE_REGISTRATION_STATEMENT =
  'Registration under the Act: MyPlansChanged.com is not registered ' +
  'under section 1.5(b) or section 1.5(e) of the Ticket Sale and ' +
  'Resale Act. This listing is offered at a total price at or under ' +
  'the price printed on the ticket, our fee included.';

const IL_NOTICE_OPERATOR =
  'MyPlansChanged.com is operated by Changed Plans LLC, 82 Wendell Ave, ' +
  'Ste 100, Pittsfield, MA 01201.';

const IL_NOTICE_CONTACT =
  'Questions about an order: email scott@myplanschanged.com.';

/**
 * The refund triggers of Fla. Stat. section 817.36(1)(d)1, verbatim
 * in substance, in the order the paragraph enumerates them. `label`
 * is what lands on the order (refund_reason) and in the audit log.
 * The purchaser's-own-action-or-omission exception rides on the
 * DENIAL trigger only, where the paragraph writes it; the delivery
 * trigger is its own key (delivery_failure), distinct from the
 * Massachusetts non-delivery trigger, because Florida's duty turns
 * on delivery in the manner requested and under the delivery
 * commitments made, with the failure resulting in the purchaser's
 * inability to attend. No trigger here carries a clock: the
 * paragraph writes none.
 */
const FL_REFUND_TRIGGERS = {
  event_cancelled: {
    clause: '(d)1.a',
    label: 'Event canceled (Fla. Stat. section 817.36(1)(d)1)',
    buyerText: 'the event is canceled',
  },
  no_admission: {
    clause: '(d)1.b',
    label: 'Purchaser denied admission (Fla. Stat. section 817.36(1)(d)1)',
    buyerText: 'you are denied admission to the event',
    purchaserFaultException: true,
  },
  delivery_failure: {
    clause: '(d)1.c',
    label: 'Ticket not delivered as requested, purchaser unable to attend (Fla. Stat. section 817.36(1)(d)1)',
    buyerText: 'the ticket is not delivered in the manner you requested and under the delivery commitments made, and the failure keeps you from attending the event',
  },
};

/**
 * The section 817.36(1)(d)2 disclosure, verbatim in substance, as
 * the paragraph writes it. It is a statutory condition of the
 * website path and is posted as written, in the pre-purchase path
 * for a Florida listing (the listing's checkout page carries it
 * from the feed, and the Refund policy's Florida section states
 * it), even though this exchange's own listings never exceed
 * original value: the sentence describes the general website
 * market the paragraph addresses, and nothing in the statute
 * excuses a website from the disclosure because its own prices
 * are lower (gate memo finding 6).
 */
const FL_DISCLOSURE =
  'MyPlansChanged.com is not the issuer, original seller, or reseller ' +
  'of the ticket or items and does not control the pricing of the ' +
  'ticket or items, which may be resold for more than their original value.';

/**
 * The posted Florida guarantee. Buyer-facing, stated before
 * purchase. Unlike the other states' commitments, this one uses
 * the word "guarantee" on purpose: the section 817.36(1)(d)
 * mechanism IS a posted guarantee, the statute puts it on the
 * website, and the gate addendum requires it posted in statutory
 * substance. The word stays out of outreach and letter copy, as
 * the standing copy rule directs; it lives here and on the Refund
 * policy page, where the statute puts it. The refund is of
 * EVERYTHING the buyer paid, the ticket price and every servicing,
 * handling, or processing fee alike, on all three triggers,
 * regardless of whether the fees were disclosed: the memo's safe
 * build, since the paragraph's "if such fees are not disclosed"
 * clause does not make grammatically clear whether the guarantee
 * applies in all three events or only where fees were
 * undisclosed. The fee is disclosed anyway, in dollars, inside
 * the all-in total, on the Florida rails above. No em dashes.
 */
const FL_REFUND_COMMITMENT =
  'For this Florida event, Florida law (Fla. Stat. section 817.36(1)(d)) ' +
  'requires the operator of this website to post a guarantee, and we state ' +
  'it here, before you pay: we guarantee a full refund of everything you ' +
  'paid for the ticket, the ticket price and every servicing, handling, or ' +
  'processing fee alike, if the event is canceled, if you are denied ' +
  'admission to the event, or if the ticket is not delivered in the manner ' +
  'you requested and under the delivery commitments made and that failure ' +
  'keeps you from attending the event. The one exception the law itself ' +
  'writes: if you are denied admission because of your own action or ' +
  'omission, the admission refund does not apply.';


/**
 * Hours after a performance's start time at which the performance is
 * treated as over. Listings carry only a start time (no running time),
 * and every title in the current tests runs under 3 hours. This is the
 * single source for the performance end: the directed share sales
 * close below uses it, and the price engine (_lib/pricing.js) runs its
 * drops to the same moment, per Scott's ruling of 2026-12-09 that
 * drops keep running into the show.
 */
const PERFORMANCE_END_HOURS_AFTER_EVENT_START = 3;

/**
 * The refund triggers of D.C. Code section 28-5502(c), verbatim in
 * substance: a full refund of everything the purchaser paid, fees
 * included, when the ticket is counterfeit, when the event is
 * cancelled, or when the ticket does not conform to its
 * description. The gate brief (hidden_files/sunday-gate-brief-
 * 2026-11-15.md) records no purchaser-fault exception in the
 * section, so none is written here.
 */
const DC_REFUND_TRIGGERS = {
  event_cancelled: {
    clause: '(c)',
    label: 'Event cancelled (D.C. Code section 28-5502(c))',
    buyerText: 'the event is canceled',
  },
  counterfeit: {
    clause: '(c)',
    label: 'Counterfeit ticket (D.C. Code section 28-5502(c))',
    buyerText: 'the ticket turns out to be counterfeit',
  },
  description_mismatch: {
    clause: '(c)',
    label: 'Ticket did not conform to its description (D.C. Code section 28-5502(c))',
    buyerText: 'the ticket is not what its listing described',
  },
};

/**
 * The posted District of Columbia commitment. Buyer-facing, stated
 * before purchase, in the same plain-words discipline as the other
 * states' commitments. The refund is of EVERYTHING the buyer paid,
 * the ticket price and the buyer fee alike (section 28-5502(c)
 * writes the refund as including fees).
 */
const DC_REFUND_COMMITMENT =
  'For this District of Columbia event, our refund commitment is set by ' +
  'District law (D.C. Code section 28-5502), and we state it here, before ' +
  'you pay: if the event is canceled, if the ticket turns out to be ' +
  'counterfeit, or if the ticket is not what its listing described, you ' +
  'receive a full refund of everything you paid, the ticket price and ' +
  'the buyer fee alike.';

const STATE_RULES = {
  DC: {
    state: 'DC',
    // Section 28-5502: the all-in total at every step of the
    // transaction. DC runs on the same all-in rails as the other
    // all-in states: the feed carries the all-in figures with the
    // fee stated in dollars, and the total lock rides with it.
    allInFirstDisplay: true,
    totalLock: true,
    statutoryRefund: {
      statute: 'D.C. Code section 28-5502(c)',
      triggers: DC_REFUND_TRIGGERS,
      commitment: DC_REFUND_COMMITMENT,
    },
    // Section 28-5506(c) (the RESALE Act fee cap; Scott's ruling
    // of 2026-12-20, confirmed 2027-01-01): a secondary ticket
    // exchange's marketplace fee for a District event may not
    // exceed 10% of the initial ticket's total price, all initial
    // fees and taxes included. Per ticket, the fee is the lesser
    // of the standard 14% of the listing price and 10% of that
    // initial all-in total. feeCapPerTicketCents below computes
    // the cap off the listing; quoteOrder in _lib/money.js clamps
    // to it. Applied to every District listing, sports and movie
    // listings included, although the Act's definition of a
    // ticket excludes them: the cap can only lower a fee, and
    // the listing category is not reliable enough to gate a
    // statutory cap on. No fan to fan exception exists in the
    // text and none is taken.
    feeCap: {
      statute: 'D.C. Code section 28-5506(c)',
      capBpsOfOriginalAllIn: 1000,
      baseField: 'original_allin_cents',
      ruling: 'per ticket, the lesser of 14% of the listing price and 10% of the initial all-in total (Scott, 2026-12-20; confirmed 2027-01-01)',
    },
    // Section 28-5506(a): before any resale, disclose the original
    // purchase price including all fees and taxes. The figure is
    // captured at intake on the listing (listings-create.js
    // requires it for a District listing) and the feed surfaces it
    // so the listing and checkout state it before purchase.
    originalPriceDisclosure: {
      statute: 'D.C. Code section 28-5506(a)',
      sourceField: 'original_allin_cents',
    },
    // Section 47-2890.04: three years of records. The listing,
    // order, payout, transfer, and audit records the system
    // already keeps ARE those records, and nothing in the system
    // deletes them; retention is indefinite, which covers the
    // three years. A configuration fact and a desk note, as with
    // California: no new record system is built for the District.
    records: {
      statute: 'D.C. Code section 47-2890.04',
      retentionYears: 3,
      pricesKept: 'the listing, order, and payout records the system already keeps',
      source: 'the order, payout, transfer, and audit records the system already keeps; no deletion path exists for transaction records',
    },
  },
  CA: {
    state: 'CA',
    // Civ. Code section 1770(a)(29) (SB 478): the total price, fees
    // included, at first display; the fee may be itemized inside the
    // total but not dripped in later.
    allInFirstDisplay: true,
    // The built total lock carries over unchanged (scope memo section
    // 3): the total first shown for a California listing cannot go up.
    totalLock: true,
    statutoryRefund: {
      statute: 'Cal. Bus. & Prof. Code section 22507',
      triggers: CA_REFUND_TRIGGERS,
      commitment: CA_REFUND_COMMITMENT,
    },
    // Section 22500: a ticket seller's permanent business address goes
    // in every advertisement. This is the LLC's public address of
    // record, the same address the site already uses. (The Westford
    // home address is never public.)
    businessAddress: {
      statute: 'Cal. Bus. & Prof. Code section 22500',
      address: '82 Wendell Ave, Ste 100, Pittsfield, MA 01201',
      requiredInAds: true,
      requiredOnPages: true,
    },
    // Section 22501: records of sales, deposits, and refunds. The order
    // and listing records the system already keeps ARE those records;
    // this entry confirms retention covers California transactions. A
    // configuration fact and a desk note, per the scope memo: no new
    // record system is built for California.
    recordsRetention: {
      statute: 'Cal. Bus. & Prof. Code section 22501',
      records: ['sales', 'deposits', 'refunds'],
      source: 'the order, payout, and audit records the system already keeps',
      coversCaliforniaTransactions: true,
    },
    // Section 22502: seat location disclosure. Every listing already
    // carries its section, row, and seat in the `seats` field, captured
    // from the seller's platform account screens at intake and shown on
    // the listing before anyone pays (Code #3).
    seatDisclosure: {
      statute: 'Cal. Bus. & Prof. Code section 22502',
      sourceField: 'seats',
    },
    // Section 22508: the service charge is disclosed in advertisements
    // and promotions. Ours is the 14% buyer fee, named inside the
    // all-in total on California pages and in California ad copy.
    serviceChargeDisclosure: {
      statute: 'Cal. Bus. & Prof. Code section 22508',
      buyerFeePercent: 14,
      discloseInAds: true,
      discloseOnPages: true,
    },
    // AB 1349 READINESS (Ch. 474, Stats. 2026; effective Jan 1, 2027).
    // From Jan 1, 2027 a lawful California listing needs actual or
    // constructive possession, or venue authorization, as its key, and
    // a marketplace must not knowingly or recklessly facilitate
    // speculative sales and must implement reasonable preventive
    // measures. The transfer-in model holds ACTUAL possession before a
    // listing activates, which satisfies the possession key without any
    // venue's authorization, on both sides of the date line: current
    // section 22502.1 is already satisfied by possession via transfer
    // in, and AB 1349 requires the same conduct under the new statute.
    // The preventive measure set is the intake verification flow
    // itself (Code #4): a listing is created in awaiting_transfer, the
    // desk verifies the ticket is present in the exchange's platform
    // account with section, row, and seat matching the listing, and
    // only then does the listing go active; checkout likewise refuses
    // any listing that is not active with a verified transfer. The
    // hard rule, a kill switch and not a guideline: no California
    // listing activates without a COMPLETED transfer in, on either
    // side of Jan 1, 2027. listingActivationAllowed() below states the
    // rule as code for any activation path.
    possessionKey: {
      currentStatute: 'Cal. Bus. & Prof. Code section 22502.1',
      statute: 'AB 1349 (Ch. 474, Stats. 2026)',
      effectiveDate: '2027-01-01',
      listingActivationRequires: 'completed_transfer_in',
      preventiveMeasures: 'intake transfer-in verification (Code #4)',
    },
    // California shows run the STANDARD transfer-in model (scope memo
    // section 2): Ticketmaster and the ATG / BroadwaySF account
    // platform both move a ticket account to account as a true
    // transfer, so the exchange receives, holds, and passes the ticket
    // on, and no directed share machinery or post-performance payout
    // hold applies. Checkout collects the buyer's platform account
    // name and email for one purpose: aiming the onward transfer.
    // Kodo at Cal Performances (added 2026-12-04, on the policy-first
    // scan) runs the same model through that house's claim by name
    // share instead of an account transfer: the seller shares the
    // ticket to the exchange's name and contact, the exchange claims
    // it, and a claimed ticket cannot be recalled by the sender, so
    // the exchange holds the ticket the same way. Whether a claimed
    // ticket can be shared onward to a buyer is UNVERIFIED until the
    // friendly holder test runs; the cal_performances desk checklist
    // below carries that gate, and no Kodo listing activates before
    // the desk has verified a completed claim in.
    buyerIdentity: {
      collect: true,
      purpose: 'aiming the onward transfer to the buyer platform account',
    },
    // Transfer-in operations, per platform (scope memo section 4): the
    // seller instructions and the desk verification checklist for each
    // platform that carries a California test show. The desk verifies
    // the same facts on every platform before a listing verifies.
    transferPlatforms: {
      ticketmaster: {
        name: 'Ticketmaster',
        exchangeAccount: 'the exchange Ticketmaster account',
        sellerInstructions:
          'In your Ticketmaster account, select the event, tap Transfer, choose the seats, ' +
          'and send them to the exchange account email the desk confirms with you.',
        deskChecklist: [
          'seats present in the exchange Ticketmaster account',
          'section, row, and seat match the listing',
          'the sender copy is invalidated (the ticket lives only in the exchange account)',
        ],
      },
      atg_broadwaysf: {
        name: 'BroadwaySF (ATG) account platform',
        exchangeAccount: 'the exchange BroadwaySF account',
        sellerInstructions:
          'In your BroadwaySF account, select the event, tap TRANSFER, choose the seats, ' +
          'and enter the exchange account name and email the desk confirms with you. ' +
          'The exchange accepts the pending offer inside its own account.',
        deskChecklist: [
          'seats present in the exchange BroadwaySF account after acceptance',
          'section, row, and seat match the listing',
          'transfer was enabled for single tickets on this production (the live transfer test confirms it)',
        ],
      },
      cal_performances: {
        name: 'Cal Performances digital ticket system',
        exchangeAccount: 'the exchange name and contact record',
        sellerInstructions:
          'Open the ticket in your Cal Performances account, tap the share button below ' +
          'its code, and send the ticket to the exchange name and contact the desk confirms ' +
          'with you. The exchange claims the shared ticket in its own name; under the ' +
          'house rule the sender cannot recall a ticket once it has been claimed.',
        deskChecklist: [
          'claimed ticket present under the exchange name and contact record',
          'section, row, and seat match the listing',
          'the claim is final against the sender (house rule, calperformances.org digital tickets page)',
          'onward sharing of a claimed ticket to a buyer is confirmed by the friendly holder test before the first Kodo listing activates (unverified until that test runs)',
        ],
      },
    },
  },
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
    // Directed share delivery (DCPA consumer test, ordered 2026-12-01;
    // scope memo hidden_files/consumer-test-denver-center-scope-2026-12-01.md
    // section 2). Colorado wallet venues (the DCPA Ticket Wallet, a True
    // Tickets product) offer SHARE, not transfer: a shared ticket stays
    // revocable by the original purchaser, and a recipient cannot share
    // onward, so the exchange can never hold the ticket. Listings for
    // these venues therefore run as directed shares: at sale time the
    // seller shares directly to the named buyer, the buyer's acceptance
    // in their own wallet is the verification, and the seller's payout is
    // held until after the performance, because the reclaim risk cannot
    // be verified away, only waited out.
    directedShare: {
      walletName: 'DCPA Ticket Wallet',
      walletDeliveryKey: 'dcpa_ticket_wallet',
      // NO sales cutoff before the performance (Scott's ruling,
      // 2026-12-09): a share and its acceptance take minutes, so sales
      // run right up to the show and into it. Sales close when the
      // performance ends; every title in this test runs under 3 hours,
      // so the close is this many hours after the performance starts.
      // The value is the shared PERFORMANCE_END_HOURS_AFTER_EVENT_START
      // constant above, so the sales close and the price engine's last
      // drop land at the same moment.
      salesCloseHoursAfterEventStart: PERFORMANCE_END_HOURS_AFTER_EVENT_START,
      // The payout hold releases this many hours after the performance
      // start time: long enough for the performance to be over, with
      // margin, on every title in the test (all run under 3 hours).
      payoutReleaseHoursAfterEventStart: 4,
    },
  },
  MA: {
    state: 'MA',
    // M.G.L. c. 140, section 185D(c): the total price inclusive of
    // all fees (taxes excluded; we charge none) is disclosed at the
    // initial presentation of the price, before selection for
    // purchase, with the portion representing a fee stated clearly
    // and conspicuously in dollars, and subtotals and fees never
    // shown more prominently or larger than the total. The pages
    // render this from the same all-in figures the Colorado build
    // uses; the fee portion in dollars travels on the listing as
    // all_in_buyer_fee (see listings-list.js), and a first
    // transaction, whose fee is waived, shows the fee-less total
    // from the first step of checkout.
    allInFirstDisplay: true,
    // The Colorado lock, adopted as the safe reading of 185D(c): the
    // total first disclosed is the most a buyer can be charged, so a
    // charge can never contradict the first disclosure. By
    // construction the quote can only come in at or under it.
    totalLock: true,
    statutoryRefund: {
      statute: 'M.G.L. c. 140, section 185D(b)',
      triggers: MA_REFUND_TRIGGERS,
      commitment: MA_REFUND_COMMITMENT,
      // Section 185D(b): a comparable-location replacement ticket at
      // no extra cost counts as a full refund. The desk elects it on
      // the record; the commitment text states it to purchasers.
      replacementCountsAsRefund: true,
    },
    // Section 185E: licensees keep full and accurate records of
    // prices bought and sold and the names and addresses of sellers.
    // Prices bought and sold ARE kept, on the listing, order, and
    // payout records the system already keeps, and seller names ride
    // the user record (email always; display name when the seller
    // gives one). Seller POSTAL addresses are kept too (build of
    // 2026-12-13): collected at listing intake, required for a
    // Massachusetts listing and optional elsewhere, stored on the
    // listing as seller_postal_address and snapshotted onto the
    // order at checkout; see
    // hidden_files/ma-185e-address-build-2026-12-13.md.
    records: {
      statute: 'M.G.L. c. 140, section 185E',
      pricesKept: 'the listing, order, and payout records the system already keeps',
      sellerNamesKept: 'the user record (email, and display name when given)',
      sellerAddressesKept: 'the listing record (seller_postal_address, collected at intake and required for Massachusetts listings), snapshotted onto the order at checkout',
    },
  },
  NY: {
    state: 'NY',
    // Arts & Cult. Aff. Law section 25.07(4): the total cost
    // inclusive of all ancillary fees that must be paid to purchase
    // the ticket, and the portion representing a fee stated clearly
    // and conspicuously in dollars, both disclosed in the listing
    // before the ticket is selected for purchase; subtotals, fees,
    // and charges never shown more prominently than, or in the same
    // or larger size as, the total; and the price never increased
    // during the purchase process, outside reasonable fees for
    // delivery of non-electronic tickets disclosed before payment.
    // We charge no delivery fee at all (section 25.29(2) bars one
    // on electronically delivered tickets, and the model delivers
    // electronically), so the lock below is absolute, as in
    // Colorado. The pages render this from the same all-in figures
    // the Colorado and Massachusetts builds use; the fee portion in
    // dollars travels on the listing as all_in_buyer_fee (see
    // listings-list.js), visible in the listing itself with no
    // hover, tap, or other interaction needed to see it, on the
    // Cammayo facts (gate memo finding 7: hover-only or
    // checkout-late fee disclosure is the fact pattern that
    // survives dismissal under section 25.33). A first transaction,
    // whose fee is waived, shows the fee-less total from the first
    // step of checkout.
    allInFirstDisplay: true,
    totalLock: true,
    statutoryRefund: {
      statute: 'N.Y. Arts & Cult. Aff. Law section 25.07(2)',
      triggers: NY_REFUND_TRIGGERS,
      commitment: NY_REFUND_COMMITMENT,
    },
    // Section 25.25(1) runs its records duty to licensees; the
    // rollout keeps the records either way, from day one, on the
    // Massachusetts section 185E pattern (gate memo finding 9 and
    // launch condition 4): prices bought and sold, and seller names
    // and postal addresses, retained not less than 10 years.
    // Prices ARE kept, on the listing, order, and payout records
    // the system already keeps; seller names ride the user record;
    // seller POSTAL addresses are collected at intake and REQUIRED
    // for a New York listing, as for Massachusetts (see
    // listings-create.js), stored on the listing as
    // seller_postal_address and snapshotted onto the order at
    // checkout. Whether the exchange needs the section 25.13
    // reseller license or sits inside the platform exemption is a
    // counsel question (gate memo launch condition 1) and is NOT
    // resolved by this build; if the license is taken, the section
    // 25.25(2) twice annual report to the Department of State
    // (June 30 and December 31) joins the compliance calendar then.
    records: {
      statute: 'N.Y. Arts & Cult. Aff. Law section 25.25(1)',
      retentionYears: 10,
      pricesKept: 'the listing, order, and payout records the system already keeps',
      sellerNamesKept: 'the user record (email, and display name when given)',
      sellerAddressesKept: 'the listing record (seller_postal_address, collected at intake and required for New York listings), snapshotted onto the order at checkout',
    },
    // Listing-level rules (gate memo launch condition 5, findings
    // 10 and 11; built 2026-12-15). Section 25.06: it is unlawful
    // to resell or offer to resell a ticket initially offered to
    // the public at no charge, so intake refuses a New York
    // listing whose ticket was free or complimentary (the Sell
    // form and the desk both ask the question; listings-create.js
    // refuses, before the general price checks, when the seller
    // answers yes or the face value is zero). Sections 25.13(3)
    // and 25.30(4): where the operator or promoter disclosed an
    // obstructed view, the resale listing must disclose it, so
    // intake records the seller's obstructed view answer on the
    // listing (the obstructed_view column: 1 yes, 0 no, null not
    // answered) and a flagged New York listing carries the
    // disclosure below on its card and at checkout. Only a New
    // York listing is gated on the obstructed view answer being
    // given; the answer may be recorded for other states without
    // changing their behaviour.
    listingRules: {
      freeTicketBar: {
        statute: 'N.Y. Arts & Cult. Aff. Law section 25.06',
        intakeField: 'ticket_free_or_comp',
      },
      obstructedView: {
        statute: 'N.Y. Arts & Cult. Aff. Law sections 25.13(3) and 25.30(4)',
        intakeField: 'obstructed_view',
        answerRequired: true,
        disclosure: NY_OBSTRUCTED_VIEW_DISCLOSURE,
      },
    },
  },
  IL: {
    state: 'IL',
    // PA 104-0472 (HB 228), effective January 1, 2027: it is
    // unlawful to advertise, display, or offer a price that does
    // not include all mandatory fees, government taxes and fees
    // excepted (we charge no tax). The build switches the all-in
    // display on now, ahead of the effective date, on the same
    // rails the other all-in states run: the feed carries the
    // all-in figures and the pages render the total as the first
    // price shown. The total lock rides with it, as in New York:
    // prices here only ever move down, so the charged total can
    // never contradict the first display.
    allInFirstDisplay: true,
    totalLock: true,
    statutoryRefund: {
      statute: '815 ILCS 414/1.5(f-5)',
      triggers: IL_REFUND_TRIGGERS,
      commitment: IL_REFUND_COMMITMENT,
    },
    // Route C, the under-face route (adopted by Scott 2026-12-15;
    // gate memo finding 1). Section 1.5(a) caps the resale PRICE
    // at the price printed on the face of the ticket, and the gate
    // reads a marketplace buyer fee as inside that price, so an
    // Illinois listing is permitted only where the buyer's all-in
    // total stays at or under face. Two modes, by who carries the
    // fee (the listing's fee_bearer, derived at intake from the
    // seller's fee split and stored beside it):
    //  - fee_bearer 'buyer' (the standard and split splits): the
    //    ceiling is price x 1.14 <= face value, so the highest
    //    listable price is face / 1.14, rounded DOWN to the cent
    //    (ilCeilingCents below). The ceiling is computed with the
    //    FULL 14% fee for every buyer: the first-transaction
    //    waiver does not loosen it, because a later buyer on the
    //    same listing pays the fee, and the listing's fee split
    //    does not loosen it either, because the cap is on the
    //    price with the whole fee counted, whoever carries it.
    //  - fee_bearer 'seller' (the seller covers split; Scott's
    //    extension, 2026-12-15): the seller takes the 14% as a
    //    seller fee and nets 86% of the price, the buyer pays the
    //    price alone, and the ceiling is face value itself: any
    //    price at or under face qualifies, which the general
    //    Code #1 check already enforces.
    // Enforcement, both modes: intake refuses above the mode's
    // ceiling (listings-create.js), the price engine clamps its
    // target to the ceiling so a seller floor above it cannot
    // produce a non-compliant total (_lib/pricing.js), the haggle
    // window caps offers and the buyer's ceiling at it
    // (_lib/barter.js; in seller mode the offers are buyer totals
    // and the cap is face itself), and checkout refuses an
    // Illinois order whose price or total would cross it
    // (checkout-create.js). Routes A (section 4 sponsor consent)
    // and B (section 1.5(e) qualification) remain open for the
    // future; neither is built, and this entry claims neither.
    priceCeiling: {
      statute: '815 ILCS 414/1.5(a)',
      route: 'Route C (under-face)',
      feeBps: 1400,
      rule: 'the buyer total may not exceed face value in either mode: buyer-fee mode caps the price at face / 1.14 rounded down to the cent, computed with the full fee for every buyer; seller-fee mode caps the price at face value itself',
    },
    listingRules: {
      priceCeiling: {
        statute: '815 ILCS 414/1.5(a)',
        intakeField: 'price',
      },
      // The fee bearer (Scott's extension, 2026-12-15): the
      // listing's fee_bearer flag, 'buyer' or 'seller', derived at
      // intake from the seller's fee split (the seller covers
      // choice is the seller mode, the same offer the venue
      // letters make: "the seller covers it in full") and stored
      // on the listing beside the split, so the flag and the split
      // can never disagree. feeBearerForListing below reads it,
      // falling back to the split for rows written before the
      // column existed.
      feeBearer: {
        field: 'fee_bearer',
        derivedFrom: 'the listing fee split (fee_buyer_bps = 0 is the seller mode)',
        buyerMode: {
          ceiling: 'price x 1.14 <= face value',
          buyerPays: 'the price plus their share of the 14% fee',
        },
        sellerMode: {
          ceiling: 'price <= face value',
          buyerPays: 'the price alone; no buyer fee is charged or presented as one',
          sellerNets: '86% of the price (the 14% taken as a seller fee)',
        },
      },
      // Section 1.5(f-5): before accepting any payment, the four
      // disclosures are shown clearly, conspicuously, and together
      // under a bold IMPORTANT NOTICE heading larger than the
      // disclosure text, and the purchaser acknowledges them by an
      // affirmative act before payment. The gate posture (memo
      // finding 5) is to build the notice on any Illinois route,
      // Route C included, whether or not the subsection reaches a
      // marketplace's own at-or-under-face sales. The feed composes
      // the notice per listing (ilImportantNotice below), the
      // checkout page renders it with an unchecked-by-default
      // acknowledgment checkbox that gates the payment control,
      // and checkout-create.js refuses an Illinois order that
      // arrives without the acknowledgment.
      importantNotice: {
        statute: '815 ILCS 414/1.5(f-5)',
        heading: 'IMPORTANT NOTICE',
        acknowledgmentRequired: true,
      },
    },
  },
  FL: {
    state: 'FL',
    // Fla. Stat. section 817.36 contains no all-in display duty
    // (gate memo finding 7), but the (1)(d)1 guarantee makes an
    // undisclosed fee refundable, and the launch conditions Scott
    // adopted require the 14% buyer fee disclosed in dollars,
    // inside the all-in total, before completion of every Florida
    // transaction. Florida therefore runs on the same all-in rails
    // as the other all-in states: the feed carries the all-in
    // figures and the dollar fee (all_in_buyer_fee,
    // all_in_order_buyer_fee; see listings-list.js), the browse
    // page renders the total as the headline with the dollar fee
    // in the caption, checkout takes the dollar fee row and the
    // first-step fee-less total for a first transaction, and the
    // total lock rides with it, as in New York.
    allInFirstDisplay: true,
    totalLock: true,
    statutoryRefund: {
      statute: 'Fla. Stat. section 817.36(1)(d)1',
      triggers: FL_REFUND_TRIGGERS,
      commitment: FL_REFUND_COMMITMENT,
    },
    // Section 817.36(1)(d)2: the disclosure posted in the
    // pre-purchase path for a Florida listing. The feed carries
    // this statement with the listing (fl_disclosure), the
    // checkout page states it before payment, and the Refund
    // policy's Florida section states it as well.
    websiteDisclosure: {
      statute: 'Fla. Stat. section 817.36(1)(d)2',
      statement: FL_DISCLOSURE,
    },
    // Scott's ruling (2026-12-20): section 817.36(1)(a), (b), and
    // (c) inventory is excluded from Florida until a later ruling
    // on the statute's undefined word "charge" (gate memo finding
    // 4). Recorded here so the code does not imply those
    // categories are listable; enforcement at intake is a
    // separate build, and single-day park tickets are paragraph
    // (d), not (b), and are NOT excluded.
    excludedCategories: {
      statute: 'Fla. Stat. section 817.36(1)(a), (b), and (c)',
      categories: [
        'passage or accommodations on a common carrier in this state',
        'multiday or multievent tickets to a park or entertainment complex, including multiday theme park passes and multiday festival passes within a complex',
        'tickets for 501(c)(3) charitable events of 3,000 or fewer tickets per performance bearing the statutory $1 notice',
      ],
      singleDayParkTicketsExcluded: false,
    },
    // Section 212.04 (admissions tax): Scott ruled on December 20,
    // 2026 (gate addendum, section 212.04 ruling) that the hold is
    // lifted on three conditions: (1) Changed Plans LLC registers
    // as a Florida dealer (Form DR-1) before the first Florida
    // transaction settles, and files returns reporting resales as
    // owing no additional tax under section 212.04(1)(c)1 and the
    // buyer fee as an excluded, separately stated service charge;
    // (2) the buyer fee stays separately stated at every step of
    // the Florida flow (built in this build); (3) the one
    // remaining question, whether the section 212.04(1)(b)
    // ticketing-service exclusion covers a resale marketplace's
    // separately stated buyer fee, goes to Scott's accountant in
    // writing or is closed by a DOR Technical Assistance
    // Advisement under section 213.22. Florida listing creation is
    // live; settlement is gated: no Florida transaction settles,
    // and no seller payout is released, until the DR-1
    // registration is recorded as on file. This entry records the
    // posture only; no tax code is built here.
    taxItem: {
      statute: 'Fla. Stat. section 212.04',
      status: 'ruled Dec 20, 2026: hold lifted on three conditions; settlement gated on the DR-1 dealer registration being recorded as on file',
      blocksFirstTransaction: false,
      settlementGate: 'No Florida transaction settles and no seller payout is released until the Form DR-1 dealer registration is recorded as on file in the Florida build record or an addendum.',
    },
  },
  VT: {
    state: 'VT',
    // Act 109 (gate memo hidden_files/gate-vermont, Scott's record):
    // for venues of 3,000 seats or fewer, the TOTAL price of a resale
    // may not exceed 110% of the ticket's face value, and the service
    // fee counts INSIDE that cap, not on top of it. The data model
    // carries no venue capacity, so the cap is applied to every
    // Vermont listing: the conservative direction, since the cap can
    // only lower a buyer's total, never raise one.
    //
    // The cap is computed on the buyer's ACTUAL total under the
    // listing's fee split (added 2026-12-05 with the fee split build):
    // price total plus the BUYER's share of the fee. Under the
    // standard split a listing priced at face totals 114% of face and
    // is over the cap; under the split or seller-covers choices the
    // buyer's total falls to 107% or 100% of the price. Enforcement is
    // at checkout (buyerTotalCapCheck below), on the same pattern as
    // the Colorado total lock: the charge is refused if it would
    // exceed the cap. NOTE: an automatic price-engine TRIM (lowering
    // a Vermont listing's price so its standard-split total fits the
    // cap) was named in the gate memo as a hard condition and has
    // never been built; the checkout enforcement here is the control
    // that exists, and the trim remains an open build item.
    buyerTotalCap: {
      statute: 'Vermont Act 109',
      maxPercentOfFace: 110,
      feeInsideCap: true,
      venueSeatLimit: 3000,
      appliedToAllListings: 'no venue capacity in the data model; the cap is applied to every Vermont listing',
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
 * The most any buyer can be charged for this listing right now: the
 * full total at the listing's own fee split, unwaived. (Before the
 * fee split, that was always the standard split's total; a listing
 * whose seller covers some or all of the fee has a lower ceiling,
 * down to the price alone.) This is the first-display figure the buy
 * flow shows ("you pay at most"), and for total-lock states it is
 * recorded on the order as first_display_total_cents: the charged
 * total may never exceed it. By construction the actual quote can
 * only be lower (a first-transaction waiver, or a price drop, which
 * the engine may only ever move downward).
 */
function displayCeilingCents(listing) {
  return quoteOrder({
    priceCentsPerTicket: listing.price_cents,
    qty: listing.qty,
    firstTransaction: false,
    feeSplit: feeSplitForListing(listing),
    feeCapPerTicketCents: feeCapPerTicketCents(listing),
  }).totalCents;
}

/** All-in per-ticket and whole-order figures at the listing's fee
 *  split, unwaived, for first-display rendering in states with the
 *  all-in rule. The buyer-fee figures ride along (added 2026-12-13
 *  for Massachusetts, whose section 185D(c) requires the fee portion
 *  stated in dollars; New York's section 25.07(4) requires the same,
 *  added 2026-12-14); existing consumers read only the totals. */
function allInFigures(listing) {
  const feeSplit = feeSplitForListing(listing);
  const perTicket = quoteOrder({
    priceCentsPerTicket: listing.price_cents,
    qty: 1,
    firstTransaction: false,
    feeSplit,
    feeCapPerTicketCents: feeCapPerTicketCents(listing),
  });
  const whole = quoteOrder({
    priceCentsPerTicket: listing.price_cents,
    qty: listing.qty,
    firstTransaction: false,
    feeSplit,
    feeCapPerTicketCents: feeCapPerTicketCents(listing),
  });
  return {
    perTicketTotalCents: perTicket.totalCents,
    perTicketBuyerFeeCents: perTicket.buyerFeeCents,
    orderTotalCents: whole.totalCents,
    orderBuyerFeeCents: whole.buyerFeeCents,
  };
}

/**
 * The buyer-total cap for a listing whose state caps the total at a
 * percentage of face (Vermont, above): the largest total a buyer may
 * be charged for the whole order, in cents, or null when the
 * listing's state has no such cap. Computed off FACE value (the
 * statute's measure), not off the listing price.
 */
function buyerTotalCapCents(listing) {
  const rules = rulesForListing(listing);
  if (!rules || !rules.buyerTotalCap) return null;
  const faceTotal = listing.face_price_cents * listing.qty;
  return Math.floor((faceTotal * rules.buyerTotalCap.maxPercentOfFace) / 100);
}

/**
 * Check a quoted buyer's total against the listing's state cap, on
 * the buyer's ACTUAL total under the listing's fee split. Returns
 * { ok: true } or { ok: false, capCents }: checkout refuses on !ok,
 * the same enforcement pattern as the total lock.
 */
function buyerTotalCapCheck(listing, totalCents) {
  const capCents = buyerTotalCapCents(listing);
  if (capCents === null) return { ok: true, capCents: null };
  return { ok: totalCents <= capCents, capCents };
}

/**
 * Who carries the 14% fee on this listing: 'buyer' or 'seller'.
 * The flag is stored on the listing (the fee_bearer column),
 * derived at intake from the seller's fee split: the seller
 * covers choice (the buyer's share is zero) is the seller mode,
 * every other split is the buyer mode. Rows written before the
 * column existed carry NULL and read through the split, so the
 * answer is the same either way; the stored flag exists so the
 * mode is a fact on the record, not a recomputation.
 */
function feeBearerForListing(listing) {
  if (!listing) return 'buyer';
  if (listing.fee_bearer === 'seller' || listing.fee_bearer === 'buyer') {
    return listing.fee_bearer;
  }
  return feeSplitForListing(listing).buyerBps === 0 ? 'seller' : 'buyer';
}

/**
 * The Illinois under-face ceiling for one ticket in BUYER-fee
 * mode (Route C; see the IL entry's priceCeiling): the highest
 * per-ticket price whose total, with the FULL 14% fee counted on
 * top, stays at or under the face value in cents: face / 1.14,
 * rounded DOWN to the cent, so the ceiling itself never rounds a
 * compliant price into a non-compliant one. With the ceiling
 * computed this way, the checkout quote at the ceiling stays at
 * or under face for any quantity and any fee split, because the
 * quote's fee is the same 14% rounded once on the whole order,
 * which can only land at or under the per-ticket bound. Null when
 * the face value is not a positive whole number of cents.
 */
function ilCeilingCents(faceCents) {
  if (!Number.isInteger(faceCents) || faceCents <= 0) return null;
  return Math.floor((faceCents * 10000) / (10000 + TOTAL_FEE_BPS));
}

/**
 * The price ceiling for a listing whose state caps the listing
 * PRICE itself against face with the fee counted inside it
 * (Illinois, above): the largest per-ticket price the listing may
 * carry, in cents, or null when the listing's state has no such
 * ceiling. The figure follows the listing's fee bearer: in
 * seller-fee mode the buyer pays the price alone, so the ceiling
 * is the face value itself; in buyer-fee mode it is the under-face
 * ceiling above. Computed off FACE value (the statute's measure)
 * and, in buyer mode, the full fee: never off the listing's
 * current price or any buyer's waiver state.
 */
function priceCeilingCents(listing) {
  const rules = rulesForListing(listing);
  if (!rules || !rules.priceCeiling) return null;
  if (feeBearerForListing(listing) === 'seller') return listing.face_price_cents;
  return ilCeilingCents(listing.face_price_cents);
}

/**
 * Check a per-ticket price against the listing's state price
 * ceiling. Returns { ok: true } or { ok: false, ceilingCents }:
 * intake refuses on !ok, and the price engine and the haggle
 * window clamp or refuse on the same figure.
 */
function priceCeilingCheck(listing, priceCentsPerTicket) {
  const ceilingCents = priceCeilingCents(listing);
  if (ceilingCents === null) return { ok: true, ceilingCents: null };
  return { ok: priceCentsPerTicket <= ceilingCents, ceilingCents };
}

/**
 * The section 1.5(f-5) IMPORTANT NOTICE for an Illinois listing,
 * composed per listing, or null when the listing's state carries
 * no such notice. The four disclosures, shown together at
 * checkout before payment: (1) the registered name and city of
 * the event venue (the venue name as listed, and the city read
 * off the listing's "City, ST" location); (2) the marketplace
 * statement; (3) the registration statement; (4) the refund
 * policy (the Illinois commitment), with the operator's name and
 * contact information. The feed carries this object to the
 * checkout page so the wording lives in exactly one place.
 */
function ilImportantNotice(listing) {
  const rules = rulesForListing(listing);
  if (!rules || !rules.listingRules || !rules.listingRules.importantNotice) return null;
  const loc = listing.location ? String(listing.location) : '';
  const city = loc.includes(',') ? loc.slice(0, loc.lastIndexOf(',')).trim() : loc.trim();
  return {
    heading: rules.listingRules.importantNotice.heading,
    venue_name: listing.venue || null,
    venue_city: city || null,
    venue_line: city ? `${listing.venue}, ${city}` : String(listing.venue || ''),
    marketplace_statement: IL_NOTICE_MARKETPLACE_STATEMENT,
    registration_statement: IL_NOTICE_REGISTRATION_STATEMENT,
    refund_policy: rules.statutoryRefund.commitment,
    operator: IL_NOTICE_OPERATOR,
    contact: IL_NOTICE_CONTACT,
  };
}

/** True when this listing runs on the directed share model. */
function isDirectedShare(listing) {
  return !!listing && listing.delivery_method === 'directed_share';
}

/**
 * The directed share configuration for a listing, or null when the
 * listing is not a directed share or its state has no such rules.
 */
function directedShareConfig(listing) {
  if (!isDirectedShare(listing)) return null;
  const rules = rulesForListing(listing);
  return rules && rules.directedShare ? rules.directedShare : null;
}

/**
 * Directed share sales have NO cutoff before showtime (Scott's ruling,
 * 2026-12-09): a share and its acceptance take minutes, so a listing
 * sells right up to the performance and into it. Sales close when the
 * performance ends, which the config expresses as a fixed number of
 * hours after the start (every title in the test runs under 3 hours).
 * True once the performance is over.
 */
function salesClosed(listing, nowMs = Date.now()) {
  const cfg = directedShareConfig(listing);
  if (!cfg) return false;
  const eventMs = eventEndAnchorMs(listing);
  if (!Number.isFinite(eventMs)) return false;
  return nowMs >= eventMs + cfg.salesCloseHoursAfterEventStart * 3600 * 1000;
}

/**
 * True once a directed share listing's performance has started (and,
 * until salesClosed, is still running): the window in which a purchase
 * is a post-start purchase and the buyer must be shown the late
 * seating disclosure, because late seating is the house's call.
 */
function performanceStarted(listing, nowMs = Date.now()) {
  const cfg = directedShareConfig(listing);
  if (!cfg) return false;
  const eventMs = eventStartMs(listing);
  if (!Number.isFinite(eventMs)) return false;
  return nowMs >= eventMs;
}

/**
 * When a directed share seller's payout hold releases: the performance
 * start plus the configured margin, by which time the performance is
 * over and a reclaimed share is worthless. Null for standard listings.
 */
function payoutReleaseAt(listing) {
  const cfg = directedShareConfig(listing);
  if (!cfg) return null;
  const eventMs = eventEndAnchorMs(listing);
  if (!Number.isFinite(eventMs)) return null;
  return new Date(eventMs + cfg.payoutReleaseHoursAfterEventStart * 3600 * 1000).toISOString();
}

/**
 * The date a statutory refund is due by, for a trigger that carries a
 * clock. Two clock shapes exist: a calendar-day count (California's
 * cancelled-event trigger: the full refund is due within 30 days,
 * section 22507) and a business-day count (New York's section
 * 25.10(2) trigger: all monies refunded within 10 business days of
 * the purchaser's request). `fromDate` is when the duty arose (in
 * practice, when the desk issues the refund; for the section
 * 25.10(2) trigger the desk acts on the purchaser's request, so the
 * count runs from the request as the statute writes it). Business
 * days skip Saturdays and Sundays only; holidays are not netted
 * out, so the recorded deadline can only fall earlier than a
 * holiday-aware count, never later. Returns an ISO date string, or
 * null when the trigger has no clock (an on-request trigger without
 * a count is due when the purchaser asks).
 */
function refundDueBy(listing, trigger, fromDate = new Date()) {
  const rules = rulesForListing(listing);
  const t = rules && rules.statutoryRefund ? rules.statutoryRefund.triggers[trigger] : null;
  if (!t) return null;
  const d = new Date(fromDate);
  if (!Number.isFinite(d.getTime())) return null;
  if (t.refundClockBusinessDays) {
    let remaining = t.refundClockBusinessDays;
    while (remaining > 0) {
      d.setUTCDate(d.getUTCDate() + 1);
      const day = d.getUTCDay();
      if (day !== 0 && day !== 6) remaining -= 1;
    }
    return d.toISOString();
  }
  if (!t.refundClockDays) return null;
  d.setUTCDate(d.getUTCDate() + t.refundClockDays);
  return d.toISOString();
}

/**
 * The possession-key activation rule (AB 1349 readiness; see the CA
 * entry). In a state whose rules key lawful listings to possession, a
 * listing may be active only on a COMPLETED transfer in: the ticket
 * verified as held in the exchange's own platform account. The desk's
 * verify step is where this bites today (a listing goes active in the
 * same step that marks its transfer verified, and the public feed and
 * checkout both refuse anything else); this helper states the rule as
 * code so any future activation path checks the same fact. States
 * without a possession key return allowed: their gates are the general
 * Code #4 locks, unchanged.
 */
function listingActivationAllowed(listing) {
  const rules = rulesForListing(listing);
  if (rules && rules.possessionKey &&
      rules.possessionKey.listingActivationRequires === 'completed_transfer_in') {
    if (!listing || listing.transfer_status !== 'verified') {
      return {
        allowed: false,
        reason: 'This state keys a lawful listing to possession: the listing cannot be ' +
          'active until the ticket has been transferred in and verified in the ' +
          'exchange\u2019s own account.',
      };
    }
  }
  return { allowed: true };
}

/**
 * The District of Columbia fee cap for one ticket (section
 * 28-5506(c); see the DC entry's feeCap): 10% of the initial
 * ticket's all-in total, floored to the cent so the fee can
 * never round above the cap, or null when the listing's state
 * carries no fee cap or the listing has no original all-in
 * figure on file (a pre-build listing; the intake requirement
 * below means a District listing created after this build
 * always carries one). quoteOrder clamps the order's total fee
 * to this figure times the quantity.
 */
function feeCapPerTicketCents(listing) {
  const rules = rulesForListing(listing);
  if (!rules || !rules.feeCap) return null;
  const base = listing ? listing[rules.feeCap.baseField] : null;
  if (!Number.isInteger(base) || base <= 0) return null;
  return Math.floor((base * rules.feeCap.capBpsOfOriginalAllIn) / 10000);
}

module.exports = {
  PERFORMANCE_END_HOURS_AFTER_EVENT_START,
  US_STATES,
  REFUND_TRIGGERS,
  CO_REFUND_COMMITMENT,
  DC_REFUND_TRIGGERS,
  DC_REFUND_COMMITMENT,
  CA_REFUND_TRIGGERS,
  CA_REFUND_COMMITMENT,
  MA_REFUND_TRIGGERS,
  MA_REFUND_COMMITMENT,
  NY_REFUND_TRIGGERS,
  NY_REFUND_COMMITMENT,
  NY_OBSTRUCTED_VIEW_DISCLOSURE,
  IL_REFUND_TRIGGERS,
  IL_REFUND_COMMITMENT,
  IL_NOTICE_MARKETPLACE_STATEMENT,
  IL_NOTICE_REGISTRATION_STATEMENT,
  IL_NOTICE_OPERATOR,
  IL_NOTICE_CONTACT,
  FL_REFUND_TRIGGERS,
  FL_REFUND_COMMITMENT,
  FL_DISCLOSURE,
  STATE_RULES,
  parseStateFromLocation,
  normalizeState,
  rulesForState,
  stateOfListing,
  rulesForListing,
  displayCeilingCents,
  allInFigures,
  feeCapPerTicketCents,
  buyerTotalCapCents,
  buyerTotalCapCheck,
  ilCeilingCents,
  feeBearerForListing,
  priceCeilingCents,
  priceCeilingCheck,
  ilImportantNotice,
  isDirectedShare,
  directedShareConfig,
  salesClosed,
  performanceStarted,
  payoutReleaseAt,
  refundDueBy,
  listingActivationAllowed,
};
