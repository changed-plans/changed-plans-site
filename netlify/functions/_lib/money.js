'use strict';
/**
 * money.js — every pricing rule in the business, in one place.
 *
 * Non-negotiables (Scott, and the Changed Plans Code #1/#2):
 *  - A listing price may NEVER exceed face value.
 *  - The fee on an order is 14% of the listing price total. Always 14
 *    in total: that number is the business's keep-the-lights-on figure
 *    and it does not move. What CAN move is who pays it (the fee
 *    split, added 2026-12-05 on Scott's design): the buyer, the
 *    seller, or half each. The split always sums to the same 14%.
 *  - The buyer's FIRST completed transaction has the fee waived:
 *    both shares are zero, the buyer pays the price alone and the
 *    seller receives the full price. The waiver is a dated launch
 *    offer (Scott, 2026-12-19): it applies only to a first
 *    transaction before the cutoff below, matching the public line
 *    "your first transaction is free through April 2027".
 *  - By default the buyer pays the whole fee and the seller receives
 *    100% of the listing price (the standard split, and the split the
 *    locked public fee line describes).
 * All amounts are integer cents. No floats ever touch money here.
 */

const BUYER_FEE_BPS = 1400; // 14.00% expressed in basis points
const TOTAL_FEE_BPS = 1400; // the total fee never moves; only its split does

/**
 * The first-transaction fee waiver is a dated launch offer (Scott,
 * 2026-12-19; the end was moved from March 1, 2027 to May 1, 2027
 * by Scott's ruling, 2026-12-29): it applies only to a first
 * transaction that occurs BEFORE this instant, midnight Pacific at
 * the start of May 1, 2027. Pacific is on daylight time (UTC-7)
 * from March 14, 2027, so the instant is 2027-05-01T07:00:00Z. In
 * plain words the waiver covers first transactions through
 * April 30, 2027, Pacific time,
 * exactly as the public copy promises. After the cutoff the fee is
 * charged like on any later transaction. The gate lives here, in the
 * waiver computation, so every caller (checkout, the haggle window,
 * the mandate conversions) applies it the same way.
 * users.first_transaction_completed is NOT changed by this gate: it
 * still records that a first transaction happened, whenever it did.
 */
const FIRST_TRANSACTION_WAIVER_CUTOFF_MS = Date.parse('2027-05-01T07:00:00Z');

/**
 * Whether the first-transaction waiver applies: the buyer must be on
 * their first transaction AND the moment must be before the launch
 * offer's cutoff. `nowMs` is injectable for tests; production callers
 * omit it and get the current time.
 */
function firstTransactionWaiverApplies(firstTransaction, nowMs) {
  if (!firstTransaction) return false;
  const t = nowMs == null ? Date.now() : nowMs;
  return t < FIRST_TRANSACTION_WAIVER_CUTOFF_MS;
}

/**
 * The three splits a seller can choose at listing time (Scott's design,
 * 2026-12-05). Keys are what the listing form sends; the seller's
 * choice is stored on the listing as key + both bps figures, so an
 * order's math never depends on this table staying unchanged.
 */
const FEE_SPLITS = {
  standard:      { key: 'standard',      buyerBps: 1400, sellerBps: 0,    label: 'Standard: the buyer pays the 14% fee' },
  split:         { key: 'split',         buyerBps: 700,  sellerBps: 700,  label: 'Split it: 7% buyer, 7% seller' },
  seller_covers: { key: 'seller_covers', buyerBps: 0,    sellerBps: 1400, label: 'I cover it: the buyer pays face value only' },
};
const DEFAULT_FEE_SPLIT = FEE_SPLITS.standard;

/**
 * Normalize a fee split given as a FEE_SPLITS key ('split') or as an
 * object ({ buyer_bps, seller_bps } / { buyerBps, sellerBps }). The
 * two shares must be whole basis points, each between 0 and the total,
 * and must sum to exactly the total fee: a split that changes the 14%
 * itself is refused, never rounded into validity. Returns
 * { key, buyerBps, sellerBps } (key null for a custom object split)
 * or null when the input is not a valid split.
 */
