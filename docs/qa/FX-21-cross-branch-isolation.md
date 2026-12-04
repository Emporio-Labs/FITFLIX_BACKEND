# FX-21 — Cross-branch isolation, proven by tests

**Story:** US-QA-01 · **Suite:** `bun run test:cross-branch` (`tests/cross-branch-isolation.test.ts`)
**Related:** [FX-17 branch scope](./FX-17-branch-scope.md) · `tests/branch-scope.test.ts`,
`tests/location-stamp.test.ts`, `tests/branch-backfill.test.ts`

> This page replaces the FX-21 page on `load-manager` (PR #130). That version described a
> `STAFF_RBAC_ENFORCE` flag, `staffContext.service.ts` and a `NOT_YOUR_BRANCH` write check. None
> of those are on `main`. This page describes what `main` actually does, as of 9924df2
> (2026-12-04).

Production now runs two branches (Sainikpuri and Kompally). The suite stands up two branches, A
and B, and checks every staff read from both sides through the real Express routers.

---

## What the suite checks

Each branch is seeded with a trainer, a front-desk user, a nutritionist, a member (with health
markers), and one slot, in-person class, booking, membership, invoice, lead, gym visit and
operational alert.

| # | Check | Kind | Result on main |
|---|---|---|---|
| 1 | An admin with no branch picked sees A **and** B on all 10 lists (this proves both branches are populated) | hard | ✅ |
| 2 | An admin who picks a branch (`X-Location-Id`) sees only that branch on bookings, memberships, invoices, leads, users, trainers, slots, gym visits, currently-in, admin classes and dashboard metrics. `?locationId=` wins over the header. | hard | ✅ both ways |
| 3a | **Front desk** (`frontdesk`, scoped by `User.homeLocationId`): memberships, invoices, leads, users, slots, gym visits, currently-in, dashboard metrics and branch board show only their own branch, even when they send `?locationId=<other>` **and** `X-Location-Id: <other>` | hard | ✅ both ways |
| 3b | **Nutritionist** (`User.staffRole`, scoped by `homeLocationId`): users and slots lists, with a forged branch | hard | ✅ |
| 3c | **Trainer** (scoped by `Trainer.locationId`): users, slots and leads lists, plain and forged. Bookings, memberships, invoices, gym visits, dashboard, trainer roster and admin classes are closed to trainers (403). `/trainers/me/members/:id` refuses another branch's member. | hard | ✅ |
| 3d | **Member**: can't open another member's booking or profile (403); the class list shows their home club's in-person classes and not the other branch's | hard | ✅ |
| — | Detail pages, aggregates and the write path (below) | probe | ⚠️ 29 leaks |

**Run result (local, 2026-12-04, main 9924df2): 106 checks passed, 0 failed, 29 leak findings.**

"Hard" checks fail the run. "Probe" checks print ⚠️ and add to the findings table. They don't
fail the run unless `ISOLATION_STRICT=1`. Turn that on once scoping is fixed, so the suite
becomes the release gate. `ISOLATION_REPORT=<file>` writes the findings as JSON.

---

## Findings: what is NOT branch-scoped on main

Each row was seen from both sides (A→B and B→A). Nothing here was fixed in this change.

### High: member health and personal data

| Endpoint | Caller | What leaks |
|---|---|---|
| `GET /users/:id` | trainer, nutritionist, front desk | Any member's full profile in any branch, **including health markers, health goals and medical-report metadata** |
| `GET /users/:id/onboarding-profile` | trainer | Any member's onboarding profile |

The lists are scoped, but anyone who has a member id (from a link, a chat or a log) can open the
record. Fix: in `getUserById` (and `/onboarding-profile`, `/bca-metrics`, `/phone-history`,
`/reports/:reportId/url`), compare `User.homeLocationId` with `resolveBranchScope(req)` and answer
404 when they differ.

### Medium: business data

| Endpoint | Caller | What leaks |
|---|---|---|
| `GET /memberships/:id` | front desk | Another branch's membership |
| `GET /invoices/:id`, `/invoices/:id/pdf` | front desk | Another branch's invoice and its PDF |
| `GET /leads/:id` | front desk, trainer with lead access | Another branch's lead |
| `GET /leads/stats` | front desk, trainer with lead access | Counts every branch's leads (no `$match` on branch) |
| `GET /leads/analytics?locationId=` | front desk | Uses whatever `?locationId=` is sent (`buildLocationFilter` on the raw query) |
| `GET /gym-visits/analytics` | front desk | Visit totals for every branch (no branch filter) |
| `GET /users/:id/phone-history` | front desk | Another branch's member's phone history |
| `GET /users/:id/bca-metrics` | nutritionist | Another branch's member's body composition |
| `GET /api/v1/alerts` | trainer | Another branch's alerts. The handler filters on `req.user.locationId`, which the JWT doesn't carry today. (A sibling change adds branch ids to the JWT; re-run this suite after it lands.) |

### Low

| Endpoint | Caller | Note |
|---|---|---|
| `GET /bookings/:id`, `/memberships/:id`, `/invoices/:id`, `/users/:id` | admin with a branch picked | Admins are global by design; the picker narrows lists only. Low risk, but see "Structural" below. |
| `GET /slots/:id` | front desk, nutritionist, trainer | Another branch's slot (times and capacity only) |
| `GET /leads/:id/activities` | front desk | Another branch's lead history |
| `GET /api/v1/classes`, `/api/v1/classes/:id` | trainer | Staff see the whole class catalogue |
| `GET /trainers/:id` | trainer | Another branch's trainer profile |
| `GET /slots` | member | Every branch's slots (members aren't held to their home club on this list) |
| `POST /leads { locationId }` | trainer | Creates a lead in another branch (201). Main has no check that a branch named on a write is the caller's own. |

