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

function mpcUtm() {
  try { return JSON.parse(sessionStorage.getItem('mpc_utm') || '{}'); } catch { return {}; }
}

function qs(name) { return new URLSearchParams(location.search).get(name); }

function el(id) { return document.getElementById(id); }

function showError(node, err) {
  node.innerHTML = `<p class="err">${err.message || err}</p>`;
}

/** Wire the sign-in form (present in the header of every app page). */
function wireSignin() {
  const form = el('signin-form');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = el('signin-out');
    out.textContent = 'Sending your link…';
    try {
      const data = await api('/api/auth/request-link', {
        method: 'POST',
        body: JSON.stringify({ email: el('signin-email').value }),
      });
      out.innerHTML = data.dev_link
        ? `Local dev link (in production this is emailed): <a href="${data.dev_link}">sign in</a>`
        : 'Check your email for a sign-in link.';
    } catch (err) { showError(out, err); }
  });
}

document.addEventListener('DOMContentLoaded', wireSignin);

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
