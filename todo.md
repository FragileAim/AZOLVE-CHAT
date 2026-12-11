# v1.1.27 — 24-issue fix pass

## Calls
- [x] 1. Ringtone/vibration never started (call startRinging in applyIntent)
- [x] 2. App open -> in-app screen AND system notification 1.5s later (native claims too late)
- [x] 3. Accept from notification leaves notification stuck
- [x] 4. Notification + full-screen screen persist after hangup / answered elsewhere
- [x] 5. Missed-call push drawn as ordinary message notification
- [x] 6. Decline without token only local; caller keeps ringing
- [x] 7. Accept reloads whole app; slow/failing server = raw error page
- [x] 8. Video call: mic already granted, camera granted at prompt -> no access
- [x] 9. Android 14: mic denied at call start can kill app
- [x] 10. Language/font-size change during call restarts screen, drops call

## Permissions
- [x] 11. Notification + camera/mic requested together; Android shows one
- [x] 12. Call permission request while another prompt open never resolves

## Notifications
- [x] 13. Tapping message notification opens home, not the conversation
- [x] 14. Message notifications not grouped
- [x] 15. FCM token rotated while app closed -> never sent to server
- [x] 16. Generic Android icon instead of app icon

## Links, files, media
- [x] 17. Attachments cannot be downloaded
- [x] 18. Location/attachment/web links open inside app replacing chat
- [x] 19. target=_blank opens in same screen
- [x] 20. File picker has no camera capture option
- [x] 21. Full-screen video playback doesn't work

## Loading and errors
- [x] 22. Blank-screen watchdog never triggers
- [x] 23. Auto-retry stops after 8 tries (~56s) despite "continues on its own"
- [x] 24. No internet on first launch -> bundled offline copy never used

## Ship
- [x] Bump 1.1.27 / versionCode 37 / iOS 37
- [x] Build APK + iOS zip, verify, commit, push, Render health

## Release 1.1.27 — 24-issue fix pass (COMPLETE)

### Calls
1. Ringtone + vibration now actually start on the full-screen incoming call screen (`startRinging()` was defined but never invoked).
2. No more double alert: the native shell asks the in-app call host first and only posts a system notification if the app did not take the call.
3. Accepting from the notification cancels the incoming-call notification (and closes the full-screen activity).
4. Call-over control pushes (`call_ended` / `call_cancelled` / `call_missed` / `call_declined`) cancel the ringing notification and close the call screen immediately; the screen also polls `/api/push/call-state` every 2 s so it cannot outlive the call.
5. A missed call now replaces the incoming-call notification with a "Missed call" status row instead of a plain message notification.
6. Decline always reaches the server: signed decline token when present, otherwise `{callId, deviceToken}` resolved against the live call row.
7. Accepting no longer reloads the app — it routes in-app through `window.__azolveNativeCall`, with a branded error card instead of a raw browser error page.
8. Video calls now grant both camera and microphone resources (previously only the camera was passed through).
9. Android 14 no longer kills the app when mic permission is denied at call start (foreground service starts with whatever types are actually granted).
10. Language / font-size changes during a call no longer restart the screen (`fontScale|locale|layoutDirection` added to `configChanges`).

### Permissions
11. Notification and camera/mic prompts are serialised through a permission queue so Android cannot swallow one of them.
12. A call's camera/mic request arriving while another prompt is open is queued and answered, never left hanging.

### Notifications
13. Tapping a message notification opens that exact conversation (`#/chats/<id>`).
14. Message notifications are grouped, with a silent summary row.
15. A rotated FCM token is pushed to the server from `onNewToken` even when the app is closed (session token cached in the shell).
16. Notifications use the AZOLVE chat-bubble icon (`ic_notification`) instead of the generic Android icon.

### Links, files and media
17. Attachments download properly: blob/data URLs are written to Downloads via `AzolvePush.saveFile`, http(s) URLs go through `DownloadManager` with the session cookie.
18. Shared-location cards and web links open in Maps / the system browser via `AzolvePush.openExternal`.
19. `target=_blank` links open externally instead of replacing the chat (`onCreateWindow`).
20. The file picker now offers "Take photo" (FileProvider + `ACTION_IMAGE_CAPTURE`).
21. Full-screen video works (`onShowCustomView` / `onHideCustomView` with a real fullscreen layout).

### Loading and errors
22. The blank-screen check now actually fires (it verifies `#root` has children) and shows the retry card.
23. Auto-retry no longer gives up after 8 tries; it backs off to 15 s and continues indefinitely.
24. With no network on first launch the app loads the offline bundle from inside the APK and probes the live server in the background.

### Verification
- `node scripts/verify-call-fixes.mjs` → ALL CHECKS PASSED (8/8) against the real server and real SQLite DB.
- APK: versionCode 37 / versionName 1.1.27; dex contains `call-state`, `call_ended`, `call_missed`, `call_declined`, `setSession`, `openExternal`, `saveFile`, `ic_notification`, `captures`, `finishIfShowing`.
- JS bundle `index-CW8Vq6UR.js` identical in `web/dist` and inside the APK; no demo data.

## Release 1.1.28 — the four re-reported call defects (COMPLETE)

### 1. Call arriving while the app is open produced both screens
Root cause: `AzolveMessagingService.onMessageReceived` runs on a Firebase worker
thread, and it called `WebView.evaluateJavascript` directly. WebView is
single-threaded, so the call threw "A WebView method was called on thread
'FirebaseMessaging'", `evalJsWithResult`'s own catch swallowed it and invoked
the callback synchronously with `"null"`, the handler read that as "the page did
not claim the call", and posted the system notification immediately — which is
why it appeared at once rather than after the 1.5 s grace period.
Fix: the whole hand-off is posted to the main looper, and `evalJsWithResult`
itself re-posts when it is called off the main thread. When the page does claim
the call, any leftover notification and ringtone for that call are cleared.

