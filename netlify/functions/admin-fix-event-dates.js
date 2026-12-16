'use strict';
/**
 * ONE-OFF data correction (2026-12-15) — remove after use.
 *
 * Two live listings were created with a bare calendar date in
 * event_date, which every reader parsed as midnight UTC: buyers saw
 * the previous day (a buyer reported the Jan 10 Book of Mormon pair as
 * 1/9), and the sales-close and payout clocks were set to fire about a
 * day early. This endpoint stores the performances' true start
 * instants, verified from the sellers' own records:
 *
 *   lst_Ms2eT3QyoYzD  The Book of Mormon, Buell Theatre
 *     '2027-01-10' -> '2027-01-11T01:30:00.000Z'
 *     (Sun Jan 10, 2027, 6:30 PM MST, from the seller's DCPA Ticket
 *     Wallet screenshot, received 2026-12-15)
 *   lst_k3enB5Lu7GnV  Mannheim Steamroller, Buell Theatre
 *     '2026-12-18' -> '2026-12-19T02:00:00.000Z'
 *     (Fri Dec 18, 2026, 7:00 PM MST, from the seller's own listing,
 *     verified against the post on 2026-12-08)
 *
 * Admin-gated. Each update fires only while the row still carries the
 * expected bare date, so a second visit is a no-op that reports the
 * current values.
 */
const db = require('./_lib/db');
const { ok, forbidden, serverError } = require('./_lib/http');
const auth = require('./_lib/auth');

const FIXES = [
  { id: 'lst_Ms2eT3QyoYzD', from: '2027-01-10', to: '2027-01-11T01:30:00.000Z' },
  { id: 'lst_k3enB5Lu7GnV', from: '2026-12-18', to: '2026-12-19T02:00:00.000Z' },
];

exports.handler = async (event) => {
  try {
    const admin = await auth.adminUser(event);
    if (!admin) return forbidden('Admin only.');
    const actor = admin.display_name || admin.email;
    const results = [];
    for (const fix of FIXES) {
      const before = await db.get('SELECT id, event_name, event_date, status FROM listings WHERE id = ?', fix.id);
      if (!before) {
        results.push({ id: fix.id, found: false });
        continue;
      }
      let changed = false;
      if (before.event_date === fix.from) {
        await db.run('UPDATE listings SET event_date = ? WHERE id = ? AND event_date = ?', fix.to, fix.id, fix.from);
        await db.audit('listing', fix.id, fix.from, fix.to, actor,
          'One-off correction: bare calendar date replaced with the verified performance start instant.');
        changed = true;
      }
      const after = await db.get('SELECT event_date FROM listings WHERE id = ?', fix.id);
      results.push({
        id: fix.id,
        event_name: before.event_name,
        status: before.status,
        was: before.event_date,
        now: after.event_date,
        changed,
      });
    }
    return ok({ fixes: results });
  } catch (e) {
    return serverError(e);
  }
};
