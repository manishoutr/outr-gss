# OUTR GSS - Live Sports Scoring Platform

Live scores, fixtures, points tables and statistics for OUTR (CET Bhubaneswar) student sports tournaments. Built for the OUTR Games & Sports Secretary (GSS) office and used in production for the college's multi-sport tournaments.

**Live app:** https://bijaycup-live.bijaycup.workers.dev/live

## What it does

- **Public spectator PWA** (installable, offline-capable): live matches, match centre with ball-by-ball commentary, scorecards, points tables, fixtures, team pages, player profiles, QR code per match
- **Seven sports**: cricket (full ball-by-ball engine with DLS rain targets), football, basketball, volleyball, kabaddi, kho-kho, badminton
- **Scorer console** with role-based access: organizer-assigned scorers, per-match scorer lock, handover support
- **Admin console**: tournament and fixture management, bracket generation from pools/formats, roster eligibility, scorer approval/revocation, award polls (Player of the Match / tournament), incident log, backup and restore
- **Accounts**: student/staff spectator signup, email verification and password reset via email (Brevo), TOTP two-factor for staff, role-based permissions (student, teacher, scorer, manager, admin)
- **Realtime** score updates over WebSockets (Durable Objects), push notifications (Web Push / VAPID)
- **Tournament integrity**: audit log on all mutations, checkpoint/restore for live matches, automated rebuild verification, rate limiting

## Screenshots

Captured from the live deployment, showing the Bijay Cup 2026 cricket tournament on a phone. The app is a phone-first installable PWA, so it also renders in a fixed-width phone column on a desktop browser. The 2026 season is finished (the knockout final is in the scorecard shot), so the live card on the home screen is the last match left in progress in the app's data, not a game being played now.

| Live scores | Points table |
| --- | --- |
| ![Live scores](docs/screenshots/5-home-live.png) | ![Points table](docs/screenshots/6-points.png) |

| Results | Match scorecard |
| --- | --- |
| ![Results](docs/screenshots/7-results.png) | ![Scorecard](docs/screenshots/8-scorecard.png) |

## Stack

- **Cloudflare Workers** (single worker, no framework) + **Durable Objects** (per-tournament live room, WebSocket fan-out) + **D1 (SQLite)** for fixtures/teams/brackets + **Workers Assets** for the static PWA
- Vanilla JS frontend (no build step): `app/` is the canonical source, `deploy.sh` copies it to `public/` with a parity guard
- Email via Brevo API; push via Web Push (VAPID)

## Repo layout

- `src/worker.js` - the worker: routing, auth (Argon2 + TOTP), REST API, Durable Object (`MatchRoom`), scoring engine, email/push adapters
- `app/` - canonical frontend JS + unit tests (`*.test.js` / `*.test.mjs`, run by `deploy.sh` before any deploy)
- `public/` - static PWA (HTML/CSS, generated JS copies, manifest, logos, vendor libs)
- `migrations/` - D1 schema migrations
- `catalogue.txt` - full feature catalogue
- `wrangler.example.toml` - deployment config template (copy to `wrangler.toml` and fill in your own IDs/keys)

## Running

```sh
npm install
cp wrangler.example.toml wrangler.toml   # fill in account/database IDs + VAPID keys
wrangler secret put MAIL_API_KEY          # Brevo API key
wrangler secret put SCORER_TOKEN          # ops master token
./deploy.sh --staging                     # runs unit tests first, deploys to staging
```

Secrets (mail API key, TOTP seeds, password hashes) are never in this repo: mail and ops tokens are Cloudflare Worker secrets, and user credentials live hashed in D1.

`public/data/tournament.json` ships with fictional demo teams; real tournament data lives in D1 / Durable Object storage, not in the repo.