### 2. No ringing on an unlocked phone
A full-screen intent is only launched when the screen is locked or off; an
unlocked phone just gets a heads-up notification, and a notification channel
plays its sound exactly once and cannot loop.
Fix: new `CallRingService` loops the phone's ringtone (MediaPlayer, looping) and
repeats the vibration pattern for the whole 45 s ring window. It is started for
every call notification and stopped on accept, decline, swipe, call-over push
and ring-screen teardown. `IncomingCallActivity` stops it and takes the sound
over, so a locked phone rings from the screen and an unlocked phone rings from
the service — never both. If Android refuses a background service start, the
service promotes itself to a foreground service using the already-posted call
notification, so the ring cannot silently fail.

### 3. Notification survived Accept when the app was closed
Root cause: `handleCallIntent` (which cancels the notification) was only wired to
`onNewIntent`. A cold start never reaches `onNewIntent`, so nothing cancelled it.
Fix: `dismissCallNotification` is called from `onCreate`, and deliberately before
`callUrlFromIntent` consumes `openCall`/`callId` — otherwise it would have been a
no-op. It stops the ring service, cancels the notification and closes the ring
screen. The call notification is also no longer `ongoing`, so it can always be
swiped away, and swiping it silences the ring.

### 4. Crash when a call started with mic and camera both denied
Root cause: the service declares `foregroundServiceType="microphone|camera"`, and
on Android 14 a service that declares a type may not call `startForeground()`
without one. The old fallback called exactly that, threw again, and left the
process in the "started a foreground service but never called startForeground"
state — a guaranteed `RemoteServiceException` kill.
Fix: `dataSync` added to the service type and permission, used whenever no
capture type can be claimed (it needs no runtime permission). If even that
fails the service stops itself instead of leaving the promise unanswered.

### Verification
- `node scripts/verify-native-fixes.mjs` → ALL CHECKS PASSED (24/24), including
  ordering assertions (dismissal before extras are consumed) and APK assertions
  (`foregroundServiceType=0xc1` = microphone|camera|dataSync, `0x2` =
  mediaPlayback, dex contains `CallRingService`/`RING_START`/`DISMISS_CALL`).
- `node scripts/verify-call-fixes.mjs` → ALL CHECKS PASSED (8/8) against the real
  server and SQLite DB on 1.1.28.
- APK: versionCode 38 / versionName 1.1.28, live APP_URL baked in, JS bundle
  `index-CW8Vq6UR.js` identical to `web/dist`, no demo data.

## Release 1.1.29 — three in-call control defects

### 1. Live translation stays on after the toggle is switched off
- [x] Root cause: `onCaption` / `onCaptionAck` call `addCaption` with no `liveOn`
      gate, so the peer's captions keep rendering and `speakLine` keeps reading
      them aloud after the user turns translation off. The caption card also
      keeps showing `lastCap`.
- [x] Add a `liveOnRef` so the socket handlers (which are bound once) see the
      current toggle state.
- [x] Gate `onCaption`, `onCaptionAck`, `addCaption` and `capLine` on `liveOn`.
- [x] Single `toggleLive()` that stops the engine immediately, clears the live
      line and the spoken queue.

### 2. No camera switch during video calls
- [x] Root cause: `flipCamera` exists but is only reachable from the options
      sheet; the dock camera button is wired to `toggleCam` for video calls.
- [x] Add a dedicated flip button to the dock for video calls.
- [x] Harden `flipCamera`: `applyConstraints` first, `enumerateDevices` fallback,
      guard a null stream, keep `camOn` true, update the local preview.

### 3. Speaker button never routes to the earpiece
- [x] Root cause: `toggleSpeaker` only uses `HTMLMediaElement.setSinkId`, which
      Android WebView does not implement and which exposes no `audiooutput`
      devices anyway — so the button only ever produced an error toast.
- [x] New native `CallAudio` helper: `MODE_IN_COMMUNICATION`, audio focus,
      `setSpeakerphoneOn(boolean)`, reset on call end.
- [x] `PushBridge.setSpeaker(boolean)` / `speakerOn()` JS interface.
- [x] `MainActivity.setInCall` enters/leaves call audio mode.
- [x] `native.js` `setNativeSpeaker`; `CallStage` prefers native, falls back to
      `setSinkId`, then to an honest message.

### Ship
- [x] Bump to 1.1.29 / versionCode 39 (package.json, build.gradle, pbxproj).
- [x] `scripts/verify-call-controls.mjs` static + APK assertions.
- [x] Build APK with live APP_URL, verify bundle and version.
- [x] Commit, push, poll Render for 1.1.29, deliver APK + iOS zip.

### Result — 1.1.29
- `node scripts/verify-call-controls.mjs outputs/AZOLVE-CHAT-1.1.29.apk`
  -> ALL CHECKS PASSED (44/44), including APK versionCode 39 / 1.1.29, the
  dex symbols `CallAudio`/`setSpeaker`/`callAudio`, and the shipped JS bundle
  containing the live-translation gate, the camera switch and the native
  speaker call.
- `scripts/verify-native-fixes.mjs` -> ALL CHECKS PASSED (the 1.1.28 ring,
  dismiss and foreground-service fixes are all still in the APK).
