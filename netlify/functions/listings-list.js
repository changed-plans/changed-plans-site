'use strict';
/**
 * GET /api/listings — the public marketplace feed.
 *
 * THE GATE (Code #4): only listings that are BOTH status='active' AND
 * transfer_status='verified' are returned. A listing the seller hasn't
 * transferred — or that we haven't verified in our account — is invisible
 * here and cannot be checked out. No speculative listings.
 *
 * Face value is always included (Code #1) and restrictions are always
 * included (Code #3) so the buyer sees them before paying.
 */
const db = require('./_lib/db');
const { ok, serverError } = require('./_lib/http');
const { formatCents, feeSplitForListing, feeLine } = require('./_lib/money');
const { stateOfListing, rulesForListing, allInFigures, buyerTotalCapCents, priceCeilingCents, feeBearerForListing, ilImportantNotice, isDirectedShare, directedShareConfig, salesClosed, performanceStarted, NY_OBSTRUCTED_VIEW_DISCLOSURE } = require('./_lib/state-rules');

exports.handler = async (event) => {
  // Build 20 + 6 (2026-12-29): ?mine=1 is the seller's own view
  // (the share/manage page): the signed-in seller's listings in
  // every state, each with its listing-page view counts from the
  // site's own counter. Owner only; anyone else's listings are
  // never in this shape.
  if (event && event.queryStringParameters && event.queryStringParameters.mine === '1') {
    try {
      const auth = require('./_lib/auth');
      const { listingViews } = require('./_lib/listing-views');
      const user = await auth.userFromEvent(event);
      if (!user) return ok({ listings: [] });
      const rows = await db.all('SELECT * FROM listings WHERE seller_id = ? ORDER BY created_at DESC', user.id);
      const out = [];
      for (const l of rows) {
        const views = await listingViews(l.id, Date.now()).catch(() => ({ total: 0, last24h: 0 }));
        out.push({
          id: l.id, event_name: l.event_name, event_date: l.event_date, venue: l.venue,
          location: l.location, seats: l.seats, qty: l.qty, status: l.status,
          transfer_status: l.transfer_status, price_cents: l.price_cents,
          face_value_cents: l.face_price_cents, batch_id: l.batch_id || null,
          views_total: views.total, views_last24h: views.last24h,
        });
      }
      return ok({ listings: out });
    } catch (err) { return serverError(err); }
  }
  try {
    const rows = await db.all(
      `SELECT * FROM listings
        WHERE status = 'active' AND transfer_status = 'verified'
        ORDER BY event_date ASC`
    );
    return ok({
      listings: rows.map((l) => {
        const state = stateOfListing(l);
        const rules = rulesForListing(l);
        const out = {
          id: l.id,
          event_name: l.event_name,
          event_date: l.event_date,
          venue: l.venue,
          location: l.location,
          event_state: state,
          category: l.category,
          seats: l.seats,
          qty: l.qty,
          face_value_cents: l.face_price_cents,
          face_value: formatCents(l.face_price_cents),
          price_cents: l.price_cents,
          price: formatCents(l.price_cents),
          restrictions: l.restrictions,
          // The locked line, verbatim, for the page to display (Code #2):
          fee_line: feeLine(),
          // The fee split this listing runs under (2026-12-05): the
          // total fee is always 14% of the price; these are the shares
          // of it each side carries. The checkout page renders the
          // buyer's actual share from this block, so a listing whose
          // seller splits or covers the fee shows its real (lower)
          // buyer total, never the standard figure.
          fee_split: (() => {
            const s = feeSplitForListing(l);
            return {
              key: s.key,
              buyer_bps: s.buyerBps,
              seller_bps: s.sellerBps,
              buyer_percent: s.buyerBps / 100,
              seller_percent: s.sellerBps / 100,
            };
          })(),
          partner_group: l.partner_group || null,
        };
        // Buyer total cap states (Vermont): the cap travels with the
        // listing so the checkout page can state the most a buyer may
        // be charged before anyone pays. Enforcement is at checkout.
        const capCents = buyerTotalCapCents(l);
        if (capCents !== null) {
          out.state_rules = { ...(out.state_rules || {}), state, buyer_total_cap_cents: capCents };
        }
        // Price ceiling states (Illinois, Route C): the ceiling
        // travels with the listing too, so the checkout page can
        // state the most these tickets may sell for. Enforcement is
        // at intake, in the price engine, in the haggle window, and
        // at checkout; this figure is the display of the same fact.
        const ceilingCents = priceCeilingCents(l);
        if (ceilingCents !== null) {
          out.state_rules = { ...(out.state_rules || {}), state, price_ceiling_cents: ceilingCents };
        }
        // Illinois IMPORTANT NOTICE (section 1.5(f-5)): the four
        // disclosures, composed in _lib/state-rules.js, travel with
        // the listing so the checkout page can show them together,
        // before payment, with the acknowledgment the subsection
        // requires. Surfaced for Illinois listings only, with the
        // listing's fee bearer, which the checkout page needs to
        // present a seller-fee listing's total as the price alone,
        // with no buyer fee line.
        const ilNotice = ilImportantNotice(l);
        if (ilNotice) {
          out.il_notice = ilNotice;
          out.fee_bearer = feeBearerForListing(l);
        }
        // Florida disclosure (Fla. Stat. section 817.36(1)(d)2):
        // the statement that the operator is not the issuer,
        // original seller, or reseller and does not control the
        // pricing travels with the listing so the checkout page can
        // state it before payment, as the website path requires.
        // The wording lives in _lib/state-rules.js. Surfaced for
        // Florida listings only.
        if (rules && rules.websiteDisclosure) {
          out.fl_disclosure = rules.websiteDisclosure.statement;
        }
        // District of Columbia original price disclosure (D.C. Code
        // section 28-5506(a)): the original purchase price per ticket,
        // all original fees and taxes included, travels with the
        // listing so the listing and checkout state it before
        // purchase. Surfaced for a state whose rules carry
        // originalPriceDisclosure (the District only, today), and
        // only when the figure is on file.
        if (rules && rules.originalPriceDisclosure && l[rules.originalPriceDisclosure.sourceField] != null) {
          out.original_price_cents = l[rules.originalPriceDisclosure.sourceField];
          out.original_price = formatCents(l[rules.originalPriceDisclosure.sourceField]);
        }
        // All-in states (Colorado, HB24-1378): the FIRST price a buyer
        // sees is the total, buyer fee included, so the feed carries the
        // all-in figures and the pages render them as the headline
        // price. Figures are at the standard fee; a first-transaction
        // waiver can only lower the total a given buyer is charged.
        // The buyer fee in dollars rides along (added 2026-12-13):
        // Massachusetts section 185D(c) requires the fee portion
        // stated in dollars, and the Massachusetts pages render it
        // from these fields. New York section 25.07(4) requires the
        // same (added 2026-12-14), in the listing itself, before
        // selection and with no interaction needed to see it.
        if (rules && rules.allInFirstDisplay) {
          const figs = allInFigures(l);
          out.state_rules = { state, all_in_first_display: true };
          out.all_in_price_cents = figs.perTicketTotalCents;
          out.all_in_price = formatCents(figs.perTicketTotalCents);
          out.all_in_total_cents = figs.orderTotalCents;
          out.all_in_total = formatCents(figs.orderTotalCents);
          out.all_in_buyer_fee_cents = figs.perTicketBuyerFeeCents;
          out.all_in_buyer_fee = formatCents(figs.perTicketBuyerFeeCents);
          out.all_in_order_buyer_fee_cents = figs.orderBuyerFeeCents;
          out.all_in_order_buyer_fee = formatCents(figs.orderBuyerFeeCents);
        }
        // The posted refund commitment travels with the listing so the
        // checkout page can state it BEFORE purchase, as the statute
        // requires (see _lib/state-rules.js).
        if (rules && rules.statutoryRefund) {
          out.state_rules = { ...(out.state_rules || {}), state };
          out.refund_commitment = rules.statutoryRefund.commitment;
        }
        // New York obstructed view (sections 25.13(3) and 25.30(4)):
        // where the house disclosed an obstructed view and the seller
        // recorded it at intake, the disclosure travels with the
        // listing so the card and the checkout state it before
        // purchase, in the one plain wording from state-rules.js.
        // Surfaced for New York listings only; another state's
        // listing is unchanged even when the answer was recorded.
        if (state === 'NY' && l.obstructed_view) {
          out.obstructed_view = true;
          out.obstructed_view_disclosure = NY_OBSTRUCTED_VIEW_DISCLOSURE;
        }
        // California transfer-in listings: checkout collects the
        // buyer's platform account name and email to aim the onward
        // transfer (see _lib/state-rules.js CA buyerIdentity), so the
        // checkout page needs to know to ask. The flag travels here.
        if (rules && rules.buyerIdentity && rules.buyerIdentity.collect) {
          out.buyer_identity = { purpose: rules.buyerIdentity.purpose };
        }
        // Delivery method travels with the listing too. A directed
        // share listing (Colorado wallet venues) is delivered by the
        // seller sharing to the named buyer at sale time, verified at
        // the buyer's acceptance, with the seller's payout held until
        // after the performance; the checkout page renders all of that
        // from this block, and checkout itself enforces the close at
        // performance end (there is no pre-show sales cutoff).
        out.delivery_method = l.delivery_method || 'transfer_in';
        out.wallet_name = l.wallet_name || null;
        if (isDirectedShare(l)) {
          const cfg = directedShareConfig(l);
          out.directed_share = {
            wallet_name: cfg ? cfg.walletName : l.wallet_name,
            sales_closed: salesClosed(l),
            performance_started: performanceStarted(l),
            payout_hold: 'The seller is paid after the performance.',
          };
        }
        return out;
      }),
    });
  } catch (err) { return serverError(err); }
};
