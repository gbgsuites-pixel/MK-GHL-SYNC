# Mary Kay Sync GHL app: build plan

Branch: `feat/ghl-app` in both repos. The live deployment (main) is not touched
until this branch is reviewed and merged.

Scope doc: https://claude.ai/artifact/DativiNviAoy3DJWNfKvNa

## What we are building

A private GHL Marketplace app, installed automatically by the Glam Boss Suite
SaaS plan. It adds a **Mary Kay Sync** custom menu page to each client
sub-account (history, errors, Sync Now, Mary Kay login form) and shows the
admin dashboard inside the GBG Design Company sub-account.

## Steps

| # | Step | Repo | Status |
|---|------|------|--------|
| 1 | Database tables: `ghl_app_installations`, `sync_queue` | backend | done |
| 2 | GHL sign-in: decrypt GHL user data (SSO), issue a short app session | backend | done |
| 3 | OAuth install: callback, install/uninstall webhooks, token storage and refresh; syncs use the app token when one exists | backend | done |
| 4 | Client API + Sync Now queue (one sync at a time, cooldown, survives restarts); nightly sync waits for a running manual sync | backend | done |
| 5 | Client page `/app` in the frontend: GHL sign-in, login form, status, history, errors, Sync Now | frontend | done (frontend feat/ghl-app) |
| 6 | Admin view inside GHL: same dashboard, signed in through GHL instead of the access key | frontend + backend | done |
| 7 | Create the app in the GHL developer portal, attach to the SaaS plan, set env vars | GHL + Render | needs GBG access |
| 8 | Test sub-account, pilot with 2 to 3 clients, then move the 31 clients | all | later |

## How the pieces fit

- **Install:** GHL calls `GET /ghl-app/oauth/callback?code=...` after an install
  and sends `INSTALL` / `UNINSTALL` events to `POST /ghl-app/webhooks`.
  Tokens are stored encrypted in `ghl_app_installations` (one row per location).
  An agency-level (bulk) install stores the company token and mints a location
  token for each location as its `INSTALL` event arrives.
- **Which account is this?** The page asks GHL for the user data
  (`REQUEST_USER_DATA` postMessage). GHL returns it encrypted with the app's
  shared secret. `POST /api/app/session` decrypts it, so the location ID cannot
  be faked by editing the address. The server returns an app session token
  (HMAC-signed, 2 hours). `view` is `admin` when the location is
  `ADMIN_LOCATION_ID`, otherwise `client`.
- **No Mary Kay login on file:** there is no `integration_clients` row for the
  location yet. The page shows the login form; `POST /api/app/credentials`
  checks the login with Mary Kay and the GHL fields, then creates the client.
- **Sync Now:** `POST /api/app/sync` adds a row to `sync_queue`. One worker runs
  queued syncs one at a time and waits while the nightly sync runs. A client can
  queue one sync per `SYNC_NOW_COOLDOWN_MINUTES` (default 60).
- **Tokens at sync time:** before each client syncs, the orchestrator swaps in a
  fresh app access token for that location when an installation exists. Clients
  without the app keep using their private integration token.

## Client API (app session required: `Authorization: Bearer <token>`)

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/app/session` | Body `{ encryptedData }`. Returns `{ token, view, locationId, expiresAt }` |
| GET | `/api/app/status` | Connection state, last sync, next nightly sync, queue position, cooldown |
| GET | `/api/app/history` | Last 30 syncs for this client |
| GET | `/api/app/errors` | Problems from the last sync: sync-level and per contact |
| POST | `/api/app/credentials` | Body `{ consultantNum, password }`. Checks and saves the Mary Kay login |
| POST | `/api/app/sync` | Queue a Sync Now (409 with `availableAt` during cooldown) |

## Environment variables (Render)

| Name | Purpose |
|---|---|
| `GHL_APP_CLIENT_ID`, `GHL_APP_CLIENT_SECRET` | OAuth app credentials from the GHL developer portal |
| `GHL_APP_SHARED_SECRET` | SSO shared secret (decrypts GHL user data) |
| `GHL_APP_REDIRECT_URI` | Must match the redirect URL set on the app |
| `GHL_WEBHOOK_PUBLIC_KEY` | Optional. Webhooks are checked with Ed25519 (X-GHL-Signature): the key is looked up by key ID from GHL, with GHL's published key built in. Set this only to add another key (PEM) |
| `ADMIN_LOCATION_ID` | GBG Design Company location ID: opens the admin view |
| `APP_SESSION_SECRET` | Signs app session tokens (falls back to a key derived from `CLIENT_SECRET_ENCRYPTION_KEY`) |
| `SYNC_NOW_COOLDOWN_MINUTES` | Sync Now limit per client (default 60) |
| `FRONTEND_ORIGINS` | Add the frontend origin that serves `/app` |

## Database

Run `migrations/VA-3380 - ghl_app.sql` in the Supabase SQL editor before
deploying this branch.
