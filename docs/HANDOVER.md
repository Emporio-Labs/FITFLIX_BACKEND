# FitFlix — technical handover

**Story:** US-QA-06 · **As of:** 2026-12-04 · **Production backend:** `main` @ 9924df2.

This is the starting point for whoever runs FitFlix next. It covers what runs where, how to
deploy it, what has to be configured, what runs on a timer, and what is still unmerged. Deeper
docs are linked inline. **No secret values are in this document**; they live in the server's
`.env` and in the Vercel and store consoles.

---

## 1. Architecture

```
 Member app (Flutter, iOS + Android)          FrontDesk (Next.js admin, Vercel)
            │  HTTPS + Socket.IO (wss)                    │  HTTPS + Socket.IO
            └──────────────────────┬──────────────────────┘
                                   ▼
                  api.fitflix.in — nginx (TLS, certbot) on EC2
                                   │ proxy → :3000
                                   ▼
             Backend API — Express 5 on Bun, one process (systemd)
             ├─ in-process schedulers (reminders, rooms, memberships, SLA)
             ├─ Socket.IO (chat, alerts, branch board, live presence)
             └─ MongoDB 7.0 replica set rs0 (same host, 127.0.0.1:27017, db "fitflix")
                                   │
     ┌──────────┬──────────┬───────┴──────┬───────────┬──────────┬───────────┐
     S3        ZegoCloud   FCM / Web Push  Razorpay    WhatsApp   ActiveX (BCA)
   (media,   (video,      (push)          (payments,  Cloud API  (body-comp
   reports)   recording)                   off now)   (leads)    ingest)
```

| Repo | GitHub | What it is |
|---|---|---|
| `hybrid_human_backend` | `Emporio-Labs/FITFLIX_BACKEND` | API. Express 5 + Mongoose 9 + Zod on **Bun**. See `CLAUDE.md`, `API_DOCS.md`, `docs/`. |
| `frontdesk-fitflix` | `Emporio-Labs/frontdesk-fitflix` | Staff console. Next.js, React Query, Tailwind. See its `CLAUDE.md`. |
| `USER-APP-FITFLIX` | `Emporio-Labs/USER-APP-FITFLIX` | Member app. Flutter, Riverpod, Zego UIKit. |

Key backend concepts:
- **Branches** are called *locations* in code (`Location`, `locationId`, `homeLocationId`).
  Production has two: **Sainikpuri** and **Kompally**. Staff list reads are scoped by
  `src/utils/branch-scope.ts`. See `docs/qa/FX-17-branch-scope.md` and the isolation findings in
  `docs/qa/FX-21-cross-branch-isolation.md`.
- **Accounts** live in three collections: `Admin` (desk and admins, global), `Trainer`, and `User`
  (members, plus nutritionists, sports scientists and doctors via `staffRole`). Tokens last up
  to 240 days by default (`JWT_EXPIRES_IN`; admins use `JWT_ADMIN_EXPIRES_IN`). Sessions can be
  revoked per user (`RevokedSession.minTokenVersion`).
- **Bookings:** group classes → `Bookings` + `ScheduledSession` (atomic seat counter). Experts →
  `UnifiedBooking` (nutritionist / trainer) and `ExpertAppointment` (sports scientist). Credits
  are pooled across memberships (`utils/credit.service.ts`, transactional, so it **needs the
  replica set**).
- **Chat** is in-house (`docs/CHAT_MODULE.md`, `docs/qa/QA-03-chat-access-control.md`).
  **Video** is ZegoCloud (`docs/qa/QA-02-video-diagnostics.md`).

## 2. Environments