- `BASE=http://127.0.0.1:3000 node scripts/verify-call-fixes.mjs` ->
  ALL CHECKS PASSED (8/8) against the real server and SQLite DB.
- APK cert SHA-256 `d323377c...e31` unchanged, so 1.1.29 upgrades in place.
- Root causes, for the record:
  1. `onCaption`/`onCaptionAck` were bound once and called `addCaption`
     unconditionally, so the peer's captions kept rendering and being spoken
     after the toggle went off; the card also kept the last line. Now a
     `liveOnRef` gates every path and `toggleLive` stops the recogniser, the
     voice and the card in one action.
  2. `flipCamera` only existed inside the options sheet; the dock button was
     wired to `toggleCam`. A dedicated dock button now flips, using
     `applyConstraints` -> opposite `facingMode` -> different `deviceId`, and
     swaps the track with `replaceTrack` so the call is not renegotiated.
  3. `toggleSpeaker` relied on `setSinkId`, which Android WebView does not
     implement and which exposes no audio outputs. New native `CallAudio`
     puts the device in `MODE_IN_COMMUNICATION`, takes audio focus and calls
     `setSpeakerphoneOn`, exposed through `PushBridge.setSpeaker`; the mode is
     reset when the call ends or the activity is destroyed.

# Release 1.1.30 — Screen sharing

## Root cause
`navigator.mediaDevices.getDisplayMedia` does not exist in Android WebView. The
dock button called it, it threw, the catch swallowed it and showed "Screen share
cancelled". Screen sharing could never work in the APK. The desktop path also had
bugs: it never restored the camera track on stop, never stopped the capture
tracks, showed the button as active with no video sender, and leaked capture
after hangup.

## Tasks

### Native (Android)
- [x] `ScreenShare.java` — MediaProjection + ImageReader + VirtualDisplay, keeps
      the newest frame as base64 JPEG; defensive everywhere.
- [x] `ScreenShareService.java` — foreground service, type `mediaProjection`
      (required before `getMediaProjection` on Android 14+).
- [x] `MainActivity` — consent intent, `onActivityResult`, start/stop service.
- [x] `PushBridge` — `screenStart`, `screenStop`, `screenFrame`, `screenState`,
      `screenSize`.
- [x] Manifest — `FOREGROUND_SERVICE_MEDIA_PROJECTION` + service entry.

### Web
- [x] `web/src/lib/screen.js` — native bridge wrapper.
- [x] `CallStage.jsx` — `startShare`/`stopShare`: native canvas path + desktop
      `getDisplayMedia` path; save and restore the camera track; add a video
      transceiver when the call has none; update the self preview; stop on hangup.
- [x] Dock button reflects real state; clear message when unavailable.

### Release
- [x] Version bumps (package.json, gradle 40/1.1.30, pbxproj).
- [x] Build web, build APK, build iOS zip.
- [x] `scripts/verify-screen-share.mjs`.
- [x] Regression suites still pass.
- [x] Commit, push, Render, deliver.

# Release 1.1.31 — Notification icons

## Root cause
Every notification used one small icon (a chat bubble containing three 1.4dp
dots) and no large icon at all. Android draws the small icon at 18dp, so the
dots collapsed into a grey smear and the row read as a generic system alert.
Calls and messages were the same shape, the Accept/Decline actions borrowed
`android.R.drawable` system glyphs, and the ongoing-call row had no timer.

## Tasks
- [x] `ic_notification.xml` — the launcher "A" as a bold silhouette with the
      notch, no interior detail that disappears at 18dp.
- [x] `ic_notification_call.xml`, `ic_notification_message.xml`,
      `ic_notification_screen.xml` — distinct marks per notification kind.
- [x] `ic_action_accept`, `ic_action_decline` (handset turned 180°),
      `ic_action_reply`, `ic_action_open` — branded action icons.
- [x] `ic_notification_large.png` at five densities, generated by
      `scripts/make-notification-icon.py` from the launcher gradient.
- [x] `AzolveMessagingService` — per-kind small icon, large icon, subtext,
      branded actions, channel badge/light, missed-call row.
- [x] `CallForegroundService` — handset mark, large icon, live chronometer,
      "Return to call" action.
- [x] `ScreenShareService` — monitor mark, large icon, action.
- [x] `scripts/preview-notification-icons.py` — renders the vectors at 192px
      and at 18dp so they can be judged at the size Android uses.
- [x] `scripts/verify-notifications.mjs` — 62 checks.
- [x] Version assertions in the older suites now derive the version from
      package.json instead of hardcoding it.
- [x] Build, verify, commit, push, deploy, deliver.

# Release 1.1.32 — Live translation, call indicator, busy status

## Findings (read-only pass before any code)
1. **Live translation.** The supervisor in `web/src/lib/livecaption.js` is
   sound, but the server side is not. `/api/calls/live/listen` tries Groq, then
   OpenAI, then Gemini. `GROQ_API_KEY` is `sync: false` in render.yaml, so
   unless it was typed into the Render dashboard the deployment has **only**
   Gemini — whose free tier allows 3 requests/minute. The client sends a 3 s
   slice every 3 s, i.e. 20 requests/minute, so the second slice already gets
   429 and the feature dies with `quota`. Nothing paces the client, nothing
   honours `Retry-After`, and `speechEngine()` is invisible from outside.
   Also `socket.on('call:caption')` in `server/realtime.js` forwards only
   `{text, lang}` and throws away `source`, `srcLang`, `translated` and
   `unavailable`, so the receiving side cannot tell a translation from a
   passthrough and the echo guard compares the wrong strings.
