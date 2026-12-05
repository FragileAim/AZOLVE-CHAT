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
