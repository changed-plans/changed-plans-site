'use strict';
/**
 * partner-groups.js — the registry of partner group pilots (Track 2:
 * the face value ticket groups whose admins run the exchange as the
 * transaction layer under their rooms).
 *
 * There is no live group registry yet and deliberately no admin UI:
 * when a group pilot is signed, its entry is added HERE, by hand, the
 * same way the venue pilot switch is an entry in the shows registry.
 * This file is where an admin group's default would be set.
 *
 * What a group entry controls today: the group's default fee split
 * (see _lib/money.js FEE_SPLITS). A listing created under the group
 * (listings-create, body field `partner_group`) starts from the
 * group's split instead of the global standard; the seller's own
 * fee_split choice at listing time always overrides the group
 * default, because the split on a listing belongs to the seller.
 *
 * Entry shape:
 *   'group-slug': {
 *     name: 'Display Name of the Group',
 *     feeSplit: 'standard' | 'split' | 'seller_covers',
 *   }
 *
 * Ships empty: no group has signed yet, so no listing can be created
 * under a group until the first pilot is entered here.
 */
const { normalizeFeeSplit, DEFAULT_FEE_SPLIT } = require('./money');

const PARTNER_GROUPS = {
  // First pilot group goes here when it is signed, for example:
  // 'example-face-value-group': { name: 'Example Face Value Group', feeSplit: 'split' },
};

/** The configured partner group for a slug, or null. */
function partnerGroup(slug) {
  if (!slug || typeof slug !== 'string') return null;
  return PARTNER_GROUPS[slug.trim()] || null;
}

/**
 * The fee split a listing under this group starts from: the group's
 * configured default when the group exists and names a valid split,
 * otherwise null (the caller falls back to the global standard).
 */
function feeSplitDefaultForGroup(slug) {
  const g = partnerGroup(slug);
  if (!g) return null;
  return normalizeFeeSplit(g.feeSplit) || { ...DEFAULT_FEE_SPLIT };
}

module.exports = { PARTNER_GROUPS, partnerGroup, feeSplitDefaultForGroup };
