# FX-17 — Branch scope for staff reads (how main does it)

**Story:** US-MB-07 / US-QA-01 · **Code:** `src/utils/branch-scope.ts`
**Tests:** `bun run test:branch-scope` (unit), `bun run test:cross-branch` (HTTP, two branches).
See [FX-21](./FX-21-cross-branch-isolation.md).

> The FX-17 page on `load-manager` (PR #130) describes a different design: a `STAFF_RBAC_ENFORCE`
> flag, `resolveStaffContext`, `staffGuard`, `branchIds`, a `NOT_YOUR_BRANCH` write check and
> `scripts/assign-staff-branches.ts`. **None of that is on main.** This page documents main as of
> 9924df2 (2026-12-04).

## The rule

`resolveBranchScope(req)` decides which branch a staff read is limited to.
`branchFilter(req, field)` turns that into a Mongo filter (`{}` when unscoped).

| Caller (JWT role after `normalizeRole`) | Branch they read | Can they change it? |
|---|---|---|
| `admin` (an Admin account; `ROLE_FRONT_DESK_STAFF` normalizes to `admin` too) | The branch they pick: `?locationId=` first, then the `X-Location-Id` header. Nothing picked, or `all`, means every branch. | Yes. Admins are global. |
| `trainer` | `Trainer.locationId` | No. What they send is ignored. |
| `frontdesk`, `nutritionist`, `sports_scientist`, `doctor` (a User with `staffRole`) | `User.homeLocationId` | No |
| `user` (member) | Whatever `?locationId=` they send; member reads keep their own home-club rules | n/a |
| Staff account with no branch on record | Unscoped (every branch), as before branches existed | n/a |

A malformed id throws `LocationError` → **400 `INVALID_LOCATION_ID`** (mapped in `app.ts`).

FrontDesk sends the header itself: `lib/api-client.ts` sets `X-Location-Id` from the branch
switcher on every request, so staff don't have to do anything.

## Where it is applied

Only these list handlers call `branchFilter` / `resolveBranchScope`:

| Module | Handler | Field |
|---|---|---|
| Bookings | `getAllBookings` | `locationId` |
| Classes (admin) | `getAllClassesForAdmin` | `locationId` (plus company-wide classes with no branch) |
| Dashboard | `getDashboardMetrics` | `locationId`, members by `homeLocationId` |
| Gym visits | `listVisits`, `listCurrentlyIn` | `locationId` |
| Invoices | `listInvoicesHandler` | `locationId` |
| Leads | `getAllLeads` | `locationId` |
| Memberships | `getAllMemberships` | `locationId` |
| Slots | `getAllSlots` | `locationId` |
| Trainers | `getAllTrainers` | `locationId` |
| Users | `getAllUsers` | `homeLocationId` |

`GET /dashboard/branch-board` has its own rule: an admin picks `?branchId=`, and `frontdesk` is held
to `homeLocationId`.

**Not applied:** detail reads (`GET /<resource>/:id`), aggregates (`/leads/stats`,
`/leads/analytics`, `/gym-visits/analytics`), operational alerts, and writes. FX-21 lists every
leak that follows from this.

## Known gaps (not fixed here)

1. **Detail reads aren't scoped.** Fix pattern: load the record, compare its branch field with
   `resolveBranchScope(req)`, and answer **404** (not 403) when they differ, so the caller can't
   tell the record exists.
2. **No write check.** `resolveLocationId` checks that a branch exists and is active, but not
   that it belongs to the caller. Add a helper that throws a 403 when a scoped caller names a
   branch other than their own, and call it wherever a write accepts `locationId`.
3. **Desk staff can't be scoped yet.** Every desk login is an Admin, and Admin has no branch.
4. **The scope is re-read from the database on every request.** The JWT carries no branch today,
   so a branch reassignment applies on the next request, and old tokens can't widen access.
   If branch ids are added to the JWT, keep re-reading from the database. Otherwise a
   240-day token would keep its old branch after a reassignment.

## Rollback

There is no flag. Scoping is plain code in the list handlers, so you roll it back by reverting
the commit.
