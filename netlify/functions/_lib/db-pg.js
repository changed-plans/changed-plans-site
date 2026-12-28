'use strict';
/**
 * db-pg.js — Postgres data layer for PRODUCTION (Neon — Scott's pick).
 *
 * Drop-in replacement for _lib/db.js with the same exported surface
 * ({ run, get, all, now, newId, audit }) plus init(). Two differences,
 * both forced by Postgres being a network database:
 *
 *   1. ASYNC: run/get/all return Promises. Every function handler is
 *      already `async`, so the production cutover is mechanical: swap
 *      this file in as db.js and add `await` at the db.* call sites
 *      (listed in DEPLOY.md). The local sqlite db.js stays synchronous.
 *
 *   2. TRANSPORT: no `pg` package (zero-dependency rule). This adapter
 *      speaks Neon's HTTPS SQL endpoint directly with Node's fetch —
 *      the same protocol the official @neondatabase/serverless driver
 *      uses: POST https://<host>/sql with the connection string in the
 *      Neon-Connection-String header and { query, params } as JSON.
 *      Point DATABASE_URL at the Neon pooled connection string.
 *
 * Placeholders: call sites write sqlite-style `?`; translate() rewrites
 * them to $1..$n in order. SQL dialect notes handled here or documented:
 *   - INSERT OR IGNORE (used by tools/seed.js) -> append
 *     "ON CONFLICT DO NOTHING" via translate() — seed is local-only
 *     tooling; production data is created through the API.
 *   - AUTOINCREMENT -> BIGSERIAL (audit_log.id, see DDL).
 *   - Booleans are stored as INTEGER 0/1 in both dialects by design
 *     (schema kept identical so rows mean the same thing everywhere).
 *
 * NOTHING here runs at require time and nothing connects until init()
 * or the first query — safe to keep in the tree while local dev uses
 * sqlite. No account is provisioned by this file; DATABASE_URL comes
 * from Scott at deploy time (see DEPLOY.md).
 */
const crypto = require('node:crypto');

const DATABASE_URL = process.env.DATABASE_URL || '';

/** Base HTTPS endpoint for the Neon SQL API, derived from DATABASE_URL. */
function neonSqlEndpoint(databaseUrl) {
  const u = new URL(databaseUrl);
  // The SQL-over-HTTP endpoint lives on the same host as the pooled
  // connection string (…-pooler.<region>.aws.neon.tech) at path /sql.
  return `${u.protocol}//${u.host}/sql`;
}

/** Rewrite sqlite `?` placeholders to Postgres $1..$n, in order. */
function translate(sql) {
  let n = 0;
  let out = sql.replace(/\?/g, () => `$${++n}`);
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(out)) {
    out = out.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO') + ' ON CONFLICT DO NOTHING';
  }
  return out;
}

