# US-QA-04 — Load test results

**Run:** 2026-12-04, backend `main` 9924df2, **local only**. The API ran on `127.0.0.1:3000`
against a throwaway MongoDB 7.0.14 replica set on `127.0.0.1:27019`. **Production wasn't
load-tested.** The only production access was read-only (a `getIndexes()` and two counts, see §4).

**Machine:** AMD Ryzen 7 7840HS (8 cores / 16 threads), 14 GB RAM, Windows 11, Bun 1.3.11, with
the load generator on the same machine. Production is an EC2 **t3.small (2 vCPU, 2 GB)**, so expect
production numbers to be **2–4× slower** under the same load. Treat these as relative, not
absolute.

**Tooling:** the k6 scripts from `load-manager` (PR #130) are ported to main's routes in
`tests/load/*.js`. k6 couldn't be installed on this machine (the installer needs admin rights and
the elevation was cancelled), so the numbers below come from `tests/load/run-load.ts`, a Bun runner
that drives the **same scenarios** with the same ramping-VU model (each VU fetches the screen's
endpoints, then waits 1 s). Re-run with k6 where it's available. The commands are in
`tests/load/README.md`.

## 1. Data set (`bun run seed:loadtest`)

One branch, as a front desk sees it after about 6–12 months of use:

| Collection | Rows |
|---|---|
| members (users) / memberships | 300 / 300 |
| classes / scheduled sessions (2,000 past, 600 future) | 40 / 2,600 |
| slots (20 templates + 10,000 dated) | 10,020 |
| bookings | 20,000 |
| leads / invoices | 3,000 / 3,000 |
| gym visits (25 open) | 20,000 |

## 2. Results

Rate limits were raised for the run (`API_RATE_LIMIT_MAX=1000000`), because all traffic came from
one IP. See §5 for what the default limits do. Error rate was **0 %** in every scenario.

### Member app: 25 concurrent members, 20 s ramp, 60 s hold

| Screen | Endpoint | req/s | p50 | **p95** | p99 | Avg payload |
|---|---|---|---|---|---|---|
| Home | `GET /api/v1/classes` | 20.2 | 37 ms | **79 ms** | 91 ms | 35 KB |
| Home | `GET /promotions` | 20.2 | 29 ms | **69 ms** | 79 ms | <1 KB |
| Home | `GET /notifications` | 20.2 | 17 ms | **30 ms** | 44 ms | <1 KB |
| Class booking | `GET /api/v1/classes/schedule` | 4.2 | 2,970 ms | **4,468 ms** ❌ | 4,585 ms | **952 KB** |
| Class booking | `GET /api/v1/classes` (same run) | 4.2 | 1,235 ms | **2,537 ms** ❌ | 2,717 ms | 35 KB |

Home screen total: **60.7 req/s**, all p95 under 100 ms. Class booking managed only **8.5 req/s**.
The schedule feed saturates the server's event loop, and everything else slows down with it
(`/api/v1/classes` goes from 79 ms to 2.5 s).

### Front desk: 15 concurrent desk users (with `X-Location-Id`)

| Screen | Endpoint | req/s | p50 | **p95** | p99 | Avg payload |
|---|---|---|---|---|---|---|
| Dashboard | `GET /dashboard/metrics` | 4.6 | 249 ms | **446 ms** | 539 ms | <1 KB |
| Members | `GET /users?page=1&limit=20` | 4.6 | 437 ms | **771 ms** | 858 ms | 16 KB |
| Leads | `GET /leads` | 4.6 | 501 ms | **725 ms** | 980 ms | **2.0 MB** |
| Currently in | `GET /gym-visits/currently-in` | 4.6 | 136 ms | **410 ms** | 496 ms | 8 KB |
| Invoices | `GET /invoices` | 4.6 | 537 ms | **754 ms** | 845 ms | **1.8 MB** |
| Bookings | `GET /bookings` | 0.8 | 10,991 ms | **13,334 ms** ❌ | 13,852 ms | **14.1 MB** |
| Bookings | `GET /slots` | 0.8 | 4,577 ms | **7,011 ms** ❌ | 8,945 ms | **3.6 MB** |

