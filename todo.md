# v1.1.27 — 24-issue fix pass

## Calls
- [ ] 1. Ringtone/vibration never started (call startRinging in applyIntent)
- [ ] 2. App open -> in-app screen AND system notification 1.5s later (native claims too late)
- [ ] 3. Accept from notification leaves notification stuck
- [ ] 4. Notification + full-screen screen persist after hangup / answered elsewhere
- [ ] 5. Missed-call push drawn as ordinary message notification
- [ ] 6. Decline without token only local; caller keeps ringing
- [ ] 7. Accept reloads whole app; slow/failing server = raw error page
- [ ] 8. Video call: mic already granted, camera granted at prompt -> no access
- [ ] 9. Android 14: mic denied at call start can kill app
- [ ] 10. Language/font-size change during call restarts screen, drops call

## Permissions
- [ ] 11. Notification + camera/mic requested together; Android shows one
- [ ] 12. Call permission request while another prompt open never resolves

## Notifications
- [ ] 13. Tapping message notification opens home, not the conversation
- [ ] 14. Message notifications not grouped
- [ ] 15. FCM token rotated while app closed -> never sent to server
- [ ] 16. Generic Android icon instead of app icon

## Links, files, media
- [ ] 17. Attachments cannot be downloaded
- [ ] 18. Location/attachment/web links open inside app replacing chat
- [ ] 19. target=_blank opens in same screen
- [ ] 20. File picker has no camera capture option
- [ ] 21. Full-screen video playback doesn't work

## Loading and errors
- [ ] 22. Blank-screen watchdog never triggers
- [ ] 23. Auto-retry stops after 8 tries (~56s) despite "continues on its own"
- [ ] 24. No internet on first launch -> bundled offline copy never used

## Ship
- [ ] Bump 1.1.27 / versionCode 37 / iOS 37
- [ ] Build APK + iOS zip, verify, commit, push, Render health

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