| | Backend | FrontDesk | Member app |
|---|---|---|---|
| **Production** | AWS EC2 `FITFLIX_OFFICIAL_SERVER` (i-07b4e108d10a462f5, **t3.small**, ap-south-1), `https://api.fitflix.in`. No SSH: use **AWS SSM** (Session Manager / `send-command`). | Vercel auto-deploys `main`: projects `frontdesk-fitflix` (custom domain `desk.fitflix.in`) and `frontdesk-fitflix-new` | App Store (`com.fitflix.ios`) and Google Play. Over-the-air updates through Shorebird are proposed in app PR #114 (unmerged). |
| **Database** | MongoDB **7.0.40** on the same EC2 host, `127.0.0.1:27017`, replica set `rs0`, no auth (localhost-only). `MONGODB_URL` **must** end with `?replicaSet=rs0`, or transactions fail. | — | — |
| **Local dev** | `bun run dev` on :3000 with your own `.env` and a local Mongo replica set | `npm run dev` on :3001, `NEXT_PUBLIC_API_URL=http://localhost:3000` | `flutter run` |
| **Staging** | **None.** Test locally against a throwaway Mongo, never against production. | Vercel preview deployments per PR | TestFlight / internal testing track |

Server facts (read-only check, 2026-12-04): root disk 28 GB (22 % used); nginx site
`fitflix-backend`; TLS by certbot (`certbot.timer`); prod is on 9924df2.

## 3. Deploying

**Production runs `origin/main` only.** Never deploy a feature branch or hand-patched files.
Merging a PR doesn't deploy: the server has no CI/CD.

### Backend (EC2, over SSM)

```bash
# as ubuntu, in /home/ubuntu/app
cd /home/ubuntu/app
git status --porcelain                  # must be clean (validation-errors.log is always dirty; ignore it)
git log -1 --oneline                    # note the current sha for rollback
cp -a src /home/ubuntu/deploy-backup-$(date +%Y%m%d-%H%M%S)
git fetch origin && git log --oneline HEAD..origin/main   # check that only the intended commits are coming
git pull --ff-only origin main
~/.bun/bin/bun install                  # only if package.json / bun.lock changed
sudo systemctl restart fitflix-backend.service
journalctl -u fitflix-backend -n 50 --no-pager            # expect "MongoDB connected", "Server is running on port 3000"
```

Then run the read-only smoke test from any machine: `bun run smoke:prod` (must print *All 20 checks
passed*).

**Rollback:** `git reset --hard <previous sha>` as ubuntu, then restart the service. Find the
backup by its name (`cp -a` keeps old mtimes, so `ls -t` misleads).

The service unit is `/etc/systemd/system/fitflix-backend.service`: `User=ubuntu`,
`WorkingDirectory=/home/ubuntu/app`, `EnvironmentFile=/home/ubuntu/app/.env`,
`ExecStart=/home/ubuntu/.bun/bin/bun run index.ts`, `Restart=on-failure`. Logs go to
journald.

**Order across repos:** backend first, then FrontDesk (Vercel deploys on merge to `main`), then the
app. If you add a FrontDesk domain, add it to `CORS_ALLOWED_ORIGINS` in the server `.env` and
restart. Only `*.vercel.app` is allowed in code.

### FrontDesk

Merge to `main` and Vercel builds and deploys. `next build` ignores TypeScript errors, so run
`npx tsc --noEmit` before merging.

### Member app

Bump the version, `flutter build ipa` / `flutter build appbundle`, upload through App Store
Connect / Play Console. Backend changes the app depends on must be deployed first.

## 4. Configuration: environment variable names

Set in `/home/ubuntu/app/.env` on the server. **Names only.** Values are in the server file and
the provider consoles.

