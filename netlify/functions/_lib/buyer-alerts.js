'use strict';
/**
 * buyer-alerts.js — automatic buyer alerts (Build 2, 2026-12-29,
 * Scott's approval): when a listing is live, buyers who asked us to
 * look for that show get an email, replacing the hand matching the
 * watches used to do against the register.
 *
 * WHO GETS ALERTS (the only sources with a contact route the buyer
 * themselves gave us for exactly this):
 *   - buyer_requests: the ticket-request form's own submissions,
 *     recorded by functions/requests-create.js from the Ask page and
 *     the homepage form (the Netlify form still receives its copy;
 *     this table is the machine-readable register the sweep can
 *     read). A request is 'open' until the buyer asks us to close
 *     it or the desk closes it.
 *   - interests with side='buy': the per-show landing pages'
 *     "tell me when seats list" register. Those rows carry no
 *     budget, count, or dates, so they match on the show alone,
 *     which is exactly what that register promised.
 * The public wanted.json board carries no contact route at all (its
 * entries are other people's public ads), so it can never be an
 * alert source; the markdown register in the goal workspace is the
 * human record and is not readable from a function.
 *
 * THE MATCH (per hidden_files/buyer-request-matching-2026-12-18.md):
 *   - the event matches: the buyer's event text and the listing's
 *     event name name the same show (normalized containment either
 *     way);
 *   - the count fits: the listing holds at least the buyer's count;
 *   - the price fits: the buyer's all-in total for their count,
 *     from quoteOrder, is at or under their stated maximum. The
 *     quote is taken as a first transaction, so the launch
 *     offer's waiver in money.js decides the fee: the waiver
 *     applies to every first transaction while the offer runs
 *     (it has no automatic end; May 1, 2027 is Scott's decision
 *     point, extend or take off), so the ticket price alone
 *     must fit.
 *   - Dates: the form takes acceptable dates as free text, which no
 *     honest machine rule can judge, so the alert names the exact
 *     performance date and venue and the buyer judges the fit. The
 *     request's date text is kept on the request row for the desk.
 *
 * ONCE PER BUYER PER LISTING: a sent alert writes a buyer_alerts
 * row (UNIQUE on request + listing) and the row is written ONLY
 * after the mailer confirms the send, the welcome.js pattern: a
 * logged pair is never emailed again, and a failed send stays
 * eligible for a later sweep. Rides functions/scheduled-sweep.js
 * on the 5-minute tick; volume is capped per run. Never throws.
 */
const db = require('./db');
const mailer = require('./mailer');
const { quoteOrder, feeSplitForListing, formatCents } = require('./money');
const { eventEndAnchorMs, formatEventWhen } = require('./event-time');

const MAX_SENDS_PER_RUN = 25;

// The per-show register's slug -> show name map. interest-create.js
// owns the canonical list; kept in step by hand, like the DDL note
// in db.js.
const INTEREST_SHOWS = {
  'a-christmas-carol': 'A Christmas Carol',
  'elf-the-musical': 'Elf The Musical',
  'the-book-of-mormon': 'The Book of Mormon',
  'hadestown': 'Hadestown',
  'kodo': 'Kodo',
  'primus': 'Primus',
  'the-outsiders': 'The Outsiders',
};

function normalizeName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ');
}

function eventMatches(requestEvent, listingEvent) {
  const a = normalizeName(requestEvent);
  const b = normalizeName(listingEvent);
  if (!a || !b) return false;
  const shorter = a.length <= b.length ? a : b;
  if (shorter.length < 4) return false;
  return a.includes(b) || b.includes(a);
}

/**
 * The full eligibility test for one (request, listing) pair.
 * request: { event_name, qty?, max_budget_cents? }.
 */
function matchFits(request, listing, nowMs) {
  if (!eventMatches(request.event_name, listing.event_name)) return false;
  const qty = request.qty ? Number(request.qty) : null;
  if (qty && Number.isFinite(qty) && listing.qty < qty) return false;
  if (request.max_budget_cents) {
    const q = quoteOrder({
      priceCentsPerTicket: listing.price_cents,
      qty: qty || 1,
      firstTransaction: true,
      feeSplit: feeSplitForListing(listing),
      nowMs,
    });
    if (q.totalCents > Number(request.max_budget_cents)) return false;
  }
  return true;
}

function alertSubject(listing) {
  return `Tickets you asked about: ${listing.event_name}`;
}