async function query(sql, params = []) {
  if (!DATABASE_URL) throw new Error('DATABASE_URL is not set (Neon connection string required).');
  const res = await fetch(neonSqlEndpoint(DATABASE_URL), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'Neon-Connection-String': DATABASE_URL,
    },
    body: JSON.stringify({ query: translate(sql), params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Neon query failed (${res.status}): ${(data && data.message) || 'unknown error'}`);
  }
  // Neon returns rows as arrays + a fields list; normalize to objects.
  const fields = (data.fields || []).map((f) => f.name);
  const rows = (data.rows || []).map((r) => Object.fromEntries(r.map((v, i) => [fields[i], v])));
  return { rows, rowCount: data.rowCount != null ? data.rowCount : rows.length };
}

async function run(sql, ...params) {
  const r = await query(sql, params);
  return { changes: r.rowCount };
}
async function get(sql, ...params) {
  const r = await query(sql, params);
  return r.rows[0];
}
async function all(sql, ...params) {
  const r = await query(sql, params);
  return r.rows;
}

function now() { return new Date().toISOString(); }

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(9).toString('base64url')}`;
}

async function audit(entity, entityId, fromStatus, toStatus, actor, note) {
  await run(
    'INSERT INTO audit_log (entity, entity_id, from_status, to_status, actor, note, at) VALUES (?,?,?,?,?,?,?)',
    entity, entityId, fromStatus || null, toStatus, actor || null, note || null, now()
  );
}

/** The Postgres schema — column-for-column the sqlite schema in db.js,
 *  including the Phase 2 pricing columns, with Postgres types. */
const DDL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    display_name TEXT,
    role TEXT NOT NULL DEFAULT 'fan',
    first_transaction_completed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS magic_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS listings (
    id TEXT PRIMARY KEY,
    seller_id TEXT NOT NULL REFERENCES users(id),
    event_name TEXT NOT NULL,
    event_date TEXT NOT NULL,
    venue TEXT NOT NULL,
    location TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Concerts',
    seats TEXT NOT NULL,
    qty INTEGER NOT NULL,
    face_price_cents INTEGER NOT NULL CHECK (face_price_cents > 0),
    price_cents INTEGER NOT NULL CHECK (price_cents > 0),
    restrictions TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    transfer_status TEXT NOT NULL DEFAULT 'not_transferred',
    transfer_ref TEXT,
    initial_price_cents INTEGER,
    pocket_floor_cents INTEGER,
    endgame_floor_cents INTEGER,
    endgame_authorized INTEGER NOT NULL DEFAULT 0,
    price_drops_enabled INTEGER NOT NULL DEFAULT 0,
    endgame_window_hours INTEGER NOT NULL DEFAULT 12,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (price_cents <= face_price_cents)
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    listing_id TEXT NOT NULL REFERENCES listings(id),
    buyer_id TEXT NOT NULL REFERENCES users(id),
    seller_id TEXT NOT NULL REFERENCES users(id),
    qty INTEGER NOT NULL,
    face_total_cents INTEGER NOT NULL,
    price_total_cents INTEGER NOT NULL,
    buyer_fee_cents INTEGER NOT NULL,
    fee_waived INTEGER NOT NULL DEFAULT 0,
    total_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'reserved',
    reserved_until TEXT,
    held_since TEXT,
    stripe_checkout_session_id TEXT,
    stripe_payment_intent_id TEXT,
    refund_reason TEXT,
    refunded_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS transfers (
    id TEXT PRIMARY KEY,
    listing_id TEXT REFERENCES listings(id),
    order_id TEXT REFERENCES orders(id),
    direction TEXT NOT NULL,
    status TEXT NOT NULL,
    handled_by TEXT REFERENCES users(id),
    notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS payouts (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
    seller_id TEXT NOT NULL REFERENCES users(id),
    amount_cents INTEGER NOT NULL,
    method TEXT NOT NULL DEFAULT 'manual_bank',
    status TEXT NOT NULL DEFAULT 'pending',
    external_ref TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS disputes (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id),
    opened_by TEXT NOT NULL REFERENCES users(id),
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    assigned_to TEXT REFERENCES users(id),
    due_at TEXT NOT NULL,
    resolution TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    entity TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    from_status TEXT,
    to_status TEXT NOT NULL,
    actor TEXT,
    note TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_orders_status_reserved ON orders (status, reserved_until);
  CREATE INDEX IF NOT EXISTS idx_listings_status ON listings (status, transfer_status);
  -- Colorado build (2026-12-01): per-state rules keyed by the event's
  -- state, and the refund ledger for C.R.S. 6-1-718(2). ALTERs with
  -- IF NOT EXISTS are idempotent, so they are safe in this bootstrap
  -- on every cold start, on fresh and existing databases alike.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS event_state TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_trigger TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS refund_amount_cents INTEGER;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS first_display_total_cents INTEGER;
  ALTER TABLE payouts ADD COLUMN IF NOT EXISTS recovery_due_cents INTEGER;
  ALTER TABLE payouts ADD COLUMN IF NOT EXISTS recovery_status TEXT;
  -- DCPA consumer test (2026-12-01): directed share delivery for
  -- Colorado wallet venues, channel measurement, and the interest
  -- register from the per-show landing pages. Same idempotent pattern.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS delivery_method TEXT;
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS wallet_name TEXT;
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS wallet_account_email TEXT;
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS utm_source TEXT;
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS utm_medium TEXT;
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS utm_content TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_method TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_full_name TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_wallet_email TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS share_proof_ref TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS share_verified_at TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_source TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_medium TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_content TEXT;
  ALTER TABLE payouts ADD COLUMN IF NOT EXISTS hold_until TEXT;
  CREATE TABLE IF NOT EXISTS interests (
    id TEXT PRIMARY KEY,
    show_slug TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT,
    side TEXT NOT NULL DEFAULT 'buy',
    utm_source TEXT,
    utm_medium TEXT,
    utm_campaign TEXT,
    utm_content TEXT,
    created_at TEXT NOT NULL
  );
  -- Section 185E seller records (2026-12-13): the seller's postal
  -- address, collected at listing intake (required for a
  -- Massachusetts event, optional elsewhere), stored on the listing
  -- and snapshotted onto the order at checkout. Kept in step with
  -- _lib/db.js, where the dated block sits.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS seller_postal_address TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS seller_postal_address TEXT;
  -- Seller source channel (2026-12-13): how the seller heard about
  -- us, collected at listing intake (optional, never required) and
  -- stored on the listing for the desk. Kept in step with
  -- _lib/db.js, where the dated block sits.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS source_channel TEXT;
  -- New York obstructed view (2026-12-15): the seller's answer at
  -- intake to whether the house sold the seats as obstructed or
  -- limited view (1 yes, 0 no, NULL not answered), required for a
  -- New York listing under sections 25.13(3) and 25.30(4). Kept in
  -- step with _lib/db.js, where the dated block sits.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS obstructed_view INTEGER;
  -- Illinois fee bearer (2026-12-15): 'buyer' or 'seller', derived
  -- at intake from the fee split and stored beside it; it decides
  -- the Illinois price ceiling in _lib/state-rules.js. Kept in
  -- step with _lib/db.js, where the dated block sits.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS fee_bearer TEXT;
  -- Pricing guidance choice (2026-12-18, Phase 1): 'face',
  -- 'parity', or 'own_price', the basis the seller picked on the
  -- Sell form's illustrative calculator, stored on the listing.
  -- Kept in step with _lib/db.js, where the dated block sits.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS pricing_choice TEXT;
  -- Reviews (2026-12-16): public reviews of the exchange. A review
  -- is born 'pending' and is never public until the desk approves
  -- it. The desk can hide, edit, or delete any review.
  -- moderated_by carries the acting admin's name. Kept in step with
  -- _lib/db.js, where the dated block sits.
  CREATE TABLE IF NOT EXISTS reviews (
    id TEXT PRIMARY KEY,
    author_name TEXT NOT NULL,
    rating INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
    body TEXT NOT NULL,
    event_name TEXT,
    reviewer_role TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    moderated_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews (status, created_at);
  -- Text alert opt-in capture (2026-12-17): a seller's mobile
  -- number, collected on the Sell form, is stored ONLY with a
  -- consent timestamp beside it, and an opt-out timestamp, once
  -- set, wins over both. Capture only: no SMS sends yet.
  -- Kept in step with _lib/db.js.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_consent_at TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS sms_opt_out_at TEXT;
  -- Welcome letter (2026-12-25, Scott's approval): the timestamp of
  -- the one welcome email an account ever receives (see
  -- _lib/welcome.js). NULL means not sent yet. The automatic send
  -- fires from upsertUserByEmail in _lib/auth.js when an account is
  -- created. The accounts that predate it are covered by the
  -- one-time backfill in functions/admin-welcome-backfill.js, which
  -- sets the same marker. Same idempotent ALTER pattern. Kept in
  -- step with _lib/db.js.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_sent_at TEXT;
  -- Transfer chase (2026-12-27, Scott's approval): the timestamp of
  -- the one automatic reminder sent to a seller whose tickets have
  -- not arrived a few hours after the listing was created (see
  -- _lib/transfer-chase.js). NULL means not sent yet. The marker is
  -- written only after the mailer confirms the send, so a listing is
  -- never chased twice. Same idempotent ALTER pattern. Kept in step
  -- with _lib/db.js.
  ALTER TABLE listings ADD COLUMN IF NOT EXISTS transfer_chase_sent_at TEXT;
  -- Site activity (2026-12-27, Scott's approval): the nightly
  -- GoatCounter snapshots behind the Desk's Site activity section
  -- (see _lib/site-stats.js). site_stats_daily holds one row per
  -- day with that day's visit count, and site_stats_windows holds
  -- the trailing 7 and 30 day top pages and referrers as JSON text,
  -- replaced whole on each poll. The newest polled_at in
  -- site_stats_daily is the once-a-day gate for the poll. Kept in
  -- step with _lib/db.js.
  CREATE TABLE IF NOT EXISTS site_stats_daily (
    date TEXT PRIMARY KEY,
    visits INTEGER NOT NULL DEFAULT 0,
    polled_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS site_stats_windows (
    window_key TEXT PRIMARY KEY,
    top_pages TEXT NOT NULL DEFAULT '[]',
    top_refs TEXT NOT NULL DEFAULT '[]',
    polled_at TEXT NOT NULL
  );
`;

/** Run once at deploy/bootstrap: create the schema if absent. */
async function init() {
  // The Neon HTTP endpoint takes one statement per call.
  for (const stmt of DDL.split(';').map((s) => s.trim()).filter(Boolean)) {
    await query(stmt, []);
  }
}

module.exports = { run, get, all, now, newId, audit, init, translate, DDL };