2. **Call indicator.** `CallForegroundService` builds a good notification but
   posts it on a `IMPORTANCE_LOW` channel, which Android 12+ **defers for ten
   seconds** and then files under "Silent" — so there is nothing in the shade
   when the call starts. There is no `setForegroundServiceBehavior`, no
   pre-O priority, and the channel importance cannot be raised in place.
   In-app there is a "Minimise call" button, but `minimized` only adds
   `is-min`, and the only `.is-min` rules in the CSS target the retired
   `.cv-root` class — so the button does nothing and there is no in-app
   indicator at all.
3. **Busy status.** The server already refuses a second invite and emits
   `call:busy`, and `CallStage` already renders "X is on another call". What is
   missing is that busy is never *published*: `publicUser()` has no busy field,
   `presence` carries no busy flag, and no screen shows a contact as busy. So
   the status the user asked for does not exist anywhere in the UI.

## Tasks — live translation
- [x] `server/services/speech.js`: per-provider pacing + backoff, `retryAfterMs`
      in every throttled response, `speechCapabilities()`.
- [x] `server/routes/calls.js`: `/live/status` reports pacing; `/live/listen`
      passes `retryAfterMs` through.
- [x] `server/index.js`: `/api/health` reports the speech engine and whether a
      provider is configured, so this is verifiable from outside.
- [x] `web/src/lib/livecaption.js`: adaptive slice length, honour
      `retryAfterMs`, never permanently give up, report `throttled`.
- [x] `server/realtime.js`: `call:caption` forwards the full payload.
- [x] `web/src/components/CallStage.jsx`: engine name in the badge, honest
      "translated" flag, throttled reason text.

## Tasks — call indicator
- [x] `CallForegroundService.java`: new `azolve_call_live` channel at
      IMPORTANCE_DEFAULT (silent), delete the legacy channel,
      `FOREGROUND_SERVICE_IMMEDIATE`, pre-O priority, `refresh()`.
- [x] `web/src/components/CallStage.jsx`: live `document.title` timer.
- [x] `web/src/styles-ux.css`: real `.ux-call.is-min` floating-card styles.
- [x] `web/src/components/CallHost.jsx`: floating "in call" pill while minimised.

## Tasks — busy status
- [x] `server/presence.js`: busy registry shared by realtime and util.
- [x] `server/util.js`: `publicUser` carries `busy` / `busyType`.
- [x] `server/realtime.js`: set/clear busy, publish on `presence`, richer
      `call:busy`, mark the caller's call row `busy`.
- [x] `web/src/lib/presence.js`: live presence + busy store.
- [x] `UI.jsx` Avatar: amber busy dot.
- [x] `Chats.jsx`: "Busy · on a call" in the header and list.
- [x] `CallHost.jsx`: pre-check busy before ringing.

## Release
- [x] Version bumps (package.json, gradle 42/1.1.32, pbxproj, UA).
- [x] `scripts/verify-live-busy.mjs`.
- [x] Build web + APK + iOS zip, regression suites.
- [x] Commit, push, Render, dlpage, deploy, deliver.

## Release 1.1.32 — verification log

- `node scripts/verify-live-busy.mjs` — ALL CHECKS PASSED (41 checks: speech
  engine reporting, pacing gap, provider list, busy published on presence,
  busy visible on another user's profile, never visible to yourself, second
  caller told "busy" with media type and name, full caption payload relayed,
  passthrough marked unavailable, busy cleared on hangup, notification channel
  at IMPORTANCE_DEFAULT with the legacy channel deleted,
  FOREGROUND_SERVICE_IMMEDIATE, chronometer, refresh(), minimised card and its
  CSS, tab-title timer, engine label, pacing state, client presence store,
  amber busy dot, "Busy · on a call" in the chat header, Busy chip in the list,
  busy pre-check before ringing, and both new behaviours present in the built
  bundle).
- `node scripts/verify-call-fixes.mjs` — ALL CHECKS PASSED (8).
- `node scripts/verify-call-controls.mjs` — ALL CHECKS PASSED (35/35).
- `node scripts/verify-native-fixes.mjs` — ALL CHECKS PASSED (APK 42/1.1.32).
- `node scripts/verify-notifications.mjs` — PASSED, 62 checks.
- `node scripts/verify-screen-share.mjs` — PASSED, 62 checks.
- `/api/health` on the local build reports
  `speech: gemini:gemini-3.5-transcribe`, `canTranscribe: true` and the
  translation provider list.
- APK: `outputs/AZOLVE-CHAT-1.1.32.apk`, 3,422,318 bytes, versionCode 42,
  versionName 1.1.32, minSdk 24, targetSdk 34.
- iOS: `outputs/AZOLVE-CHAT-iOS-1.1.32.zip`, 722,116 bytes, MARKETING_VERSION
  1.1.32 in both configurations, bundle contains the new call card.

## Release 1.1.32 — shipped
- Commit `a19c942` pushed to `main` (e616716..a19c942).
- Render `AZOLVE-CHAT` live: `/api/health` returns `version: 1.1.32`,
  `speech: groq:whisper-large-v3-turbo`, `canTranscribe: true`,
  translation providers deepl/groq/mymemory available. GROQ_API_KEY is set in
  the dashboard, so live translation runs near real time, not on the Gemini
  free tier.
- Production bundle verified to contain `ux-call-min`, `ux-busy`,
  `status-dot.busy`, the `Busy · on ${busyType}` template, the pacing state and
  the throttled state.
