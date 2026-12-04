# FX-26 / US-QA-04 load tests (k6 + Bun runner)

> Ported from `load-manager` (PR #130) to main's routes. Results of the 2026-12-04 run:
> [`docs/qa/load-test-results.md`](../../docs/qa/load-test-results.md).

Measures the busiest member and staff screens under load and reports the
95th-percentile response time for each, so we can see they stay fast as members
and branches grow.

| Script | Screen (FX-26.1) | Endpoints | Token |
|---|---|---|---|
| `member-home.js` | Member home | `GET /api/v1/classes`, `GET /promotions`, `GET /notifications` | member |
| `class-booking.js` | Class booking | `GET /api/v1/classes/schedule`, `GET /api/v1/classes` | member |
| `frontdesk-bookings.js` | Front-desk bookings list | `GET /bookings`, `GET /slots` (both unpaginated on main) | staff (admin) |
| `frontdesk-dashboard.js` | Front-desk home | `GET /dashboard/metrics`, `/users?page=1&limit=20`, `/leads`, `/gym-visits/currently-in`, `/invoices` | staff (admin) |
| `run-load.ts` | All of the above, without k6 | same endpoints, ramping VUs | tokens file from the seeder |
| `concurrent-booking.test.ts` | 50 simultaneous bookings: no double-booking | `POST /bookings`, `/nutritionist/book`, `/onboarding/sports-scientist` | minted in-process |

## Prerequisites

- [k6](https://k6.io/docs/get-started/installation/) on the PATH (standalone
  binary — **not** an npm/bun dependency, so nothing to install in this repo).
- A JWT for a member and for a staff user on the **target environment**.
  Optionally a `LOCATION_ID` (a `Location._id`) to scope to one branch.

## Seeding a data set

Against a fresh/empty DB the p95 numbers are meaningless. Inflate a realistic
set — members, memberships, classes, past+future sessions, slots and ~20k
bookings — with the seeder (from the repo root):

```bash
bun run seed:loadtest            # wipe prior load-test data, then seed
bun run seed:loadtest -- --small # ~10x smaller, for a quick smoke
bun run seed:loadtest:down       # remove exactly the load-test data
```

It prints a staff + member JWT (signed the same way `/auth/login` signs them)
and a ready-to-run k6 command, so there is no separate token step. The seeder
tags everything (a `loadtest` Location, `@loadtest.local` accounts, `[LOADTEST]`
classes) and carries the **same production guard** as the harness, applied to
`MONGODB_URL` — so it can never seed the live DB. Tunable via `LOADTEST_*` env
vars (see `scripts/seed-loadtest.ts`).

## Running

> **FX-26.4 — never against production.** The scripts abort in `setup()` if
> `BASE_URL` looks like a production host, and require
> `LOAD_TEST_CONFIRM=prod-copy` for any non-local target. Point them at a
> **restored copy** of production (see below), localhost, or staging.

```bash
# Local dev server
k6 run -e BASE_URL=http://localhost:3000 -e MEMBER_TOKEN=<jwt> tests/load/member-home.js
k6 run -e BASE_URL=http://localhost:3000 -e MEMBER_TOKEN=<jwt> tests/load/class-booking.js
k6 run -e BASE_URL=http://localhost:3000 -e STAFF_TOKEN=<jwt>  tests/load/frontdesk-bookings.js

# Restored copy of production (a separate host/DB, NOT the live API)
k6 run \
  -e BASE_URL=https://staging-copy.internal \
  -e LOAD_TEST_CONFIRM=prod-copy \
  -e STAFF_TOKEN=<jwt> \
  -e LOCATION_ID=<branchId> \
  tests/load/frontdesk-bookings.js
```

### Tunables (`-e NAME=value`)

| Env | Default | Meaning |
|---|---|---|
| `BASE_URL` | — (required) | Target API base URL |
| `MEMBER_TOKEN` / `STAFF_TOKEN` | — | Bearer token for the scenario |
| `LOCATION_ID` | — | Sent as `X-Location-Id` (branch scope) |
| `VUS` | 25 (15 for frontdesk) | Peak virtual users |
| `RAMP` / `HOLD` | `30s` / `1m` | Ramp-up and steady-state durations |
| `P95_MS` | `500` | p95 budget per screen (threshold) |
| `PROD_HOSTS` | — | Extra comma-separated host substrings to treat as production |
| `LOAD_TEST_CONFIRM` | — | Must be `prod-copy` to run against a non-local host |

## Reading the result (FX-26.2)

Each endpoint has its own `Trend` metric, so k6's end-of-run summary prints the
p95 per screen, e.g.:

```
home_classes_ms...............: p(95)=180ms
home_promotions_ms............: p(95)=120ms
home_notifications_ms.........: p(95)=90ms
frontdesk_bookings_ms.........: p(95)=…
frontdesk_slots_ms............: p(95)=…
```

A `thresholds` block fails the run (non-zero exit) if any screen's p95 breaches
its budget, so this drops straight into CI against a prod copy. Export the full
report with `--summary-export result.json` (or `k6 run --out json=raw.json …`)
and attach it to the FX-26 ticket.

## Preparing a production copy

1. Restore the latest production DB snapshot into a **separate** MongoDB.
2. Deploy the API against that DB on a separate host (localhost, staging, or an
   isolated instance). Never reuse production credentials or URLs.
3. Mint tokens for a member and a staff user on that copy.
4. Run the scripts above. The guard still requires `LOAD_TEST_CONFIRM=prod-copy`
   for any non-local host, as a second pair of eyes on the target.

## Without k6: the Bun runner

```bash
LOADTEST_TOKENS_OUT=tokens.json bun run seed:loadtest      # also writes the tokens
BASE_URL=http://127.0.0.1:3000 TOKENS_FILE=tokens.json VUS=25 RAMP=20 HOLD=60   SCENARIOS=member-home,class-booking,frontdesk-dashboard,frontdesk-bookings   OUT=result.json bun run loadtest:run
```

It runs the same scenarios and the same production guard, and prints throughput, p50/p95/p99,
max, errors by status and average payload per endpoint.

## Double-booking check

```bash
TEST_MONGODB_URL="mongodb://127.0.0.1:27019/concurrency?replicaSet=rs0" bun run test:concurrent-booking
```

The rate limits key on the client IP. When everything comes from one machine, start the API with
`API_RATE_LIMIT_MAX=1000000`, or most requests will be answered 429.
