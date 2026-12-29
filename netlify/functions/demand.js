'use strict';
/**
 * GET /api/demand?event=<event name> — Build 22 (2026-12-29):
 * the seller demand signal. Returns ONLY a count: how many
 * registered wants match the event (the buyer-request register
 * behind Build 2 plus the per-show "tell me when seats list"
 * register), computed from the live want records at request
 * time. Names, contacts, and budgets never leave those tables;
 * this endpoint exposes the aggregate number and nothing else.
 */
const { ok, badRequest, serverError } = require('./_lib/http');
const { countDemandForEvent } = require('./_lib/buyer-alerts');

exports.handler = async (event) => {
  if (event.httpMethod !== 'GET') return badRequest('GET only.');
  const name = String((event.queryStringParameters || {}).event || '').trim();
  if (!name) return badRequest('An event name is required.');
  try {
    const count = await countDemandForEvent(name);
    return ok({ event: name, waiting: count });
  } catch (err) { return serverError(err); }
};