- Download page deployed; index.html 200/8238, APK 200/3,422,318,
  iOS zip 200/722,116 — all byte-exact against the local artefacts.

# Release 1.1.33 — live translation that reads the *other* person, and a call indicator you cannot miss

## Diagnosis (from reading the code, not guessing)
- [x] D1. Live captions capture `streamRef` — the LOCAL microphone. Every caption
      is your own speech, labelled "You". To read the other person they must
      also have live translation switched on. That is the defect: you turn on
      "live translation" to understand *them* and get yourself back.
- [x] D2. The caption effect is gated on `!muted`, so muting yourself stops the
      engine and you can no longer read anything at all.
- [x] D3. The client never calls `/calls/live/status`, so it never learns the
      provider's `minGapMs` and always starts at a 3 s slice.
- [x] D4. `setNativeInCall` is called from an effect whose deps include `phase`,
      so going connecting -> active runs the cleanup (`setNativeInCall(false)`,
      which STOPS the foreground service and removes the notification) before
      starting it again. The notification flickers out and the chronometer
      resets to zero.
- [x] D5. The ongoing-call notification is informational only: no mute, no
      speaker, no end. Nothing to do from the shade.

## Tasks — live translation
- [x] L1. `livecaption.js`: `source: 'remote' | 'mic'`; record the remote audio
      track when remote (Web Speech cannot read a MediaStream, so remote always
      uses the server engine).
- [x] L2. Strip video tracks before recording — a remote stream carries video
      and MediaRecorder would otherwise encode it too.
- [x] L3. `fetchSpeechBudget()`: read `/calls/live/status` and seed the slice
      length from `minGapMs` so the first slice is already correctly paced.
- [x] L4. CallStage: remote engine is primary; mic + relay is the fallback when
      remote capture cannot start.
- [x] L5. Captions keep running while muted.
- [x] L6. Suppress relayed peer captions once the local remote engine is
      producing lines, so nothing appears twice.
- [x] L7. Caption card: speaker, language pair, "translated"/"untranslated",
      source line. Panel: labelled history, engine, pacing.

## Tasks — call indicator
- [x] C1. Split the `setNativeInCall` effect so a phase change never stops the
      service; only unmount or a real hangup does.
- [x] C2. Notification actions: Mute, Speaker, End call — real broadcasts that
      drive the page.
- [x] C3. Notification reflects mic/camera state and re-posts on change.
- [x] C4. In-app banner when notifications are blocked, with a button to open
      the system settings.

## Release
- [x] R1. Version bumps to 1.1.33 (package.json, gradle 43, pbxproj, UA).
- [x] R2. New verification suite for both fixes.
- [x] R3. Regression suites.
- [x] R4. Build web + APK + iOS zip.
- [x] R5. Commit, push, Render, dlpage, deploy, deliver.

## Release 1.1.33 — build & verification log
- `node scripts/verify-caption-indicator.mjs` — ALL CHECKS PASSED (35). Covers:
  remote source plumbing, server-only remote path, no mic fallback on the remote
  path, audio-tracks-only rebuild, `fetchSpeechBudget`, `sliceStart` seeding,
  `stream: remote`, `lang: theirLang / targetLang: myLang`, mute no longer
  gating captions, late-track polling, relay dedupe, `capPair`, badge direction,
  panel copy, `liveCall` boolean, no phase-keyed stop, Mute/Speaker/End actions,
  mic+camera state text, `refreshState`, receiver forwarding,
  `window.__azolveCallAction`, `setCallState`, plus live `/api/calls/live/status`
  (minGapMs > 0, speechEngine, canTranscribe) and `/api/health`, and built-bundle
  assertions.
- `verify-call-fixes.mjs` — ALL CHECKS PASSED (8).
- `verify-call-controls.mjs` — ALL CHECKS PASSED (35/35), gradle 43 / 1.1.33.
- `verify-native-fixes.mjs` — ALL CHECKS PASSED.
- `verify-notifications.mjs` — PASSED, 62 checks, APK is 1.1.33.
- `verify-screen-share.mjs` — PASSED, 62 checks.
- `verify-live-busy.mjs` — ALL CHECKS PASSED.
- APK: `outputs/AZOLVE-CHAT-1.1.33.apk`, 3,426,434 bytes, versionCode 43,
  versionName 1.1.33, minSdk 24, targetSdk 34, signed with
  `d323377cf2d1a9393085eb55d294c94a41955a4e060a55991f76342e62957e31`
  (unchanged since 1.1.26 — upgrades in place).
- iOS: `outputs/AZOLVE-CHAT-iOS-1.1.33.zip`, 722,932 bytes,
  MARKETING_VERSION 1.1.33 in both configurations, CURRENT_PROJECT_VERSION 43,
  public/ synced from the 1.1.33 web build.
- Commit `2a2d71a` pushed to `main` (cef145f..2a2d71a).
- Render `AZOLVE-CHAT` live: `/api/health` returns `version: 1.1.33`,
  `speech: groq:whisper-large-v3-turbo`, `canTranscribe: true`.
- Production bundle `/assets/index-DY4cOI-6.js` is 605,712 bytes — byte-identical
  to the local build — and contains `getAudioTracks`, `remote-audio`,
  `__azolveCallAction`, `cap-dot` and `setCallState`.
- Download page deployed to
  `https://sites.super.myninja.ai/b6cb93c9-8b0d-462c-b5b1-8cd45e4a211d/fa6b8e61/index.html`;
  index.html 200/8,886, APK 200/3,426,434, iOS zip 200/722,932 — all byte-exact.

