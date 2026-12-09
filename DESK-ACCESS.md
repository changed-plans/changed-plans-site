# Desk access (added 2026-12-09)

Esum (the desk) creates listings on sellers' behalf, so the site accepts
one scoped desk credential that does not depend on anyone signing in.

- Callers send `Authorization: Bearer <DESK_TOKEN>` to the API.
- The token maps to one designated desk user, desk@myplanschanged.com,
  display name "Changed Plans Desk", role "fan", created on first use.
- ONLY two handlers consult this path: POST /api/listings and
  GET /api/auth/me. It is not a session.
- Admin handlers never look at it, and the desk user's fan role fails the
  admin role check anyway, so the token cannot reach any /api/admin/*
  endpoint. Transfer verification stays with a signed-in human admin.
- The raw token lives in two places only: the Netlify environment
  variable DESK_TOKEN (set by Scott in the Netlify dashboard, like every
  other production secret) and Muse's secure connector storage
  (connector custom.changed-plans-desk, bearer header placement, host
  myplanschanged.com). It is never committed to this repo.
- Server side, both the presented token and the env value are hashed
  with SHA-256 and the digests are compared in constant time
  (see netlify/functions/_lib/auth.js, deskUserFromEvent).
- DESK_TOKEN unset means the path is disabled. Env changes need a fresh
  deploy before functions see them.
- Rotation: Scott sets a new DESK_TOKEN value in Netlify, enters the
  same value in the Muse connector, and a redeploy activates it. The
  old value stops working at that deploy.
