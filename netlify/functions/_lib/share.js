'use strict';
/**
 * Build 6 (2026-12-29): the seller share block. One ready share
 * link to the listing's public page (Build 1) plus pre-written,
 * first-person share text the seller can paste into their own
 * networks and edit. Factual only: event, date, venue, seats,
 * price as listed, and the link. No fee line, ever.
 */
const { formatEventWhen } = require('./event-time');

const BASE = 'https://myplanschanged.com';

function money(cents) { return '$' + (Number(cents || 0) / 100).toFixed(2); }

function shareUrl(listing) { return `${BASE}/listing/${listing.id}`; }

function shareText(listing) {
  const when = formatEventWhen(listing) || '';
  const seats = [listing.section, listing.row_label ? 'Row ' + listing.row_label : '', listing.seat_numbers ? 'Seats ' + listing.seat_numbers : '']
    .filter(Boolean).join(', ');
  const qty = Number(listing.qty) > 1 ? `${listing.qty} tickets` : '1 ticket';
  return [
    `I have ${qty} to ${listing.event_name}${when ? ', ' + when : ''}${listing.venue ? ' at ' + listing.venue : ''} that I cannot use.`,
    `${seats ? seats + '. ' : ''}Listed at ${money(listing.price_cents)} each, face value or less.`,
    `They are here: ${shareUrl(listing)}`,
  ].join('\n');
}

module.exports = { shareUrl, shareText, money };
