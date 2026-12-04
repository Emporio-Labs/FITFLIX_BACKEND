# US-QA-02 — Manual 4G video latency test (run on real phones)

**Goal:** prove that joining a live session over mobile data takes **under 5 seconds** (FX-13.2),
and that video stays usable for a whole class on 4G.
**Who:** a tester with two phones and a coach account. **Time:** about 90 minutes.
**Where:** production app builds against production, in a real class booked for the test. The
test only uses normal app actions.

## 1. Set up

| Item | Detail |
|---|---|
| Phones | At least one **Android** and one **iPhone**. Ideally also a low-end Android (≤ 4 GB RAM). |
| SIMs | Two different carriers (for example Jio and Airtel), **4G only**. On Android: Settings → Mobile network → Preferred network type → 4G/LTE. On iPhone: Settings → Mobile Data → Voice & Data → 4G/LTE. **Wi-Fi off.** |
| Accounts | One member account per phone (booked into the test class), one coach/trainer account (host) on a laptop on stable Wi-Fi |
| Sessions | One **group class**, one **1-on-1** (nutritionist or PT), and one **livestream** if offered, each scheduled 30 min ahead |
| Logs | **Android:** a laptop with `adb`, phone in USB debugging, run `adb logcat -s flutter \| findstr "[zego]"` (Windows) or `grep "\[zego\]"`. **iPhone:** a Mac with Console.app, filter on `[zego]`. Without logs, use a stopwatch (see 3c). |
| Speed check | Run a speed test (e.g. fast.com) on each phone just before every round. Record down/up Mbps and ping. |

## 2. What the app logs

When the room login succeeds, the app prints:

```
[zego] room joined in 2380ms (target < 5000ms)
```

This is measured from opening the room screen to Zego's `Logined` state (`ZegoRoomPresence`).
Other lines worth noting: `[zego] stale room detected — clearing and re-joining once` and
`[zego] leaving stale room …`.

## 3. Test rounds

For each of **group class**, **1-on-1** and **livestream**, and for each phone and carrier:

**a. Cold join (×3).** Force-quit the app. Open it, go to the session, tap **Join** and start the
stopwatch. Record the `[zego] room joined in …ms` value (or the stopwatch at first remote video).
Leave and repeat 3 times.

**b. Warm join (×3).** Leave the session and rejoin from the same screen without killing the app.

**c. Stopwatch method (if there are no logs).** Time from tapping **Join** until you see the
coach's video. This includes video start-up, so it reads slightly higher than the logged value.

**d. Weak signal (×2).** Repeat a cold join with signal at 1–2 bars (stairwell, basement or lift
lobby). Note the bars.

**e. Network switch (×1).** During a class, turn Wi-Fi on and then off again. Note whether video
recovers on its own, and how long it takes.

**f. Stay for 15 minutes in the group class.** Every 5 minutes, note:
- whether the coach's video is smooth (1 = frozen, 5 = smooth)
- audio lag between the coach's mouth and the sound (none / slight / bad)
- whether the coach can see the member clearly (ask the coach)
- mobile data used: Android Settings → Network → Data usage → FitFlix; iPhone Settings →
  Mobile Data → FitFlix, before and after

**g. Host late (×1).** The member joins first. Check they see "waiting for host", then are let in
within about 10 s of the coach joining.

## 4. Record results

| Round | Session type | Phone / OS | Carrier | Signal (bars) | Down/Up Mbps, ping | Join ms (log) | Join s (stopwatch) | < 5 s? | Notes |
|---|---|---|---|---|---|---|---|---|---|
| a1 | Group | | | | | | | | |
| a2 | Group | | | | | | | | |
| a3 | Group | | | | | | | | |
| b1 | Group | | | | | | | | |
| … | | | | | | | | | |

15-minute stay:

| Phone | Smoothness at 5/10/15 min | Audio lag | Coach can see member? | Data used (MB / 15 min) |
|---|---|---|---|---|
| | | | | |

## 5. Pass criteria

- **≥ 90 % of joins under 5 s** on 4G with 3+ bars, and **no join over 10 s**.
- Weak-signal joins finish (no error screen). Over 5 s is acceptable but note it.
- Video recovers by itself within 10 s after a network switch.
- Smoothness ≥ 4 for the whole 15 minutes at 3+ bars.
- Record the data a group class uses. Expect about 1–1.5 GB per hour: the member's own 540p
  camera at about 1.2 Mbps up (≈ 540 MB/h), plus the coach's stream and any other tiles down.
  Flag anything above 2 GB per hour, and tell members in the app that a class uses roughly a
  gigabyte an hour.
- No stale-room error that needs more than the single automatic retry.

## 6. Hand back

Send the filled tables, the raw `[zego]` log lines and screenshots of any error screen to the
project lead. Record device model, OS version and app version (Profile → About) for each phone.
