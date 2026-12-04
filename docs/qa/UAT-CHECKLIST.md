# FitFlix Phase 2 — User Acceptance Test (UAT) checklist

**Story:** US-QA-05. **For:** the FitFlix team, to run and sign.
**Environment:** production (member app from the stores, FrontDesk at desk.fitflix.in /
frontdesk-fitflix.vercel.app, API api.fitflix.in), with **test accounts** at each branch
(Sainikpuri and Kompally). Use test members, not real ones, for anything that books, pays or posts.

Before starting, run the automated smoke test (anonymous, GET only) and attach its output:

```bash
bun run smoke:prod        # in the backend repo; must print "All 20 checks passed."
```

**How to fill this in:** tick **Pass** or **Fail** for each row. For a fail, write what happened
in *Notes* and attach a screenshot. A row marked **[2B]** must be done once at each branch.

---

## A. Member (Flutter app)

| # | Step | Expected | Pass | Fail | Notes |
|---|---|---|---|---|---|
| A1 | Install, sign up / sign in (the way members do today) | Account created, onboarding starts | ☐ | ☐ | |
| A2 | Onboarding: health markers → goals → consent → report upload → nutritionist booking | Each step saves; progress resumes after closing the app | ☐ | ☐ | |
| A3 | Home screen | Classes, promotions and notifications load in under 3 s on 4G | ☐ | ☐ | |
| A4 **[2B]** | Class list | Shows in-person classes at **my** branch, plus online and livestream classes; not the other branch's in-person classes | ☐ | ☐ | |
| A5 | Book a group class | Booked; credits go down by the class cost; booking shows in My Bookings | ☐ | ☐ | |
| A6 | Tap Book twice quickly on another class | Only **one** booking and one credit charge *(known issue: see load-test report, finding 2)* | ☐ | ☐ | |
| A7 | Cancel a booking inside the free-cancel window | Cancelled; credit refunded | ☐ | ☐ | |
| A8 | Join a live class at start time (4G) | Waiting screen until the coach starts, then video in under 5 s | ☐ | ☐ | |
| A9 | Book a nutritionist / sports-scientist consultation | Confirmation shown; appears for the expert | ☐ | ☐ | |
| A10 | 1-on-1 video call with the expert | Both sides see and hear each other | ☐ | ☐ | |
| A11 | Nutrition: view plan, tick meals, log water | Ticks stick after reopening; adherence updates | ☐ | ☐ | |
| A12 | Workouts: start assigned workout, log sets, finish | Session saved; shows in history | ☐ | ☐ | |
| A13 | Habits, sleep check-in, goals (target weight) | Saved and shown on progress screens | ☐ | ☐ | |
| A14 | Wearables: connect Health Connect / Apple Health, give consent | Steps/sleep appear; revoking consent stops sync | ☐ | ☐ | |
| A15 | Chat: message **my** trainer | Sent; trainer receives push + message | ☐ | ☐ | |
| A16 | Chat: try to message another trainer or member | Not offered / refused | ☐ | ☐ | |
| A17 | Community: post, like, comment, report a post | Works; reported post reaches moderation | ☐ | ☐ | |
| A18 **[2B]** | Gym check-in with QR at the desk | Visit recorded at the right branch | ☐ | ☐ | |
| A19 | Events: register for an event, open the digital pass | Pass shows ticket QR | ☐ | ☐ | |
| A20 | Notifications: class reminder, chat push | Arrive on time; tapping opens the right screen | ☐ | ☐ | |
| A21 | Membership screen | Plan, expiry and credits correct | ☐ | ☐ | |
| A22 | Delete account (test account only) | Account and data removed; can't log in | ☐ | ☐ | |

## B. Trainer (app and FrontDesk)

| # | Step | Expected | Pass | Fail | Notes |
|---|---|---|---|---|---|
| B1 | Log in as trainer | Lands on trainer home | ☐ | ☐ | |
| B2 | My Members | Shows only assigned members | ☐ | ☐ | |
| B3 | Build a workout plan (builder or Excel import), assign to a member | Member sees it in the app | ☐ | ☐ | |
| B4 | Export a plan to Excel | File downloads and opens | ☐ | ☐ | |
| B5 | Host a group class: start the session | Members waiting are let in; video and chat work | ☐ | ☐ | |
| B6 | End the session | Members are removed; attendance recorded | ☐ | ☐ | |
| B7 | Chat with an assigned member | Works; cannot start chats with other members | ☐ | ☐ | |
| B8 | Leads (only if an admin granted access) | Sees own branch's leads; can add a referral | ☐ | ☐ | |
| B9 **[2B]** | Member list / slots | Only own branch's members and slots | ☐ | ☐ | |
| B10 | Miss a 1-on-1 start by 15 min (test) | Desk gets a "trainer missing" alert; member's session quota restored | ☐ | ☐ | |