function normalizeFeeSplit(input) {
  if (input == null) return null;
  if (typeof input === 'string') {
    const s = FEE_SPLITS[input.trim()];
    return s ? { key: s.key, buyerBps: s.buyerBps, sellerBps: s.sellerBps } : null;
  }
  if (typeof input === 'object') {
    const buyerBps = input.buyerBps != null ? input.buyerBps
      : (input.buyer_bps != null ? input.buyer_bps : null);
    const sellerBps = input.sellerBps != null ? input.sellerBps
      : (input.seller_bps != null ? input.seller_bps : null);
    if (!Number.isInteger(buyerBps) || !Number.isInteger(sellerBps)) return null;
    if (buyerBps < 0 || sellerBps < 0 || buyerBps + sellerBps !== TOTAL_FEE_BPS) return null;
    const match = Object.values(FEE_SPLITS).find((s) => s.buyerBps === buyerBps && s.sellerBps === sellerBps);
    return { key: match ? match.key : null, buyerBps, sellerBps };
  }
  return null;
}

/**
 * The fee split a listing runs under, read off its stored columns.
 * Rows written before the split existed carry no columns and read as
 * the standard split, which is exactly what they sold under.
 */
function feeSplitForListing(listing) {
  if (!listing) return { ...DEFAULT_FEE_SPLIT };
  const stored = normalizeFeeSplit({
    buyerBps: listing.fee_buyer_bps, sellerBps: listing.fee_seller_bps,
  });
  if (stored) return { key: listing.fee_split_key || stored.key, buyerBps: stored.buyerBps, sellerBps: stored.sellerBps };
  return { ...DEFAULT_FEE_SPLIT };
}

/** Parse a user-entered dollar string ("355", "355.50") into integer cents. */
function dollarsToCents(input) {
  if (typeof input === 'number') input = String(input);
  if (typeof input !== 'string') return null;
  const m = input.trim().match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) return null;
  const cents = parseInt(m[1], 10) * 100 + parseInt((m[2] || '0').padEnd(2, '0'), 10);
  return Number.isSafeInteger(cents) ? cents : null;
}

function formatCents(cents) {
  return '$' + (cents / 100).toFixed(2);
}

/**
 * Validate a proposed listing price against face value (Code #1).
 * Returns { ok: true } or { ok: false, error } — callers must refuse on !ok.
 */
function validatePriceVsFace(priceCents, faceCents) {
  if (!Number.isInteger(priceCents) || !Number.isInteger(faceCents)) {
    return { ok: false, error: 'Prices must be whole cents.' };
  }
  if (faceCents <= 0) return { ok: false, error: 'Face value must be greater than zero.' };
  if (priceCents <= 0) return { ok: false, error: 'Price must be greater than zero.' };
  if (priceCents > faceCents) {
    return {
      ok: false,
      error: `Price ${formatCents(priceCents)} exceeds face value ${formatCents(faceCents)}. ` +
             'Face value or less, never above.',
    };
  }
  return { ok: true };
}

/**
 * The seller's fee share on ONE ticket at a given per-ticket price,
 * using the same rounding quoteOrder applies to a whole order: the
 * total fee is rounded once, then divided between the shares in
 * proportion, so the shares always sum to the total fee exactly.
 */
function sellerFeeForPrice(priceCents, feeSplit) {
  const split = feeSplit || DEFAULT_FEE_SPLIT;
  if (!split.sellerBps) return 0;
  const totalFee = Math.round((priceCents * TOTAL_FEE_BPS) / 10000);
  const buyerFee = Math.round((totalFee * split.buyerBps) / TOTAL_FEE_BPS);
  return totalFee - buyerFee;
}

/** What the seller nets on one ticket at a given per-ticket price. */
function netForPrice(priceCents, feeSplit) {
  return priceCents - sellerFeeForPrice(priceCents, feeSplit);
}

