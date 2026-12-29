'use strict';
/**
 * welcome.js — the welcome letter every member gets exactly once
 * (Scott approved the text on 2026-12-25; canonical copy lives in the
 * goal workspace at files/welcome-email-2026-12-25.md — keep the two
 * in step, and never edit one without the other).
 *
 * The send is recorded on the account row itself
 * (users.welcome_sent_at, added to the DDL in _lib/db.js). The
 * marker is written ONLY after the mailer confirms the send, so:
 *   - a marked account is never sent the letter a second time, and
 *   - a failed send leaves the account eligible, to be retried by a
 *     later touch (the next upsert) or by the backfill below.
 *
 * Two callers, one path:
 *   - _lib/auth.js upsertUserByEmail — the automatic send, fired
 *     from the one place every account is born (a sign-in link
 *     request and a first listing both start there).
 *   - functions/admin-welcome-backfill.js — the one-time catch-up
 *     for accounts created before the automatic send existed.
 *
 * sendWelcomeOnce never throws: a mail problem must not break
 * sign-in, a listing, or the desk (mailer.sendMail never throws
 * either; the guards here also cover the marker write).
 */
const db = require('./db');
const mailer = require('./mailer');
const { FEE_LINE_REDATE_MS } = require('./money');

const SUBJECT = 'Welcome to myplanschanged.com';

// The welcome letter's dated offer carries the same wording as
// the public fee line (Scott's ruling, 2026-12-29): "free
// through February 2027" before the March 1, 2027 re-date
// boundary in money.js, "free through April 2027" from it. The
// clause never comes out on its own: May 1, 2027 is Scott's
// decision point (extend the date or take it off), and the
// waiver runs until that decision is executed in code.
const FEE_SENTENCE = Date.now() < FEE_LINE_REDATE_MS
  ? 'The only extra cost is a 14% buyer fee, and your first transaction is free through February 2027.'
  : 'The only extra cost is a 14% buyer fee, and your first transaction is free through April 2027.';

const TEXT = `Hi there,

My name is Scott Bishop, founder of myplanschanged.com. Thanks for joining us.

I started this exchange after my wife and I got stuck with tickets we could not use and could not move. It exists for that exact moment: your plans change, and the ticket should not have to go to waste. Here, fans pass tickets to other fans at face value or less, never above. ${FEE_SENTENCE}

Two ways in, whenever either fits:

If you are looking for tickets, tell us what you want on the site and we will watch for it. You can also see what other fans are looking for, and what is listed now, at myplanschanged.com.

If you hold tickets you cannot use, list them with us. Nothing goes on sale until your tickets are transferred in and verified, and a buyer's money stays held until the transfer checks out, so a sale with us never depends on trusting a stranger.

That is the whole idea. If a night out ever lands on your calendar and then falls off it, we are here.

Regards,

Scott


Scott Bishop
Founder, myplanschanged.com
(978) 490-6650`;

/**
 * Send the welcome letter to a user who has not received it yet and
 * record the send on their row. Returns the mailer result, or a
 * { sent: false, skipped: true } shape when there is nothing to do.
 */
async function sendWelcomeOnce(user) {
  if (!user || !user.id || !user.email) {
    return { sent: false, skipped: true, error: 'a user row with an email is required.' };
  }
  if (user.welcome_sent_at) {
    return { sent: false, skipped: true, error: 'welcome already sent.' };
  }
  let result;
  try {
    result = await mailer.sendMail({ to: user.email, subject: SUBJECT, text: TEXT });
  } catch (err) {
    console.error('[welcome] send threw:', err);
    return { sent: false, error: String((err && err.message) || err) };
  }
  if (result && result.sent) {
    const at = db.now();
    try {
      await db.run('UPDATE users SET welcome_sent_at = ? WHERE id = ?', at, user.id);
      user.welcome_sent_at = at;
    } catch (err) {
      // The letter went out but the marker did not land: log it
      // loudly. A later touch could re-send to this one account;
      // that is the lesser failure next to losing the letter.
      console.error(`[welcome] sent to ${user.email} but the marker write failed:`, err);
    }
  }
  return result || { sent: false, error: 'mailer returned no result.' };
}

module.exports = { SUBJECT, TEXT, sendWelcomeOnce };