## C. Nutritionist

| # | Step | Expected | Pass | Fail | Notes |
|---|---|---|---|---|---|
| C1 | Log in as nutritionist | Sees bookings and clients | ☐ | ☐ | |
| C2 | Set weekly availability | Members see matching slots | ☐ | ☐ | |
| C3 | Accept / reschedule / cancel a booking | Member is notified; status updates on both sides | ☐ | ☐ | |
| C4 | Create a food and a meal-plan template; assign a plan to a client | Client sees plan in app | ☐ | ☐ | |
| C5 | Review a client's adherence and progress | Charts reflect the client's logs | ☐ | ☐ | |
| C6 | Clinical review of an onboarding report | Report opens (signed link); review saved | ☐ | ☐ | |
| C7 | Chat with a client | Works with own clients only | ☐ | ☐ | |

## D. Admin / Front desk (FrontDesk web)

| # | Step | Expected | Pass | Fail | Notes |
|---|---|---|---|---|---|
| D1 | Log in | Dashboard loads in under 3 s | ☐ | ☐ | |
| D2 **[2B]** | Branch switcher: pick each branch | Members, bookings, leads, invoices, visits and dashboard change to that branch only | ☐ | ☐ | |
| D3 | Branch board | Live numbers for each branch | ☐ | ☐ | |
| D4 | Leads board: add lead, move through stages, log a call, set follow-up | Saved; SLA alerts fire when overdue | ☐ | ☐ | |
| D5 | New sale: look up a person → choose plan → invoice → payment | Invoice and PDF created; membership starts on the right date; credits granted | ☐ | ☐ | |
| D6 | Member profile: onboarding progress, reports, appointments, workout plans | All sections load | ☐ | ☐ | |
| D7 | Amend a member's mobile number (step-up check) | Number changed; member's old sessions signed out; audit row written | ☐ | ☐ | |
| D8 | Memberships: pause, resume, grant credits | Dates and credits update; caps enforced for front desk | ☐ | ☐ | |
| D9 | Classes: create, schedule recurring sessions, publish, change capacity | Members see the schedule; capacity respected | ☐ | ☐ | |
| D10 | Slots and services (sauna, ice bath, etc.): create, pause a service | Bookable / not bookable as set | ☐ | ☐ | |
| D11 | Bookings list: filter, mark attendance, cancel | Updates reflected for the member | ☐ | ☐ | |
| D12 | Gym visits: check a member in and out; "currently in" | Correct branch; duration recorded | ☐ | ☐ | |
| D13 | Operational alerts: acknowledge and resolve | Sound plays; status syncs across desks | ☐ | ☐ | |
| D14 | Chat rules: change who may talk to whom; read a reported conversation | Rule applies immediately; report queue works | ☐ | ☐ | |
| D15 | Community moderation: hide/restore a post, act on a report | Member sees the outcome | ☐ | ☐ | |
| D16 | Events and promotions: create, publish, target a branch | Visible to the right members only | ☐ | ☐ | |
| D17 | Nutrition admin: foods, templates, plans, adherence | Works as in C4–C5 | ☐ | ☐ | |
| D18 | Reports / exports (alerts CSV, meal-plan export) | Files download and open | ☐ | ☐ | |
| D19 | Log out | Back to login; protected pages redirect to login | ☐ | ☐ | |

## E. Cross-cutting

| # | Check | Expected | Pass | Fail | Notes |
|---|---|---|---|---|---|
| E1 | Automated smoke test (`bun run smoke:prod`) | All 20 checks passed | ☐ | ☐ | |
| E2 | A Kompally staff account cannot see Sainikpuri members or bookings, and the reverse | Isolated *(see FX-21 findings: detail pages by id are not yet isolated)* | ☐ | ☐ | |
| E3 | Invalid / expired login | Clear message; no crash | ☐ | ☐ | |
| E4 | Phone in airplane mode, then back online | App recovers without restart | ☐ | ☐ | |

---

## Known issues accepted for this sign-off

List any failed row the client accepts for now, with the agreed fix date.

| Row | Issue | Agreed fix by |
|---|---|---|
| | | |

## Sign-off

| Role | Name | Signature | Date |
|---|---|---|---|
| Client (FitFlix) | | | |
| Delivery lead (Yugaas) | | | |
