# US-QA-02 — Video diagnostics (ZegoCloud)

What the product already measures and self-heals for live video (1-on-1 calls, group classes,
livestreams), where that code lives, and what is still missing. The hands-on 4G test that a
person runs on real phones is in [QA-02-4g-latency-test-script.md](./QA-02-4g-latency-test-script.md).

Sources: backend `main` 9924df2, member app `USER-APP-FITFLIX` `main` 9f0e884 (2026-12-04).

## How a join works

1. The app asks `POST /api/v1/zego/sessions/:sessionId/token`. `resolveSessionAccess` decides
   whether this person may join now: booked, the window is open, the host is live (members
   only), not ended. If yes, it returns a Zego token **scoped to one room**, valid only until the
   join window closes, plus a separate `zimToken` for co-host signalling.
2. The app logs into the room through the Zego UIKit prebuilt widgets.
3. The host's client calls `POST …/host-presence` when it is really in the room. That stamps
   `hostLiveAt` (write-once) and opens the room to members.
4. On leaving, the app reports `POST …/attendance` with the minutes spent in the room.

## Diagnostics that exist

| # | Diagnostic | Where | What it does |
|---|---|---|---|
| 1 | **Join-time tracking** | App `lib/features/zego/zego_room_presence.dart` (`ZegoRoomPresence`) | Starts a clock when the room screen opens and stops it on the SDK's `Logined` room state. Logs `[zego] room joined in <ms>ms (target < 5000ms)`. `joinedWithinTargetBudget` compares against **`targetMobileDataJoinBudget = 5 s`** (FX-13.2: a join over 4G must finish in under 5 s). |
| 2 | **Data and time budget on the join path** | App `live_streaming_page.dart` (`_kSignalingPreLoginTimeout = 2.5 s`) | ZIM co-host signalling pre-login is capped at 2.5 s, so a slow 4G handshake can't push the livestream join past the 5 s budget. If it fails, the stream still plays and only co-host invites break. |
| 3 | **Bandwidth profile** | App `zego_style_helpers.dart` | Group-class members publish **540p (540×960) at about 1200 kbps**, double the SDK's 360p default, so the coach can judge form on a desktop. Zego traffic control adapts this down on a poor link. 1-on-1 nutritionist calls keep the SDK default (360p). |
| 4 | **Attendance only after a real join** | App `ZegoRoomPresence.stayDurationMinutes`; backend `recordSessionAttendance` | Attendance is reported only if the room login succeeded, measured from login, not from screen open. A member whose login failed can still retry (the Join button doesn't vanish). |
| 5 | **Host presence (fast path)** | Backend `POST /api/v1/zego/sessions/:id/host-presence` → `ScheduledSession.hostLiveAt` | The host's client reports from Zego's own `onJoinRoom`/`onLiveStart`, not from token issue, so a host who never joins doesn't open the room. It's write-once, so a host reconnect doesn't re-block members. |
| 6 | **Host presence (self-heal)** | Backend `verifyHostPresence` in `session-room-lifecycle.service.ts` | Each lifecycle tick asks Zego's server API (`DescribeUserList`, 1 req/s per room) who is in each READY room with no `hostLiveAt`, and stamps it if the host is there. This covers a host app that crashed before reporting. |
| 7 | **Stale-room recovery** | App `live_streaming_page.dart` (`_isStaleRoomError`: Zego errors **1002001 / 1002067**) | Before joining, the app leaves any room the UIKit singleton still holds. If the join still fails with a stale-room error, it drops the widget, fetches fresh credentials and re-joins **once** (no retry loop). |
| 8 | **Remote camera reconciliation** | App `remote_camera_state_reconciler.dart` | Repairs the "black tile" state after a host rejoin, camera toggle or reconnect. |
| 9 | **Room lifecycle** | Backend `prepareDueRooms` / `expireDueRooms` | READY at (start − lead time), then kick everyone and close at (end + grace). Gating is arithmetic, so a missed tick only leaves stale-looking state; it never lets a member in wrongly. |
| 10 | **Host no-show** | Backend `host-noshow.scheduler.ts` (every 5 min, in-process) + `checkTrainerNoShowSessions` (lifecycle tick) | A 1-on-1 whose host hasn't joined 15 min after start is marked no-show, the member's quota is restored, and admins get an operational alert (`trainer_missing`). |
| 11 | **Room-failed alert** | Backend `triggerSessionRoomFailedAlert` (FX-40.2) | Raises a critical `session_room_failed` operational alert to the desk. |
| 12 | **Tests** | Backend `feature-zego-token`, `feature-session-room-lifecycle`, `unit-session-room-lifecycle`, `feature-1-on-1-video-room`, `recording-lifecycle` | Token scoping, windows, lifecycle sweeps |

## Gaps (recommended next steps)

1. **Join time never leaves the phone.** `joinDuration` is only written with `debugPrint`, so
   there's no fleet-wide view of how many joins beat the 5 s budget. Cheap fix: add
   `joinDurationMs` to the existing `POST …/attendance` body (the app already sends
   `stayDurationMinutes` there), store it on the booking, and report p50/p95 per week.
2. **No in-call quality telemetry.** Zego's `onNetworkQuality` / `onPublisherQualityUpdate`
   (RTT, packet loss, bitrate) aren't recorded. Sampling them once a minute into the same report
   would show whether 540p holds on 4G in practice.
3. **Room lifecycle runs in-process.** The sweeps behind `POST /internal/sessions/lifecycle/tick`
   (rooms READY, host self-heal, expiry, no-show) also run every 60 s inside the API process
   through the reminder poller (`startReminderPoller` → `processReminders`). Production has no
   cron calling the internal endpoint (checked 2026-12-04), and doesn't need one for video.
   Because it's in-process, a second API instance would run every sweep twice. Add a leader
   lock before scaling out.
4. **Device benchmarks haven't been run.** Use the manual 4G script. Join time and video
   quality depend on the network and the phone, so a server-side test can't stand in for it.