### Structural findings (from reading the code)

1. **Front-desk staff are global.** Login only issues `admin`, `trainer`, `user` or a `User.staffRole`
   (`nutritionist`, `sports_scientist`, `doctor`). No login produces `frontdesk`, and `Admin`
   accounts have no branch. So in production every desk login is an `admin` and can read every
   branch. The branch picker in FrontDesk narrows lists, but nothing enforces it. Per-branch
   desk staff need either a branch on `Admin` or a real `frontdesk` login.
   The `frontdesk` scoping this suite proves only applies once such a login exists.
2. **No write-side branch check.** `resolveLocationId` validates that a branch exists and is
   active. It doesn't compare it with the caller's branch (see `POST /leads` above).
3. **Modules with no branch scoping at all** (no `branchFilter`/`resolveBranchScope` in their
   controllers): nutrition, nutritionist bookings, expert appointments and schedules, personal
   training, workout plans and workouts, chat, community, events, credits, notifications,
   recordings, progress photos, habits, goals, sleep, wearables, onboarding, therapies, services,
   settings, promotions (filters on an optional `?locationId=`), analytics (optional
   `?homeLocationId=`), operational-alert reports. Most are member-owned data reached through
   the member's own id, or company-wide catalogues. The staff views among them (nutrition plans
   and adherence, workout plans, PT sessions, expert appointments, alert reports) are **not**
   branch-scoped.
4. **Realtime branch rooms aren't checked.** `realtime.service.ts` puts any staff socket
   (admin, frontdesk, trainer, nutritionist, doctor) into `branch:<id>` for whatever `branchId`
   the client sends at connect time or in a `join_branch` event. Operational alerts
   (`operational_alert:new` / `:acknowledged` / `:resolved`, the full alert object) and
   branch-board refreshes go to those rooms. (Admins also get every alert through the
   `frontdesk` room, by design.) So a trainer
   at Sainikpuri can receive Kompally's live alerts. Fix: join only the branch from
   `resolveBranchScope` (or any branch, for an admin). This wasn't exercised by the HTTP suite.
5. **People lookup is cross-branch by design** (`GET /people/lookup`: "a member of one branch
   may be buying at another"). It's listed here so nobody mistakes it for a leak.

---

## Running it

Needs a throwaway local MongoDB; the suite refuses any other URL and drops its database at the
end. A replica set isn't required.

```bash
TEST_MONGODB_URL=mongodb://127.0.0.1:27019/isolation bun run test:cross-branch
# fail on any leak (use as the release gate once the fixes land):
ISOLATION_STRICT=1 TEST_MONGODB_URL=... bun run test:cross-branch
```

The suite sets its own `JWT_SECRET` if none is set, and raises the API rate limit for its own
process. It listens on an ephemeral port, so it can run next to other suites.

## Files

- `tests/cross-branch-isolation.test.ts`: the suite
- `package.json`: the `test:cross-branch` script
- `docs/qa/FX-21-cross-branch-isolation.md`: this page

---

## Update 2026-12-04 (release-final): all 29 findings closed

The suite now runs as the release gate: `ISOLATION_STRICT=1 TEST_MONGODB_URL=... bun run test:cross-branch`
→ **164 checks passed, 0 failed, 0 leak findings.**

| Finding | Fix |
|---|---|
| `/users/:id`, `/onboarding-profile`, `/bca-metrics`, `/phone-history`, `/reports/:reportId/url` | `branchGuard(User, "homeLocationId")` on the route (`src/middleware/branch-guard.middleware.ts`): staff of another branch get 404 |
| `/memberships/:id` (+ pause/resume), `/invoices/:id` (+ `/pdf`, `/status`), `/leads/:id` (+ patch, delete, convert, `/activities`), `/slots/:id`, `/trainers/:id` | same guard on the record's `locationId` |
| `/leads/stats` | `$match` on `branchFilter(req)` |
| `/leads/analytics?locationId=` | `branchFilter(req)` instead of the raw query (staff: own branch; admin: picked branch) |
| `/gym-visits/analytics` | `branchFilter(req)` in the match |
| `/api/v1/alerts` | staff branch from `resolveBranchScope` (was `req.user.locationId`, never set) |
| `POST /leads { locationId }` | `assertWritableBranch`: 403 `NOT_YOUR_BRANCH` for staff naming another branch; a staff lead with no branch lands in the caller's branch |
| `/api/v1/classes`, `/api/v1/classes/:id` (staff) | staff see online classes plus their own branch's in-person ones (the member rule) |
| `/slots` (member) | a member who names no club sees their home club's slots plus company-wide ones |
| Realtime branch rooms | `allowedBranchRoom`: staff sockets join only their own `branch:<id>` room (admins any); refused joins get `branch:join_refused` |
| Admin with a branch picked opening another branch's record | **by design** (people lookup, a member buying at another club). Now a hard check that it still works, not a leak. |

Rules (`canAccessBranchRecord`): admins and members pass (member handlers keep their ownership checks),
other staff only their own branch, records with no branch yet stay reachable (pre-backfill data).
Answers are 404, not 403, so a guessed id doesn't confirm a record exists elsewhere.

Unit tests for the helpers and the guard: `bun run test:branch-guard` (23 checks).