| Area | Variables |
|---|---|
| Core | `PORT`, `NODE_ENV`, `MONGODB_URL` (must include `replicaSet=rs0`), `BUSINESS_TIMEZONE`, `BACKEND_URL`, `CORS_ALLOWED_ORIGINS`, `CORS_DEBUG`, `ERROR_VERBOSE`, `JSON_BODY_LIMIT`, `SOCKET_IO_PATH`, `SUPPORT_PHONE` |
| Auth | `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_ADMIN_EXPIRES_IN`, `JWT_REFRESH_SECRET`, `JWT_REFRESH_EXPIRES_IN`, `JWT_STEP_UP_EXPIRES_IN`, `JWT_QR_EXPIRES_IN`, `JWT_ISSUER`, `JWT_AUDIENCE`, `PASSWORD_SALT_ROUNDS`, `LOGIN_MAX_ATTEMPTS`, `LOGIN_LOCKOUT_MINUTES` |
| Rate limits | `API_RATE_LIMIT_MAX/_WINDOW_MS`, `AUTH_RATE_LIMIT_MAX/_WINDOW_MS`, `CHAT_RATE_LIMIT_MAX/_WINDOW_MS`, `WORKOUT_RATE_LIMIT_MAX/_WINDOW_MS`, `PUBLIC_LEAD_RATE_LIMIT_MAX/_WINDOW_MS`, `UPLOAD_MAX_FILE_BYTES`, `UPLOAD_MAX_PER_WINDOW` |
| Storage (S3) | `AWS_REGION`, `AWS_S3_BUCKET`, `AWS_S3_PUBLIC_BASE_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `REPLAY_STORAGE_BASE_URL`, `EXERCISE_IMAGE_URL_TTL_SECONDS` |
| Video (ZegoCloud) | `ZEGO_APP_ID`, `ZEGO_SERVER_SECRET`, `ZEGO_RTC_API_BASE`, `SESSION_ROOM_LEAD_MINUTES`, `SESSION_ROOM_EXPIRY_MINUTES`, `SESSION_MEMBER_LEAD_MINUTES` |
| Push | `FCM_SERVICE_ACCOUNT_JSON`, `FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (Web Push is off until VAPID keys are set) |
| Payments | `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `WEBHOOK_SECRET` (online payments are currently off) |
| WhatsApp / leads | `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANG`, `FOUNDERS_WHATSAPP_TO`, `PUBLIC_LEAD_DEFAULT_SOURCE`, `LEAD_CAPTCHA_PROVIDER`, `LEAD_CAPTCHA_SECRET`, `LEAD_CAPTCHA_REQUIRED`, `LEAD_CAPTCHA_MIN_SCORE`, `LEAD_CAPTCHA_EXPECTED_ACTION` |
| Internal jobs | `REMINDER_TICK_SECRET` (guards `/internal/*`) |
| Body composition | `ACTIVEX_API_KEY`, `ACTIVEX_BASE_URL`, `ACTIVEX_INGEST_SECRET`, `ACTIVEX_BCA_LOOKBACK_DAYS` |
| Food database | `OFF_BASE_URL`, `OFF_SEARCH_BASE_URL`, `OFF_USER_AGENT`, `OFF_REQUEST_TIMEOUT_MS`, `OFF_BARCODE_CACHE_TTL_MS`, `OFF_SEARCH_CACHE_TTL_MS`, `OFF_SEARCH_PAGE_SIZE` |
| Analytics | `PRODUCT_ANALYTICS_API_KEY`, `PRODUCT_ANALYTICS_HOST_URL` |
| Bookings and memberships | `NUTRITIONIST_CANCEL_WINDOW_MINUTES`, `NUTRITIONIST_EXPIRY_GRACE_MINUTES`, `SPORTS_SCIENTIST_EXPIRY_GRACE_MINUTES`, `MEMBERSHIP_EXPIRY_DRY_RUN`, `WORKOUT_BACKFILL_WINDOW_DAYS` |
| Community | `COMMUNITY_PUBLIC_BASE_URL`, `COMMUNITY_RESTORE_WINDOW_DAYS`, `COMMUNITY_FEED_*`, `COMMUNITY_MAX_*`, `COMMUNITY_IMAGE_*`, `COMMUNITY_AVATAR_*`, `COMMUNITY_PROFILE_*`, `COMMUNITY_VIDEO_PRESIGN_TTL_SECONDS`, `COMMUNITY_PEOPLE_SEARCH_TRAINER_LEAD` |
| Founders presale | `PRESALE_APPLICATION_OPEN`, `PRESALE_BOOKING_URL`, `PRESALE_CAMPAIGN_DEADLINE`, `PRESALE_CONFIRMED_MEMBERS`, `PRESALE_FOUNDER_NAME`, `PRESALE_META_PIXEL_ID`, `PRESALE_NOTE`, `PRESALE_PUBLIC_ORIGIN` |
| Platform flag | `VERCEL` (set to `1` only on serverless; it disables the in-process schedulers) |

FrontDesk (Vercel): `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_DEBUG_AUTH`.
App: API base URL and Zego app id in its build config (`lib/config`).

## 5. Scheduled jobs

Everything runs **inside the API process** (`index.ts`). There is no crontab or systemd timer
for FitFlix on the server (checked 2026-12-04).

| Job | Interval | What it does |
|---|---|---|
| `startReminderPoller` → `processReminders` | 60 s | Fires due `ScheduledReminder`s (push), class-start reminders to instructors, sleep check-ins, **membership activate/expire**, nutritionist and sports-scientist booking expiry, video **room prepare / host self-heal / expire**, trainer no-show checks |
| `runHostNoShowSweep` | 5 min | 1-on-1 host no-show after 15 min: marks the session, restores the member's quota, raises an alert |
| `runCallbackEscalationSweep` | 60 s | FX-42 lead and callback SLA escalation alerts |

Internal endpoints (`POST /internal/*`, header secret `REMINDER_TICK_SECRET`). **Nothing calls
them in production** (no hits in nginx or journald logs):

| Endpoint | Needed? |
|---|---|
| `/internal/reminders/tick`, `/internal/sessions/lifecycle/tick` | No: the same work runs in-process (above) |
| `/internal/sessions/materialize/tick` | No: recurring sessions are generated when a class is created or edited, and on admin schedule reads |
| `/internal/leads/followup` | **Yes, it's missing.** `processLeadFollowups` (automated lead follow-up messages) never runs. Either schedule it (a cron on the host calling it with the secret every 15 min) or move it into the in-process loop. |
| `/internal/bca/ingest` | Pushed by ActiveX when a body-composition scan finishes (external caller) |

Because the schedulers are in-process, **don't run two API instances** without adding a leader
lock first. Every job would run twice, and Socket.IO also needs the Redis adapter.

## 6. Runbooks

- **Branch backfill:** `docs/runbooks/fx-02-branch-backfill.md`. Use it when old records have no
  branch (it ran on 2026-09-28 for Release 1). The steps are: `bun run check:missing-branch` (read-only, exits 1
  if any record has no branch) → back up with `mongodump` → prove the backup restores into
  `fitflix_restore_check` → rehearse `bun run backfill:branches` (dry run) on the copy →
  `bun run backfill:branches -- --apply` on production → re-check → clean up. **Run it before
  opening any new branch**, so no record is left without one.
- **Create an admin:** `bun run create:admin`.
- **Production smoke test:** `bun run smoke:prod` (GET-only, anonymous).
- **Read-only production data access:** `aws ssm start-session --document-name
  AWS-StartPortForwardingSession` to port 27017, then connect with `directConnection=true`, db `fitflix`.
- **Mongo replica set:** prod was converted from standalone to `rs0` on 2026-09-30.
  Pre-conversion backups are under `/home/ubuntu/mongo-backup-20260930-*`.

## 7. Tests

The backend has no CI. Run suites locally against a **throwaway** Mongo replica set. Every suite
refuses non-local URLs. Several suites start a server on port 3900, so don't run them in parallel.

```bash
TEST_MONGODB_URL="mongodb://127.0.0.1:27019/x?replicaSet=rs0" bun run test:cross-branch
… bun run test:chat-access | test:chat | test:concurrent-booking | test:branch-scope | …
```

Typecheck: `NODE_OPTIONS=--max-old-space-size=8192 node_modules/.bin/tsc --noEmit` (`npx tsc`
resolves to a stub package). Main carries pre-existing type errors, so compare against main's
baseline.

QA evidence for Phase 2 is in `docs/qa/`: FX-17, FX-21 (branch isolation), QA-02 (video), QA-03
(chat), load-test-results, UAT-CHECKLIST.

## 8. Open PRs and unmerged branches (2026-12-04)

### Backend: open PRs

| PR | Branch | Updated | Note |
|---|---|---|---|
| #158 | `feat/sensitive-post-detection` | 12-04 | Community: hold posts with sensitive words for review (in progress) |
| #157 | `feat/member-push-events` | 12-04 | Member push events (in progress) |
| #151 | `fix/sleep-roster-scope` | 11-17 | Scope staff access to member sleep data by roster |
| #142 | `feat/login-tracking` | 10-25 | Persist logins, admin login-events report (pairs with FrontDesk #88) |
| #130 | `load-manager` | 10-19 | Large (~30 conflicting files). Has booking/slot pagination (FX-26), `STAFF_RBAC_ENFORCE` branch enforcement, staff branch assignment. **Don't merge as is.** Cherry-pick pagination and the enforcement design. |
| #128 | `feat/dna-reports` | 10-13 | Front-desk DNA uploads and report list (pairs with app #101/#102) |
| #126 | `feat/ist-log-timestamps` | 09-30 | IST timestamps in logs |
| #37 | `view-class-details-api` | 07-01 | Stale, superseded |

Unmerged backend branches without a PR: `role-based` (11-19), `feat/kompally-founders-club-2026-10-25`,
`feature/member-excel-migration` (10-21), `clean-branch-shifts` (10-12), `admin-extended-privulages`
(10-08), `strict-brances-assignment` (10-07), **`no-double-bookings` (10-06; review it against the
double-booking findings in `docs/qa/load-test-results.md`)**, `hotfix/service-pause` (shipped
2026-09-30, superseded by main), `feat/fx-10-session-reminders-live-alerts` (09-26), `multi-branches`
(09-19), `feature/universal-slot-management` (08-26), `qr-fix` (08-15),
`39-feature-008---data-migration-backfill-backend`, `nihal's-chamnges`, and this QA branch
`qa/phase2-audits`.

### FrontDesk: open PRs

#88 `feat/login-activity` (Login Activity page, needs backend #142) · #81 `branch-iltred-pag` ·
#74 `workout-page-ewmodelling` · #73 `nutrition-and-client-updates`.

Other unmerged branches: `role-based`, `feature/member-excel-migration`, `fast-loader`,
`clean-branch-shifts`, `admin-extended-privilages`, `strict-branch-allocation`,
`front-desk-seperate-logins`, `Nutritionists-specific`, `attandance-scan`,
`feature/universal-slot-management`, `qr-fix`, `fitflix-logo`, and three July `*-feature-0xx`
branches. FrontDesk `main` was re-created from a snapshot in Sep 2026, so older branches share no
history with it. Compare them by content, not by commit count.

### Member app: open PRs

#114 `chore/shorebird` (OTA updates) · #102 `feat/dna-reports-sync` · #101 `feat/dna-reports`
(includes iOS 1.6.1 release commits) · #100 `fix/exercise-picker-import`.

Other unmerged branches: `bugs-u`, `feat/backend-driven-plans`, `thirumalesh-test`.

> The FrontDesk and app clones are configured to fetch only `main`. Before auditing branches run
> `git fetch --prune origin '+refs/heads/*:refs/remotes/origin/*'`, or use `gh api`.

## 9. Known risks to act on first

1. **Double-booking:** the nutritionist/trainer unique index can't be built (invalid partial
   filter), and a member's double-tap creates duplicate group-class bookings. The fix is in
   `docs/qa/load-test-results.md` §3.
2. **Cross-branch reads by id:** trainers, nutritionists and the desk can open any member's
   profile (with health data) in any branch by id. See FX-21.
3. **Unbounded lists:** `/bookings`, `/slots` and the member schedule feed return everything, so
   p95 reaches 4–13 s at modest load. Paginate them (§5 of the load-test report).
4. **Lead follow-ups never run** (no caller for `/internal/leads/followup`).
5. **Rate limits can be bypassed** with a forged `X-Forwarded-For`.
6. **Single t3.small with a co-located database, no staging, no CI.** Take regular `mongodump`
   backups off the box, and consider a staging copy before the next big release.