function alertText(listing, request) {
  const qty = request.qty ? Number(request.qty) : null;
  return `Hi there,

You asked us to look for tickets to ${request.event_name}, and a listing that fits is live now:

${listing.event_name}
${formatEventWhen(listing)} · ${listing.venue} · ${listing.location}
${listing.seats} · ${listing.qty} ticket(s) at ${formatCents(listing.price_cents)} each (face value ${formatCents(listing.face_price_cents)})

See the listing: https://myplanschanged.com/listing/${listing.id}
Buy: https://myplanschanged.com/app/checkout.html?id=${listing.id}

Listings can go quickly, and we cannot hold these without a purchase. Your money stays held until the transfer checks out, and a buyer whose ticket proves invalid is refunded in full.${qty ? `\n\nYou asked for ${qty} ticket(s); this listing holds ${listing.qty}.` : ''}

If you no longer want us to look, reply to this email and say "close my request" and we will stop.

Regards,

Scott


Scott Bishop
Founder, MyPlansChanged.com
(978) 490-6650`;
}

async function alertBuyerMatches(actor = 'buyer-alerts') {
  const nowMs = Date.now();
  const out = { checked_at: db.now(), actor, sent_count: 0, sent: [] };
  let listings = [];
  let requests = [];
  try {
    listings = await db.all(
      `SELECT * FROM listings WHERE status = 'active' AND transfer_status = 'verified' ORDER BY event_date ASC`
    );
    const reqRows = await db.all(
      `SELECT * FROM buyer_requests WHERE status = 'open' ORDER BY created_at ASC`
    );
    requests = reqRows
      // Build 26 (2026-12-29): an authorized limit order is
      // worked by the limit-order sweep, which runs first on the
      // tick and logs its fills into this same table. Alerting
      // its buyer too would double-touch the same listing; if
      // the authorization lapses or a capture fails, the request
      // falls back to alerts on its own.
      .filter((r) => !(r.tier === 'limit' && r.auth_status === 'authorized'))
      .map((r) => ({
        key: `request:${r.id}`, email: r.email, event_name: r.event_name,
        qty: r.qty, max_budget_cents: r.max_budget_cents,
      }));
    const intRows = await db.all(
      `SELECT * FROM interests WHERE side = 'buy' ORDER BY created_at ASC`
    );
    for (const r of intRows) {
      const show = INTEREST_SHOWS[r.show_slug];
      if (!show || !r.email) continue;
      requests.push({ key: `interest:${r.id}`, email: r.email, event_name: show, qty: null, max_budget_cents: null });
    }
  } catch (err) {
    console.error('[buyer-alerts] source read failed:', err);
    return { ...out, error: String((err && err.message) || err) };
  }

  const live = listings.filter((l) => {
    const e = eventEndAnchorMs(l);
    return Number.isFinite(e) && e > nowMs;
  });

  for (const listing of live) {
    if (out.sent_count >= MAX_SENDS_PER_RUN) break;
    for (const request of requests) {
      if (out.sent_count >= MAX_SENDS_PER_RUN) break;
      if (!request.email) continue;
      let already = null;
      try {
        already = await db.get(
          'SELECT id FROM buyer_alerts WHERE request_key = ? AND listing_id = ?',
          request.key, listing.id
        );
      } catch (err) { console.error('[buyer-alerts] log read failed:', err); continue; }
      if (already) continue;
      if (!matchFits(request, listing, nowMs)) continue;
      let result;
      try {
        result = await mailer.sendMail({
          to: request.email,
          subject: alertSubject(listing),
          text: alertText(listing, request),
        });
      } catch (err) {
        console.error(`[buyer-alerts] send threw for ${request.key} / ${listing.id}:`, err);
        continue;
      }
      if (result && result.sent) {
        try {
          await db.run(
            'INSERT INTO buyer_alerts (id, request_key, listing_id, email, resend_id, sent_at) VALUES (?,?,?,?,?,?)',
            db.newId('bal'), request.key, listing.id, request.email, result.id || null, db.now()
          );
        } catch (err) {
          console.error(`[buyer-alerts] sent for ${request.key} / ${listing.id} but the log write failed:`, err);
        }
        out.sent_count += 1;
        out.sent.push({ request_key: request.key, listing_id: listing.id, email: request.email });
      }
    }
  }
  return out;
}

/** Build 22 (2026-12-29): the seller demand signal. Counts the
 *  registered wants matching an event name, from the same two
 *  sources the alerts read, computed live at call time. Only the
 *  count leaves this function. */
async function countDemandForEvent(eventName) {
  let count = 0;
  const requests = await db.all("SELECT event_name FROM buyer_requests WHERE status = 'open'");
  for (const r of requests) if (eventMatches(r.event_name, eventName)) count += 1;
  const interests = await db.all("SELECT show_slug FROM interests WHERE side = 'buy'");
  for (const row of interests) {
    const show = INTEREST_SHOWS[row.show_slug];
    if (show && eventMatches(show, eventName)) count += 1;
  }
  return count;
}

module.exports = { normalizeName, eventMatches, matchFits, alertSubject, alertText, alertBuyerMatches, countDemandForEvent, MAX_SENDS_PER_RUN };