Dashboard scenario total: 23 req/s. Bookings scenario total: **1.7 req/s**.

**Budget (FX-26, p95 < 500 ms):** member home ✅. Desk dashboard ⚠️ borderline (446–771 ms here,
so likely over 1 s on a t3.small). **Bookings list, slots and the class schedule fail by 10–25×.**

## 3. 50 concurrent bookings: double-booking check

`bun run test:concurrent-booking` (`tests/load/concurrent-booking.test.ts`) fires 50 truly
simultaneous requests through the real routers and then checks the database.

| # | Scenario | Responses | Database after | Verdict |
|---|---|---|---|---|
| A | 50 members book one group class with **10 seats** | 10×201, 40×409 | 10 bookings, 10 seats taken, 0 left, 10 credits spent | ✅ **No overbooking**. `allocateSeatAtomic` is a conditional `$inc`. |
| B | One member taps **Book** 10× at once on one class | 5×201, 5×402 | **5 bookings** for the same member and session, **5 credits** charged | ❌ **Double-booking.** The duplicate check is find-then-create, and `{user, sessionId}` isn't a unique index. It stopped at 5 only because the wallet ran out. |
| C | Member with 3 credits books 10 sessions at once | 3×201, 7×402 | 3 bookings, 0 credits, 3 seats held | ✅ Credits never go negative; refused bookings release their seat |
| D | 50 members book **the only nutritionist** at the same time | **50×201** | **50 active bookings for one nutritionist at one time** | ❌ **Double-booking.** The unique index the code relies on doesn't exist (next row). One at a time it works: a second request is queued unassigned. |
| E | 50 members book the only sports scientist at once | 50×201 | 0 assigned to the expert (requests queue until the expert accepts) | ✅ at creation. Accept-time conflicts weren't tested. |
| — | `UnifiedBooking` unique index `{expertId, bookingDate, startTime}` | — | **MongoDB refuses to build it**: `partialFilterExpression` uses `expertId: { $ne: null }`, and `$ne`/`$not` aren't allowed in partial indexes | ❌ Confirmed **absent in production** (§4) |

Run: 13 hard checks passed, 0 failed, 4 findings. Latency under the 50-request burst: p95 394 ms
(group class), 641 ms (nutritionist).

**Fixes (not made in this change):**
1. `UnifiedBooking` index: change the partial filter to
   `{ status: { $in: ["PENDING","CONFIRMED"] }, expertId: { $type: "objectId" } }`.
   `$type` is allowed in partial indexes. Then run `syncIndexes()` on prod (current data has 0
   duplicates, so the build will succeed). The nutritionist booking handlers already turn a
   duplicate-key error (11000) into a 409, so no other code change is needed.
2. Group-class double-tap: add a partial unique index on `bookings {user, sessionId}` for
   non-cancelled rows (a `status: { $in: [...] }` list of the active statuses), and turn E11000 into
   the existing 409 "already registered". Prod has 0 duplicate pairs today. Also disable the
   **Book** button while a request is in flight in the app.
3. Branch `origin/no-double-bookings` (2026-10-06, unmerged) may already cover part of this.
   Review it before writing a new fix.

## 4. Production read-only checks (SSM, 2026-12-04)

- MongoDB **7.0.40**. `unifiedbookings` indexes: `_id`, `userId`, `serviceCategory`,
  `serviceSubtype`, `expertId`, `bookingDate`, `status`, `zegoRoomId`, `userId+status`,
  `locationId+bookingDate+startTime`, `bookingDate+status`, `serviceCategory+serviceSubtype+status`.
  The **unique `expertId+bookingDate+startTime` index isn't there.**
- Existing duplicates: expert slots double-booked **0**; member/session duplicates **0**. Volume
  is still low (0 active expert bookings, 13 group bookings), so the risk grows with usage.
