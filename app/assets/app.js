'use strict';
/* Shared helpers for the app pages: API calls + the magic-link sign-in box. */

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function money(cents) { return '$' + (cents / 100).toFixed(2); }

/**
 * Channel measurement (consumer tests): capture utm_* parameters from
 * the landing URL into sessionStorage, so they survive the hop from a
 * show page or an ad click through sign-in to the listing or order that
 * the visit eventually produces. Pages pass mpcUtm() in their POST
 * bodies; the API stores the fields on the listing, order, or interest
 * row. First touch in the session wins: later in-site navigation does
 * not overwrite the channel that brought the visitor here.
 */
(function captureUtm() {
  try {
    if (sessionStorage.getItem('mpc_utm')) return;
    const p = new URLSearchParams(location.search);
    const utm = {};
    for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term']) {
      const v = p.get(k);
      if (v) utm[k] = v;
    }
    if (Object.keys(utm).length) sessionStorage.setItem('mpc_utm', JSON.stringify(utm));
  } catch { /* storage unavailable: measurement is best effort */ }
})();

/**
 * Referral capture (Build 18, 2026-12-29): a ?ref=<member id>
 * landing stores the code for the session, and the join forms
 * pass it to /api/auth/request-link, where a brand-new account
 * records its referrer. First touch wins, like the utm capture.
 */
(function captureRef() {
  try {
    if (sessionStorage.getItem('mpc_ref')) return;
    const v = new URLSearchParams(location.search).get('ref');
    if (v) sessionStorage.setItem('mpc_ref', v);
  } catch { /* storage unavailable: referral is best effort */ }
})();

function mpcRef() {
  try { return sessionStorage.getItem('mpc_ref') || null; } catch { return null; }
}

function mpcUtm() {
  try { return JSON.parse(sessionStorage.getItem('mpc_utm') || '{}'); } catch { return {}; }
}

function qs(name) { return new URLSearchParams(location.search).get(name); }

function el(id) { return document.getElementById(id); }

function showError(node, err) {
  node.innerHTML = `<p class="err">${err.message || err}</p>`;
}

/**
 * The shared sign in or join component (2026-12-13 funnel fix).
 * Every join form on the site posts to /api/auth/request-link; that
 * endpoint creates the account row on submit, so the one box both
 * signs in returning fans and joins new ones, and the copy says so.
 * Forms carry class "join-form", their email input class
 * "join-email", and a ".join-out" status element beside them.
 */
function wireJoinForm(form) {
  if (form.dataset.wired) return;
  form.dataset.wired = '1';
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = form.parentElement.querySelector('.join-out');
    if (out) out.textContent = 'Sending your link…';
    try {
      const data = await api('/api/auth/request-link', {
        method: 'POST',
        body: JSON.stringify({ email: form.querySelector('.join-email').value, ...(mpcRef() ? { ref: mpcRef() } : {}) }),
      });
      if (out) {
        out.innerHTML = data.dev_link
          ? `Local dev link (in production this is emailed): <a href="${data.dev_link}">sign in</a>`
          : 'Check your email for a sign-in link.';
      }
    } catch (err) { if (out) showError(out, err); }
  });
}

function wireJoinForms() {
  document.querySelectorAll('form.join-form').forEach(wireJoinForm);
}

document.addEventListener('DOMContentLoaded', wireJoinForms);

/**
 * Join cards (the page-top sign in or join box, and the buyer strip
 * on /app) swap to a signed-in state when /api/auth/me knows the
 * visitor, so a signed-in fan is never asked to join again.
 */
async function wireJoinCards() {
  const cards = document.querySelectorAll('.join-card');
  if (!cards.length) return;
  let user = null;
  try { user = (await api('/api/auth/me')).user; } catch { /* signed out or offline */ }
  if (!user) return;
  // Signed in: the card has nothing left to ask, so it goes away
  // entirely rather than narrating the signed-in state (Scott's
  // ruling, 2026-12-27: no "You are signed in" card).
  cards.forEach((card) => { card.remove(); });
}

document.addEventListener('DOMContentLoaded', wireJoinCards);

/**
 * Email carry-over: the homepage Sell and founding forms stash the
 * email a visitor just typed (localStorage "mpc_prefill_email"), and
 * a "?email=" parameter does the same job. Either one prefills the
 * join boxes here, so nobody retypes the address they just gave us.
 */
function prefillJoinEmails() {
  let email = '';
  try {
    email = new URLSearchParams(location.search).get('email')
      || localStorage.getItem('mpc_prefill_email') || '';
  } catch { /* storage unavailable */ }
  if (!email) return;
  document.querySelectorAll('.join-email').forEach((input) => {
    if (!input.value) input.value = email;
  });
}

document.addEventListener('DOMContentLoaded', prefillJoinEmails);

/**
 * Sell form draft persistence (2026-12-13 funnel fix). The sell page
 * saves its entries to localStorage as the seller types, so the
 * email-link round trip (leave for the inbox, click the link, come
 * back, possibly in a new tab) no longer costs the seller the form
 * they already filled in. Only known fields survive a round trip,
 * and only with the right types: the two helpers below are pure and
 * are covered by the funnel harness.
 */
const SELL_DRAFT_KEY = 'mpc_sell_draft_v1';
const SELL_DRAFT_FIELDS = [
  'f-event', 'f-date', 'f-venue', 'f-location', 'f-seats', 'f-qty',
  'f-face', 'f-price', 'f-state', 'f-restrictions',
  'f-address', 'f-obstructed', 'f-hear', 'f-delivery', 'f-wallet-email', 'f-ticket-email',
  'f-pocket', 'f-endgame', 'f-email',
];
const SELL_DRAFT_BOOLS = ['f-drops', 'f-payout-ack', 'f-endgame-auth', 'f-parity'];
const SELL_DRAFT_CHOICES = ['fee-split'];

function serializeSellDraft(values) {
  const out = {};
  if (!values) return '{}';
  for (const f of SELL_DRAFT_FIELDS) {
    if (typeof values[f] === 'string' && values[f]) out[f] = values[f];
  }
  for (const f of SELL_DRAFT_BOOLS) {
    if (values[f] === true) out[f] = true;
  }
  for (const f of SELL_DRAFT_CHOICES) {
    if (typeof values[f] === 'string' && values[f]) out[f] = values[f];
  }
  return JSON.stringify(out);
}

function parseSellDraft(json) {
  let raw = {};
  try { raw = JSON.parse(json || '{}'); } catch { return {}; }
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const f of SELL_DRAFT_FIELDS) {
    if (typeof raw[f] === 'string') out[f] = raw[f];
  }
  for (const f of SELL_DRAFT_BOOLS) {
    if (raw[f] === true) out[f] = true;
  }
  for (const f of SELL_DRAFT_CHOICES) {
    if (typeof raw[f] === 'string') out[f] = raw[f];
  }
  return out;
}

/**
 * The Demo entry (the barter window demo, /app/barter.html?demo=1)
 * sits hidden in the header of every app page, next to Desk, and is
 * revealed only when /api/auth/me says a fan is signed in. Scott's
 * ruling (2026-12-12): the demo stays behind the signed-in entry
 * until the patent filing is done and he says to publish the public
 * homepage button.
 */
async function revealDemoEntry() {
  const links = document.querySelectorAll('.demo-entry');
  if (!links.length) return;
  try {
    const { user } = await api('/api/auth/me');
    if (user) links.forEach((a) => { a.hidden = false; });
  } catch { /* signed out or offline: the entry stays hidden */ }
}

document.addEventListener('DOMContentLoaded', revealDemoEntry);