/**
 * The smallest per-ticket price at which the seller still nets at
 * least `netCents` under this split. The price engine's floors are
 * NET floors (the three-number intake), so under a seller-paid share
 * the price floor sits above the net floor by the share itself; this
 * is that gross-up, exact against the quote rounding.
 */
function minPriceForNetCents(netCents, feeSplit) {
  const split = feeSplit || DEFAULT_FEE_SPLIT;
  if (!split.sellerBps) return netCents;
  let p = Math.ceil((netCents * 10000) / (10000 - split.sellerBps));
  while (netForPrice(p, split) < netCents) p += 1;
  while (p > 0 && netForPrice(p - 1, split) >= netCents) p -= 1;
  return p;
}

/**
 * Quote an order. `firstTransaction` = the buyer's first completed
 * purchase has not happened yet; combined with the launch offer's
 * date gate (firstTransactionWaiverApplies) that waives the fee
 * entirely: both shares are zero. `feeSplit` = the listing's split
 * (see feeSplitForListing); absent, the standard split applies.
 * `nowMs` overrides the moment the gate is judged at (tests only).
 * Returns the full breakdown so the buyer sees the whole price up front
 * (Code #2), including what the seller nets: the price total minus the
 * seller's share of the fee, which is withheld from the payout.
 */
function quoteOrder({ priceCentsPerTicket, qty, firstTransaction, feeSplit, nowMs, referralCredit }) {
  const split = normalizeFeeSplit(feeSplit) || { ...DEFAULT_FEE_SPLIT };
  const priceTotal = priceCentsPerTicket * qty;
  // Build 18 (2026-12-29): a referral credit waives the fee the
  // same way; the two waivers never stack (checkout decides which
  // single one applies, and the credit is not consumed when the
  // first-transaction waiver is the one used).
  const waived = firstTransactionWaiverApplies(firstTransaction, nowMs) || !!referralCredit;
  const totalFee = waived ? 0 : Math.round((priceTotal * TOTAL_FEE_BPS) / 10000);
  const buyerFee = waived ? 0 : Math.round((totalFee * split.buyerBps) / TOTAL_FEE_BPS);
  const sellerFee = totalFee - buyerFee;
  return {
    qty,
    pricePerTicketCents: priceCentsPerTicket,
    priceTotalCents: priceTotal,
    feeSplit: { key: split.key, buyerBps: split.buyerBps, sellerBps: split.sellerBps },
    totalFeeCents: totalFee,
    buyerFeeCents: buyerFee,
    sellerFeeCents: sellerFee,
    feeWaived: waived,
    totalCents: priceTotal + buyerFee,
    // The seller's payout: the listing price total minus the seller's
    // share of the fee (zero under the standard split, so the seller
    // receives 100% of the price, as before).
    sellerPayoutCents: priceTotal - sellerFee,
  };
}

/**
 * The locked fee line, date-gated (Build 4, 2026-12-29, prep for
 * the May 1, 2027 copy cliff). Before the cutoff the line
 * carries the dated launch offer. From the cutoff the offer has
 * ended (the waiver gate above stops waiving), so the clause
 * comes out cleanly rather than promising a waiver the code no
 * longer grants. Function-generated copies of the line route
 * through here so they flip on their own at the boundary.
 */
function feeLine(nowMs) {
  const t = nowMs == null ? Date.now() : nowMs;
  return t < FIRST_TRANSACTION_WAIVER_CUTOFF_MS
    ? 'Face value or less, never above. The only extra cost is a 14% buyer fee, and your first transaction is free through April 2027.'
    : 'Face value or less, never above. The only extra cost is a 14% buyer fee.';
}

module.exports = {
  BUYER_FEE_BPS, TOTAL_FEE_BPS, FEE_SPLITS, DEFAULT_FEE_SPLIT, feeLine,
  FIRST_TRANSACTION_WAIVER_CUTOFF_MS, firstTransactionWaiverApplies,
  normalizeFeeSplit, feeSplitForListing, sellerFeeForPrice, netForPrice,
  minPriceForNetCents, dollarsToCents, formatCents, validatePriceVsFace, quoteOrder,
};