- Prod runs 9924df2 (= this run's base).

## 5. Slow queries, missing indexes and rate limits

The MongoDB profiler (`slowms: 50`) caught almost nothing. **The database isn't the bottleneck:**

| Query | Plan | Time |
|---|---|---|
| bookings `{locationId}` (the desk list) | IXSCAN `locationId_1`, 20,000 docs | 50 ms |
| users aggregate (members page) | IXSCAN `homeLocationId_1`, 300 docs, `$lookup`s before `$skip/$limit` | 193 ms avg |
| users aggregate, no branch picked | **COLLSCAN** (no filter) | 170 ms |
| leads, invoices, memberships, slots by branch | IXSCAN on `locationId` | < 50 ms |
| scheduled sessions (member feed) | IXSCAN `sessionDate_1_startTime_1`, 600 docs | < 50 ms |

The time goes into **Node**: populating 5 refs on 20,000 bookings, hydrating Mongoose documents,
filtering in memory and serializing 14 MB of JSON on a single thread. That blocks the event loop
for every other user.

| # | Problem | Fix |
|---|---|---|
| 1 | `GET /bookings` returns **every** booking of the branch, populated (14 MB at 20k) | Paginate (`?page&limit`, default 50) and filter by date range server-side, and move the `search` filter into the query. `load-manager` already has this (FX-26). Port it. |
| 2 | `GET /slots` returns every slot ever created (10k dated slots, 3.6 MB) | Default to today-forward plus recurring templates, with `?includePast=1` for the old behaviour (also in `load-manager`) |
| 3 | `GET /api/v1/classes/schedule` (member) returns **all future sessions of all branches**, populated with ~30 class fields, then filters by branch in memory (952 KB) | Default window of 14 days; add the member's branch to the query (`classId` → class `locationId`); project only the fields the app shows |
| 4 | `GET /leads`, `GET /invoices` return the whole branch (2.0 / 1.8 MB) | Paginate; the board needs only open leads |
| 5 | Members page `$lookup`s run before pagination | Move `$skip/$limit` before the lookups (sort on a `users` field) |
| 6 | No index for sorted booking lists | Add `bookings {locationId: 1, createdAt: -1}` with pagination |
| 7 | **Rate limiting keys on the first `X-Forwarded-For` value**, which the client controls | Use nginx's `$remote_addr` (`X-Real-IP`) or the **last** XFF hop, so a client can't get a fresh bucket per request by setting a header |
| 8 | `apiRateLimit` (120 req/min **per IP**) covers bookings, leads, visits, invoices, promotions, events and alerts. Members on a gym's Wi-Fi share one public IP. | Key per authenticated user, as `workoutRateLimit` and `chatRateLimit` already do |

## 6. How to re-run

```bash
# 1. throwaway Mongo (replica set) — never production
mongod --port 27019 --replSet rs0 --dbpath <tmp>   # then rs.initiate()
# 2. seed + tokens
MONGODB_URL="mongodb://127.0.0.1:27019/fitflix_loadtest?replicaSet=rs0" JWT_SECRET=local \
  LOADTEST_TOKENS_OUT=tokens.json bun run seed:loadtest
# 3. API on :3000 against that DB
PORT=3000 MONGODB_URL=... JWT_SECRET=local API_RATE_LIMIT_MAX=1000000 bun run index.ts
# 4a. Bun runner
BASE_URL=http://127.0.0.1:3000 TOKENS_FILE=tokens.json VUS=25 RAMP=20 HOLD=60 \
  SCENARIOS=member-home,class-booking bun run loadtest:run
# 4b. or k6
k6 run -e BASE_URL=http://127.0.0.1:3000 -e STAFF_TOKEN=... tests/load/frontdesk-bookings.js
# 5. concurrency / double-booking
TEST_MONGODB_URL="mongodb://127.0.0.1:27019/concurrency?replicaSet=rs0" bun run test:concurrent-booking
# 6. clean up
bun run seed:loadtest:down
```

On Windows use `127.0.0.1`, not `localhost`. `localhost` tries IPv6 first and adds about 200 ms
to every request.