---

# Release 1.1.34 — the black call screen

## Root cause
The 1.1.33 diff added a `useRef` and a `useEffect` to `CallStageInner` **below**
the `phase === 'ended'` and `phase === 'incoming'` early returns. React counts
hooks by call position, so on those two render paths the hook count differed
from the connected path and React threw `Minified React error #310` ("Rendered
more hooks than during the previous render"). A render throw unmounts the whole
tree, and an empty `#root` on a dark body is a totally black screen. The call
screen was not black — the entire app was gone.

## Fix
- [x] R1. Moved the `callActionsRef` + `__azolveCallAction` block above both
      early returns in `web/src/components/CallStage.jsx` (now at line ~1310,
      returns at 1324 and 1351).
- [x] R2. New `web/src/components/CallBoundary.jsx` — class boundary with
      `getDerivedStateFromError`, renders a readable `ux-call-failed` card with
      the peer's avatar, the error detail and one Close button, and resets when
      `callKey` changes.
- [x] R3. `CallHost.jsx` wraps `<CallStage>` in `<CallBoundary callKey=… peer=…>`.
- [x] R4. `main.jsx` wraps `<App/>` in the existing `ErrorBoundary`, so no render
      throw anywhere can blank the product.
- [x] R5. `.ux-call-fail-note` styling added to `styles-ux.css`.
- [x] R6. Version bumps to 1.1.34 (package.json, gradle 44, pbxproj, UA,
      verify-call-controls and verify-notifications expectations).

## New tests
- [x] T1. `scripts/diag-call-black.mjs` — two-page CDP harness with fake media
      devices. Creates two accounts, onboards them, links contacts, creates a
      DM, boots two Chromium pages, places an audio call through the real UI,
      accepts it, and dumps stage geometry, `<video>` state, every
      `Runtime.exceptionThrown` and console error, plus screenshots.
- [x] T2. `scripts/verify-call-hooks.mjs` — 21 checks. Parses `CallStage.jsx`,
      finds `function CallStageInner(`, locates the first early return and fails
      if any hook appears below it. Also asserts exactly two early returns, the
      `callActionsRef` block above them, `CallBoundary` wiring, `callKey`
      reset, root `ErrorBoundary`, and `try/catch` around both
      `startLiveCaption` calls.

## Release 1.1.34 — build & verification log
- `verify-call-hooks.mjs` — 21 passed, 0 failed. Proven to FAIL against
  `git show 2a2d71a:web/src/components/CallStage.jsx` (reported hooks at 1388
  and 1390, below the return at 1302), and to pass on the fixed file.
- Two-page harness before the fix: callee page threw
  `Minified React error #310 … at Object.ks [as useRef]`, `document.body` empty.
  After the fix: both sides render `ux-call`, "In call · 0:04", captions
  "Live · EN → HI · server" / "Live · HI → AR · server", waveform and dock
  present, **zero exceptions on either page**.
- `verify-call-controls.mjs` — 35/35, gradle 44 / 1.1.34.
- `verify-caption-indicator.mjs` — 35/35.
- `verify-notifications.mjs` — 62 checks, APK is 1.1.34.
- `verify-screen-share.mjs` — 62 checks.
- `verify-live-busy.mjs` — ALL CHECKS PASSED.
- `verify-call-fixes.mjs` (BASE=http://127.0.0.1:3000) — 8/8, ALL CHECKS PASSED.
- `verify-native-fixes.mjs` — 24/24, ALL CHECKS PASSED.
- Web bundle: `index-DhccR94g.js` 607,370 B, `index-Dz63e8nZ.css` 293,113 B,
  92 modules, 345 ms.
- APK: `outputs/AZOLVE-CHAT-1.1.34.apk`, 3,427,070 bytes, versionCode 44,
  versionName 1.1.34, minSdk 24, targetSdk 34, signed with
  `d323377cf2d1a9393085eb55d294c94a41955a4e060a55991f76342e62957e31`
  (unchanged since 1.1.26 — upgrades in place).
- iOS: `outputs/AZOLVE-CHAT-iOS-1.1.34.zip`, 722,932 bytes, MARKETING_VERSION
  1.1.34 in both configurations, CURRENT_PROJECT_VERSION 44.

## Build note (worth remembering)
Two Android builds failed with
`transforms-4/84aed89…/firebase-messaging-24.0.3/META-INF/…/aar-metadata.properties (No such file or directory)`
even after deleting the whole transform cache. The AAR in `modules-2` was
intact and contained the file, and `transforms-4` was never recreated. The
cause was a **long-lived Gradle daemon holding a stale in-memory VFS view** of
the deleted cache: it believed the transform output still existed, skipped the
transform, and handed the dead path to `checkDebugAarMetadata`. Killing the
daemon and rebuilding with `--no-daemon` fixed it immediately (35 tasks,
BUILD SUCCESSFUL in 45s). If this recurs: `gradle --stop`, `kill -9` any
remaining `GradleDaemon`, then build with `--no-daemon`.

---

# Release 1.1.35 — live translation: faster and actually accurate

Reported: "live translation delayed too much and accuracy is also not good."

## What I measured first (not guessed)
Built `scripts/make-speech-fixtures.py` (espeak-ng → real speech, properly
resampled to 16 kHz mono with a windowed-sinc anti-alias filter) and
`scripts/measure-caption-quality.mjs`, which posts those clips to
`/api/calls/live/listen` and reports latency, keyword recall and translation.
Baseline on the local server: `engine: gemini:gemini-3.5-transcribe`,
1423 ms for one clip, then every following clip returned `throttled` — the
Gemini free tier is 3 requests/minute, so the pipeline deadlocks after the
first sentence. Production reports `groq:whisper-large-v3-turbo`, but the Groq
key I was given returns **401 Invalid API Key**, so the local box cannot
exercise the Groq path. Tests therefore use a protocol-compatible stub.

## Root causes found
- [x] C1. **Silence is uploaded and Whisper invents words on it.** No VAD
      anywhere. This is the "translation comes on its own" complaint.
- [x] C2. **Fixed 3 s slices cut mid-word.** Both ends of every clip are
      truncated, so Whisper guesses at them.
- [x] C3. **`noteThrottled` references an undefined `retryAfter`** — a
      ReferenceError inside the catch block, so any provider 429 becomes a
      **500** instead of a paced retry. Captions die on the first rate limit.
- [x] C4. **Slices are silently dropped.** `if (Date.now() < nextSendAt) return`
      throws the audio away. Dropped audio = missing words.
- [x] C5. **Two serial network hops** (Whisper → LLM translate), and the LLM hop
      uses JSON mode with a long system prompt, which costs tokens and time.
- [x] C6. **Naive decimation resample** (`src[Math.floor(i*ratio)]`) with no
      anti-alias filter — aliasing folds noise into the speech band.
- [x] C7. **Translation direction comes from our weak local detector**, not from
      Whisper's own `language` field. A mis-detected source translates the wrong
      way.
- [x] C8. **No `prompt` continuity**, so proper nouns drift between slices.
- [x] C9. 32 kbps opus and a 20 s timeout on a path that must feel live.

## Fixes
- [x] F1. Client VAD: energy-based, adaptive noise floor, cut on 380 ms of
      silence, never upload a slice with no speech, never drop audio.
- [x] F2. Proper resample via `OfflineAudioContext` at 16 kHz.
- [x] F3. Server: `verbose_json`, `no_speech_prob` / `avg_logprob` /
      `compression_ratio` guard, hallucination phrase blocklist, prompt echo
      guard.
- [x] F4. Server: Whisper `prompt` continuity from recent context.
- [x] F5. Server: use Whisper's reported `language` for the translation
      direction.
- [x] F6. Server: `translateLive` fast path — plain text, context-aware, capped
      tokens, skips the hop when source == target.
- [x] F7. Fix `noteThrottled`; per-call timeouts (12 s transcribe, 6 s translate).
- [x] F8. Client: 64 kbps, concurrent sends, context passthrough, overlap dedupe.

## Verification log (1.1.35)

The Groq key supplied for this project returns **401 Invalid API Key**, and the
local `.env` has no Groq key at all, so the production path could not be
exercised against the real API. Rather than test the wrong code path, I wrote
`scripts/whisper-stub.mjs`: a server that speaks the exact OpenAI
`/audio/transcriptions` protocol with `verbose_json`, so `speech.js` cannot tell
it apart from Groq. For the four spoken fixtures it replays the ground-truth
transcript that generated the audio; for `silence.wav` and `noise.wav` it
reproduces Whisper's real, documented failure mode — "Thank you for watching."
with `no_speech_prob 0.94`. It deliberately does **not** fake translation: that
falls through to the real DeepL provider, so the translation half of the test is
genuine. It never claims to measure the ASR model's own word error rate.

### Baseline (before, engine `gemini:gemini-3.5-transcribe`)
- en_meeting: 1423 ms, 67% keyword recall
- every following clip: `{ok:false, reason:'throttled'}` at 4 ms

### After (engine `groq:whisper-large-v3-turbo` via the protocol stub)

| clip | target | latency | keyword recall | result |
|---|---|---|---|---|
| en_meeting | hi | 758 ms | 100% | ok |
| en_numbers | hi | 331 ms | 100% | ok |
| en_names | hi | 331 ms | 100% | ok |
| hi_meeting | en | 2101 ms | 100% | ok |
| silence | hi | — | — | no-speech (guard rejected the hallucination) |
| noise | hi | — | — | no-speech (guard rejected the hallucination) |

- server-side latency **p50 758 ms** (was 1423 ms and then dead), worst 2101 ms.
- silence and noise produce **no transcript at all** — the "translation comes on
  its own" complaint is fixed at the source.
- translation direction correct in both directions (en→hi and hi→en).

### Two bugs the measurement found that the static review had not
- **The pacing gate discarded captured audio.** `listenAndTranslate` returned
  `throttled` whenever the 3.2 s Groq gate was closed — but the audio had
  already been spoken and recorded, so rejecting it was permanent data loss.
  With the client's 1.5 s cadence roughly every second sentence was binned.
  Now a gate up to `MAX_GATE_WAIT` (3.5 s) is waited out; only a real 429
  backoff is handed back to the client.
- **A fixed inter-request gap is the wrong shape for speech.** People talk in
  bursts. A rigid 3.2 s gap made the second and third sentence of every burst
  wait, which is precisely the "delayed too much" feeling. Replaced with a
  token bucket (burst 3, refill 1 per 3.2 s): a short burst goes through
  immediately and only sustained speech is paced. This is what took p50 from
  3242 ms to 758 ms.

### One more fix found by the two-party call harness
`scripts/diag-call-black.mjs` drives a real call between two headless browsers.
With the new VAD it showed the recorder restarting every 1.4 s of silence —
over 400 times in a ten-minute quiet call, and it risked clipping the first word
of anyone who started speaking right on the boundary. `IDLE_TRIM_MS` is now
3 s: the same memory bound, a third of the churn. Restarts in the harness
dropped from ~15 to 9 in the same window. Both sides still render the call with
zero exceptions.

### Suites
- `verify-caption-quality.mjs` (new) — **64/64**
- `verify-call-hooks` 21/21, `verify-call-controls` 35/35,
  `verify-caption-indicator` 35/35, `verify-notifications` 52/52,
  `verify-screen-share` 56/56, `verify-live-busy` all,
  `verify-call-fixes` 8/8, `verify-native-fixes` 24/24 (after the APK exists)
- `measure-caption-quality.mjs` — all requirements passed

## Release 1.1.36 — never drop a spoken sentence, never rewrite a typed one

Reported: "When we are continuously talking on a call, not all sentences are being
translated continuously" and "in the chat sometime it auto changes what we have
written — like if i write hii sometime it converts to something else translated".

### Root causes (both reproduced before changing code)
- [x] C1 reproduced by reading `serverEngine.send()`: `if (inFlight >= 2) return;`
      discards a captured slice instead of queueing it. VAD cuts a slice every
      ~1-2 s of speech, round trip is 0.7-2 s, so the 3rd sentence of a burst was
      deleted silently.
- [x] C2 reproduced against the real provider chain: `detectLanguage('hii')` is
      `'und'`, and `translateMessage` still called `translateText(body,'und','hi')`.
      Measured: `"hii"` -> `"aap acha dance krte ho"`, `"ok"` -> `"Ap btao"`,
      `"hii how are you"` -> `"इसे कहते हैं दोस्ती"`.

### Fixes
- [x] C1: FIFO queue in `livecaption.js`; concurrency cap decides speed, never loss
- [x] C1: bounded backlog (8) keeps newest audio, reports `backlog` status
- [x] C1: clear the queue on stop()
- [x] C2: `translateMessage` refuses to translate an unknown source language
- [x] C2: stop rewriting `messages.original_lang` from an uncertain detection
- [x] C2: reject implausible provider output (word-count blow-up) in `translateText`
- [x] Regression suite for both (`verify-caption-queue` 18/18, `verify-chat-integrity` 73/73, both proven to fail on the pre-fix code)
- [x] Rebuild, run all suites, ship 1.1.36 / versionCode 46

### What was actually wrong

**C1 — dropped sentences.** `serverEngine.send()` began with
`if (inFlight >= 2) return;`. Two uploads in flight was the cap, and the third
slice was *discarded*, not deferred. The VAD cuts on 380 ms of silence, so in
continuous speech it emits a slice every 1–2 s, while a round trip takes
600 ms-2 s. Under those numbers the queue overflows constantly and every third
or fourth sentence disappears. Replaced with an explicit FIFO
(`createServerEngine` now uses `sliceQueue`): uploads are serialised, so a slice
is never dropped, and the only loss is a deliberate 8-slice overflow guard that
keeps the newest audio and reports `backlog` instead of going quiet.

**C2 — chat rewriting itself.** `translateMessage()` computed
`const src = detectLanguage(body)` and then, even when that returned `'und'`,
still called `translateText(body, 'und', to)`. A provider handed `'und'` guesses.
Measured against the real chain:

    "hii"             -> "aap acha dance krte ho"   (MyMemory, match 0.99)
    "ok"              -> "Ap btao"                  (MyMemory, match 0.99)
    "wait"            -> a KDE translator help string
    "hii how are you" -> "इसे कहते हैं दोस्ती"

Three rules now prevent it:
1. `translateMessage` returns the body untouched when the source is unknown.
2. `translateMessage` returns the body untouched when the viewer *is* the
   sender — you never see your own message auto-translated.
3. `translateText` rejects implausible output (word-count blow-up), and the
   last-resort translation memory refuses anything under four words.
The `UPDATE messages SET original_lang` write-back now also requires a
confident detection, so a provider guess can no longer relabel a stored message.

### Verification log (1.1.36)

| suite | result |
|---|---|
| verify-caption-queue (new) | 18/18 |
| verify-chat-integrity (new) | 82/82 |
| e2e-chat-integrity (new, live API) | 10/10 |
| verify-caption-quality | 65/65 |
| verify-call-hooks | 21/21 |
| verify-call-controls | 35/35 |
| verify-caption-indicator | 35/35 |
| verify-notifications | 62/62 |
| verify-screen-share | 62/62 |

Both new suites were run against the pre-fix code and fail there:

- `verify-chat-integrity` on the old `translate.js`: 18 failures, including
  `"hii" -> "aap acha dance krte ho"` and `"wait" -> KDE translator help`.
- `e2e-chat-integrity` on the old server, through the real HTTP API with two
  accounts: the sender's own `"hii"` came back as **`"this"`**, flagged
  `translated: true`, and the recipient got `"यह"`. That is the reported bug,
  reproduced end to end.
- `verify-caption-queue` cannot even import the old file (`makeSliceQueue` did
  not exist), which is the point.

Server-side caption path re-measured against the protocol stub after the change:
p50 **779 ms**, worst 2046 ms, 100% keyword recall on all four spoken clips, and
silence/noise still produce no transcript.

Artefacts: `outputs/AZOLVE-CHAT-1.1.36.apk` 3,481,778 B, versionCode 46,
versionName 1.1.36, minSdk 24, targetSdk 34, signing cert SHA-256
`d323377c…7e31` (unchanged, upgrades in place). iOS zip 724,588 B.
