# AZOLVE CHAT — v1.1.8

## Translation engine
- [x] Romanised Indic detector (hi/gu/ta/te/bn/mr), returns `und` not a false `en`
- [x] Detector result passed to providers as a source hint
- [x] Code-mixed text not short-circuited when already in the target language
- [x] Removed the offline phrasebook, forced `source_lang=EN`, echoed-input and MyMemory prose errors
- [x] `backfillLanguages()` + `POST /api/admin/repair-languages` + boot backfill
- [x] 17/17 translation cases verified via DeepL

## Live captions
- [x] Whisper no longer pinned to the profile language
- [x] APK runs the server caption engine first
- [x] Echo guard drops peer lines off the speaker
- [x] Honest `translated` / `translation unavailable` badges

## Firebase — web push
- [x] `services/fcm.js` — FCM HTTP v1 over a hand-signed RS256 JWT, no Admin SDK
- [x] Real service account mints an OAuth token (HTTP 200 verified)
- [x] Real `messages:send` call authenticated; dead tokens purged on UNREGISTERED
- [x] `device_tokens` table, `/push/firebase-config`, `/push/fcm/register|unregister|status`
- [x] Client `web/src/lib/fcm.js`, wired into `App.jsx` on sign-in
- [x] FCM merged into the existing `sw.js` so Accept/Decline survive
- [x] No duplicate notifications: VAPID skipped when an FCM web token delivered

## Firebase — native APK push
- [x] `firebase-messaging` BOM 33.5.1 + google-services plugin
- [x] `app/google-services.json` for `io.azolve.chat`
- [x] `AzolveMessagingService`: `azolve_calls` high-importance channel, vibration, bypassDnd, full-screen intent
- [x] `PushBridge` @JavascriptInterface (getToken/requestToken/subscribe/notify/available)
- [x] MainActivity initialises Firebase, registers the bridge, asks POST_NOTIFICATIONS on 13+
- [x] Calls sent data-only so they ring over the lock screen
- [x] Manifest permissions + service + default channel/icon

## Google login
- [x] `GET /api/auth/providers` → `google: true`, mode `redirect`
- [x] `POST /api/auth/oauth/google` (ID token) + `/start` + `/callback`
- [x] Session returned in the URL fragment, absorbed by `main.jsx`
- [x] Live 302 to accounts.google.com with the correct redirect_uri
- [ ] **Blocked: the Client Secret supplied is the Client ID. Google returns `invalid_client`.**

## Release
- [x] v1.1.8, versionCode 19, UA suffix
- [x] Web deployed to Render, `/api/health` = 1.1.8
- [x] APK v1.1.8 (3.2 MB) with native FCM
- [x] 32/32 UX checks, 8/8 onboarding steps
- [x] Removed the blocking sandbox script from index.html

## Needs the user
- [ ] Real Google OAuth **Client Secret** (`GOCSPX-…`), not the Client ID

## v1.1.9 — Google OAuth secret (done)
- [x] Read uploaded client_secret JSON, confirm `GOCSPX-` prefix is real
- [x] Push GOOGLE_CLIENT_SECRET to Render
- [x] Prove credentials with oauth2.googleapis.com/token (invalid_grant, not invalid_client)
- [x] Restore the full Render env set after the PUT /env-vars replace wiped it
- [x] Drop DATA_DIR — no disk exists on this free-plan service
- [x] Redeploy and verify health / providers / firebase-config / oauth start
- [x] Verify DeepL key still valid (usage 52,328 / 1,000,000)

## v1.1.9 — recovery after the env-var wipe (done)
- [x] Recover the Brevo API key from conversation history, verify live via /v3/account
- [x] Restore EMAIL_PROVIDER=brevo, BREVO_API_KEY, BREVO_FROM, EMAIL_FROM/REPLY_TO
- [x] Set OTP_DEV_ECHO=0 — real codes are emailed, not printed
- [x] Prove delivery: Brevo logged "Your AZOLVE CHAT verification code" from production
- [x] Root-cause "is not defined": Auth.jsx read `me.language`, context exposes `lang`
- [x] Root-cause dead Google button: it had no onClick; replaced with a real <a href>
- [x] Root-cause invisible Google button on short phones: `.oauth-row { display:none }`
- [x] Verified in headless Chromium at 390x844, 375x667, 1440x900 — renders, clicks, reaches Google
- [x] Use per-variable PUT /env-vars/{key} from now on, never the bulk replace

## v1.1.9 — Brevo sender on the azolve.io domain (done)
- [x] Query Brevo /v3/senders/domains — azolve.io authenticated:true verified:true
- [x] Direct API send from no-reply@azolve.io — HTTP 201, messageId returned
- [x] Update BREVO_FROM, EMAIL_FROM, EMAIL_REPLY_TO, EMAIL_FROM_NAME one key at a time
- [x] Confirm 37 env vars intact after the edits (no repeat of the bulk-PUT wipe)
- [x] Redeploy dep-dc210gl6e07s73eku740 — live
- [x] App OTP send confirmed in Brevo log: from no-reply@azolve.io
- [x] Declare BREVO_FROM in render.yaml, commit dac7bca

## v1.1.9 — APK rebuild + Google sign-in inside the app (done)
- [x] Bump versionCode 20 / versionName 1.1.9
- [x] server: oauth start accepts mobile=1 in signed state; callback returns azolve://oauth
- [x] android: azolve://oauth intent filter, Google hosts open in real browser, deep link replayed as #/auth?token=
- [x] web: googleStart() adds mobile=1 only when window.AzolvePush exists
- [x] build-android.sh locates gradle instead of failing
- [x] APK built, signed with same debug cert as v1.1.8 (upgrades in place)
- [x] Verified: mobile callback -> azolve://oauth?error=, web callback -> #/auth?error=
- [x] Deployed dep-dc212rk3eqjs7388bv1g live; site + APK share bundle index-C-xuItZp.js
- [x] Deliverable outputs/AZOLVE-CHAT-v1.1.9.apk (sha256 9b839f66…)

## v1.1.10 — onboarding asks once; database survives restarts (done)
- [x] Root cause 1: needsOnboarding inferred from "no country or no bio" -> users.onboarded_at stamp + backfill
- [x] Root cause 2: no durable storage (backend null) -> every restart wiped accounts
- [x] SNAPSHOT_PG_URL pointed at the account's Postgres (internal URL; external was dropped)
- [x] SNAPSHOT_RESET=1 used once to discard an undecryptable old snapshot, then removed
- [x] Proven: signup -> onboarding (blank bio) -> needsOnboarding false
- [x] Proven: full redeploy -> restored:true, same token valid, needsOnboarding false
- [x] Test account deleted (404, token 401)
- [x] OTP_DEV_ECHO back to 0

## v1.1.10 — APK rebuild after onboarding fix
- [x] Bump versionCode 21 / versionName 1.1.10
- [x] Rebuild web bundle (index-1MXspT-Q.js) and APK in live mode
- [x] Verify versionCode/versionName via aapt2
- [x] Verify signing cert unchanged (upgrades in place)
- [x] Verify `onboarded:!0` present in the bundled JS
- [x] Verify azolve://oauth intent filter + Google host handoff in dex
- [x] Confirm live site serves the same bundle hash
- [x] Push release commit and confirm /api/health = 1.1.10
- [x] Confirm /api/health/persist backend=postgres, restored=true

## v1.1.11 — Google sign-in return trip in the APK
- [x] Root cause 1: Chrome refuses a 302 to azolve:// (unknown-scheme dead end)
- [x] Root cause 2: hash-only loadUrl never re-ran absorbOAuthFragment()
- [x] Server returns over https to /oauth/app with the session in the fragment
- [x] Served /.well-known/assetlinks.json with the debug cert fingerprint
- [x] Added autoVerify App Link filter for https://azolve-chat.onrender.com/oauth/app
- [x] Shell forces a real document load (?r= cache-buster) before replaying the token
- [x] Intercept /api/auth/oauth/google/start directly, not only Google's hosts
- [x] Surface OAuth errors instead of silently returning to the login form
- [x] Verified live: callback 302 → https://…/oauth/app#error=access_denied
- [x] Verified APK: versionCode 22, assetlinks cert matches signing cert, bundle hash matches live

## v1.1.11 — iOS Xcode project (was missing / stale at 1.1.0)
- [x] Rebuilt the web bundle and refreshed App/App/public
- [x] Google sign-in: ASWebAuthenticationSession + azolve URL scheme in Info.plist
- [x] Intercept /api/auth/oauth/google/start in WKWebView before Google loads
- [x] Force a real document load (?r=) before replaying the session
- [x] Surface sign-in errors instead of silently returning to the login form
- [x] Server picks the return route per platform: https App Link (Android), azolve:// (iOS)
- [x] Verified live: ios state → azolve://oauth?error=…, android state → https://…/oauth/app#error=…
- [x] Version 1.1.11 / build 22 in project.pbxproj
- [x] Packaged outputs/AZOLVE-CHAT-iOS-1.1.11.zip (46 files) and validated Info.plist

## v1.1.12 — bottom-centre "+" button stuck (fixed)
- [x] Root-caused: FAB only called setMoreOpen(true); no toggle
- [x] Root-caused: .more-sheet outranked by `.app > :not(.rail){position:relative}` so backdrop never covered page
- [x] Added web/src/lib/back.js + installBackBridge so hardware back closes overlays
- [x] FAB toggles; X, grab handle, backdrop, Escape, navigate, back all dismiss
- [x] Playwright: 6 consecutive taps toggle correctly, 0 page errors
- [x] Bump 1.1.12 / versionCode 23; APK built, cert unchanged
- [x] Commit a049b71 pushed; Render redeploy triggered
- [x] iOS zip refreshed to 1.1.12
- [x] Verify live site serves 1.1.12 with fix (bundle index-CyYoTGNS.js, css index-DJqy9w6O.css)

## v1.1.13 — "correct OTP" rejected with circular-JSON error (fixed)
- [x] Root-caused: onClick={verifyEmail}/{verifyPhone}/{doVerify} passed the DOM click event as `code`
- [x] `code || form.code` forwarded the event to the API layer, which JSON.stringify'd it
- [x] Added pickCode(): only a non-empty string is an explicit code
- [x] Call sites use arrows: onClick={() => verifyEmail()}
- [x] Audited every other onClick={fn} in the app — all zero-arg, no other instances
- [x] Playwright end-to-end: email OTP 689274 verified -> onboarding, 0 page errors
- [x] Bump 1.1.13 / versionCode 24; APK built, cert unchanged
- [x] Commit 8da264b pushed; live verified 1.1.13 with fix in index-BzrsZDFr.js
- [x] iOS zip refreshed to 1.1.13

## v1.1.14 — UI overlap, invisible buttons, group photo
- [x] Fix `.up-main` having no CSS (28px text/pill overlap in New conversation)
- [x] Make `Modal` scrollable (`.modal-body`) + reserve bottom-nav clearance
- [x] Make Chat settings reachable (avatar/title button in chat header)
- [x] Add group photo upload to Create group and Chat settings
- [x] Accept `avatar` on POST /api/chats/group
- [x] Fix composer placeholder wrapping out of the pill at 320px
- [x] Verify 320/360/390/430 widths: no overflow, all buttons in view
- [x] Bump to 1.1.14 / versionCode 25, rebuild web + APK + iOS zip
- [x] Push, confirm Render live on 1.1.14 with new bundle

## v1.1.15 — Sovereign on-premises Docker package (Government of Dubai)
- [x] Inspect real runtime requirements (node:sqlite, web/dist, DATA_DIR, Socket.IO, /api/health, TURN strategies, translation providers)
- [x] Two-stage Dockerfile: non-root `node`, dumb-init, HEALTHCHECK via node fetch, no secrets in layers
- [x] docker-compose.yml: edge (nginx) + app + db (snapshot store) + turn (coturn) + optional offline-ai profile
- [x] nginx/azolve.conf: TLS 1.2/1.3, WebSocket upgrade map, rate limits, HSTS/CSP/nosniff — validated with `nginx -t`
- [x] .env.example: government profile, SMTP relay, libre translation, Firebase/Google/Apple blank
- [x] init.sh: generates JWT_SECRET, SNAPSHOT_KEY, POSTGRES_PASSWORD, TURN_STATIC_AUTH_SECRET; never overwrites
- [x] scripts/issue-cert.sh: self / csr / check modes — all three exercised, incl. key-cert mismatch detection
- [x] scripts/fetch-models.sh: downloads Ollama + LibreTranslate models with egress into the sealed services' volumes
- [x] scripts/backup.sh + scripts/restore.sh: checksummed backup, verified restore with recoverable previous state
- [x] README.md: runbook, port table, air-gapped mode, sovereignty honesty section, troubleshooting
- [x] Harden .dockerignore: `deploy/.env` and `deploy/certs` were reachable by `COPY . .` (patterns are root-anchored)
- [x] Validate compose YAML parse + network/volume/depends_on referential integrity (pyyaml)
- [x] Confirm every `${VAR}` in compose exists in .env.example (13/13)
- [x] Confirm server imports never escape server/ so `COPY server` is complete
- [x] Confirm `pg` is a runtime dependency for the snapshot backend

## v1.1.16 — Android app: 10 reported issues
- [x] (10) Blank screen when receiving a call — three causes: intent extras never read, no caller identity in the intent, and `sendToUser()` passing `payload.data` (empty for calls) to FCM. Added `callUrlFromIntent()`/`handleCallIntent()`, flattened the FCM payload, resumed the paused WebView before loading.
- [x] (1) Push notifications not arriving outside the app — `deliverMessage()` only emitted over the socket; added per-recipient push with mute/archive/silent/deleted/sender guards, plus the missing Firebase env vars in render.yaml.
- [x] (5) Bottom navbar overflow + active-class mismatch — `flex: 1 1 0`, no fixed padding, ellipsised labels, 46px centre button, 10px insets; `.on` and `.active` both styled. Verified at 320/360/390px: no child exceeds the pill.
- [x] (3) Auto rotation — `screenOrientation` `fullSensor` → `portrait`
- [x] (2) Loading screen — four stacked splash layers unified on one design (wordmark, teal CHAT, tagline, thin indeterminate line); dwell 1250 → 900ms
- [x] (6) Render.com "server waking" page — all free-tier/waking copy removed from the native error box, the React reconnect card and the wake banner; auto-retry 8×7s native / 7s React
- [x] (4) Offline loading — service worker caches shell + assets with a branded offline page; `api.js` caches GETs and serves them on failure. Also fixed the real blocker: the wake-up retry loop waited ~42s on a network-level failure, so offline boot hung on the splash. Network failures now fail fast (2 retries) and fall through to cache.
- [x] (7) Call flow — 550ms minimum dwell in `connecting`, persistent phase pill (ringing/connecting/in call · mm:ss/ended) with per-phase colours
- [x] (8) Communities "For you" — added a real `?feed=for-you` ranked endpoint, a segmented tab control, and an inline honest error card with retry (was a raw toast)
- [x] (9) Edit profile UI — rebuilt as a full-screen `ux-*` editor: cover + camera affordance, centred avatar with edit badge, grouped field cards, live bio counter, `ux-switch` for private profile, sticky Save footer; nav hidden while editing
- [x] Bump 1.1.16 / versionCode 26, rebuild web + APK + iOS zip
- [x] Playwright verify all fixes, commit and push

## v1.1.17 — Incoming call blank screen, real root cause
- [x] Reproduced with two live sessions (Ada → Grace) in Chromium: the web call stage renders on both sides, so the bug is Android-shell-only, not the call logic
- [x] Root cause 1 — keyguard: `setFullScreenIntent()` pointed at `MainActivity`, which never opted into `showWhenLocked`/`turnScreenOn`. Android 8+ launches the activity from a full-screen intent while locked, but draws it *behind* the keyguard → black screen
- [x] Root cause 2 — cold boot: the full-screen target was a WebView that must boot the React bundle and reach the server before `CallStage` can paint. Seconds of nothing, and nothing at all if the request fails
- [x] New native `IncomingCallActivity` — pure framework Views, no WebView, no network, paints on the first frame; gradient initials disc, caller name, call type, Decline / Accept
- [x] `setShowWhenLocked(true)` + `setTurnScreenOn(true)` (API 27+) with `FLAG_SHOW_WHEN_LOCKED`/`FLAG_TURN_SCREEN_ON` fallback for older releases; `FLAG_KEEP_SCREEN_ON`
- [x] Manifest: `showWhenLocked`, `turnScreenOn`, `singleInstance`, `noHistory`, `taskAffinity=""`, `excludeFromRecents`, dedicated `AzolveTheme.Call` (no window preview flash)
- [x] `AzolveMessagingService` now builds a separate full-screen PendingIntent to `IncomingCallActivity` (callId/fromId/type/fromName/declineToken) while `setContentIntent` still points at `MainActivity` for the tray tap
- [x] Decline works without opening the app — posts the short-lived per-call token to `/api/push/decline`
- [x] `onNewIntent` re-reads extras and rebuilds, so a second caller replaces the ring screen instead of showing the previous caller
- [x] 45s auto-dismiss matches `CALL_RING_TIMEOUT_MS`
- [x] `MainActivity` also opts into the keyguard as a second line of defence (warm-start path)
- [x] Verified merged manifest with `aapt2 dump xmltree`: `showWhenLocked=true`, `turnScreenOn=true`, activity present; class present in `classes3.dex`
- [x] Re-ran the two-user Playwright call test: caller stage renders, callee shows "Incoming video call"
- [x] Bump 1.1.17 / versionCode 27, rebuild web + APK + iOS zip

## v1.1.18 — "blank when picked" + "no speech engine"
- [x] Reproduced the real bug: tapping **Accept** threw `ReferenceError: isNativeShell is not defined` inside `startLiveCaption()`, the error escaped the effect and unmounted the whole call stage → blank screen. Confirmed with a two-user Playwright test (PAGEERROR captured at the exact moment of accept).
- [x] `isNativeShell` was called in `livecaption.js` but never defined or imported anywhere. Added `web/src/lib/shell.js` with real detection (AzolvePush/AzolveTts bridge, Capacitor, `AzolveChatApp/` UA, iOS WKWebView) and imported it.
- [x] Captions are now non-fatal: `startLiveCaption()` is wrapped in try/catch inside `CallStage`, so a caption failure reports `liveStatus: error` instead of taking the call down.
- [x] Verified both call types end-to-end after the fix: video → callee `In call · 0:01 → 0:07`, remote audio+video streams attached, captions live; voice → same with audio only. Caller and callee both stay mounted.
- [x] "This browser has no speech engine. Try Chrome, Edge, Safari or Firefox." — Android WebView exposes `speechSynthesis` but has no voices bound, so tap-to-hear was dead in the app. Added a native `TtsBridge` (`window.AzolveTts`) on Android's TextToSpeech engine, registered in `MainActivity`, with `isReady/status/error/hasLanguage/speak/stop/platform` and an utterance-complete callback.
- [x] `speech.js` now routes to the native engine first, waits for it to warm up (`whenNativeReady`), and falls back to `speechSynthesis` in a real browser. Split the web path into `speakWeb()` so both engines are explicit.
- [x] `Hear.jsx` no longer blocks on the Web Speech voice list when the native engine is present, and polls for the engine becoming ready.
- [x] Reworded the failure copy: it now says the *device* has no speech engine and tells Android users to enable "Speech Services by Google", instead of blaming the browser inside an app.
- [x] Verified the routing in isolation: native bridge → 1 native call, `ok:true`; browser → 1 web utterance, `ok:true`; no engine → clean `novoice` with no throw.
- [x] Bump 1.1.18 / versionCode 28, rebuild web + APK + iOS zip

## v1.1.19 — Calls never arrived at all (closed, background, or open)
- [x] Traced the full delivery chain instead of guessing at the layer that looked suspicious (the previous three fixes were each real but each hit the wrong layer).
- [x] **Root cause 1, the whole bug:** `server/realtime.js` `call:start` did `if (isOnline(to)) { emit; return; }`. A backgrounded Android app keeps its Socket.IO connection open — the OS only freezes the WebView's JavaScript — so the callee looked online, the invite was emitted into a page that was not executing, and `sendToUser()` was **never called**. No push → no notification → no ring screen. Replaced with emit-AND-push: the socket is no longer treated as proof that a human can see the ring.
- [x] **Root cause 2:** the `azolve_calls` notification channel was created with no ringtone, so calls arrived with a single default blip. Android channels are immutable after creation, so added `azolve_calls_v2` with a real `TYPE_RINGTONE` sound and deleted the legacy channel in `ensureChannels()`.
- [x] **Root cause 3:** `setFullScreenIntent()` was gated on `Build.VERSION_CODES.Q`, so Android 8 and 9 phones only ever got a tray entry. Full-screen intents have existed since API 1; gate removed.
- [x] **Root cause 4:** the native ring screen had no audio of its own. `IncomingCallActivity` now owns a looping `MediaPlayer` ringtone and a waveform vibration, stopped on accept, decline, timeout and destroy, with `setVolumeControlStream(STREAM_RING)`.
- [x] **Root cause 5:** no way to see which link in the chain was broken. Added `PushBridge.status()` (token, firebase, notifications, full-screen, battery optimisation, sdk), four system-dialog launchers, and a server-free local test notification.
- [x] Foreground claim handshake: when a call push lands while `MainActivity.isForeground`, the service evaluates `window.__azolveNativeCall(...)` in the WebView and waits 1500 ms; if the page claims it, no second ring screen is drawn, and if the page is frozen/crashed/signed-out the OS takes over. A call can never be lost because the WebView was asleep.
- [x] `CallHost.jsx` registers `window.__azolveNativeCall`, tolerates a null socket, and de-duplicates a call that legitimately arrives twice (socket + push).
- [x] Notification Accept and Decline actions; `CallActionReceiver` declines without opening the app.
- [x] `direct_boot_ok: true` on call pushes so a call survives a reboot before first unlock; 45 s TTL.
- [x] Push re-registration on every foreground resume, and the native token poll extended to ~20 s so a cold start over mobile data no longer outlives the loop.
- [x] Settings → Notifications: five green/red status rows, each broken row carrying the exact Android dialog, plus "Test here" (local) and "Send test" (server → Firebase → phone).
- [x] Ops log `[push] call <id> -> user <id>: N device(s)` on every call push, so this can never again be diagnosed blind.
- [x] Verified the fix functionally: with the callee **online**, a call now logs `[push] call call_zaXwExKwejlC -> user u_YLqgqwJldQfy: 0 device(s)` — the push path runs even when the socket ring succeeded, which was impossible before.
- [x] Re-ran the two-user Playwright accept test for both types: video → `In call · 0:07` with remote audio+video; voice → `In call · 0:08` with remote audio. No regression to the online path.
- [x] Bump 1.1.19 / versionCode 29, rebuild web + APK + iOS zip.

## v1.1.20 — five reported issues (chat scroll, remote video, background audio, live translation, account UI)

### 1. Chat opened at the top instead of the latest message
- [x] Root cause: `Chats.jsx` called `requestAnimationFrame(scrollBottom)` *before* `finally { setLoading(false) }`, so it measured the 3×40px skeleton and scrolled an empty container. Nothing re-scrolled once the real messages mounted.
- [x] Fix: `useLayoutEffect` keyed on `[loading, id]` (runs after the message DOM exists), a `ResizeObserver` that keeps the view pinned while images/captions grow, and `pinnedRef` released only when the reader scrolls up (`scrollHeight - scrollTop - clientHeight < 90`). `loadOlder()` preserves the reading position.
- [x] Verified: `scripts/test-chat-scroll.py` — 60-message DM opens with `gap: 0` and stays `gap: 0` after 2.5 s.

### 2. Remote video not visible on a video call
- [x] Root cause A: `pc.ontrack` fires while the stage is still on the ringing screen; the remote `<video>` only mounts at `connecting`/`active`, so `remoteRef.current` was null and the stream attached to nothing. Audio worked because the `<audio>` sink is always mounted.
- [x] Root cause B (introduced and caught this session): the `remoteHasVideo` state + its re-attach effect sat *below* the `phase === 'ended'` / `'incoming'` early returns. Accepting a call changed the hook count → React #310 → the callee's screen went blank on accept.
- [x] Fix: both hooks moved above the early returns; re-attach effect keyed on `showRemoteVideo`; `ontrack` sets `remoteHasVideo` with an `ended` listener; "· their camera is off" hint when the peer sends no video.
- [x] Verified: `scripts/test-call-remote-video.py` — full-screen remote `<video>` has a live `srcObject` with real intrinsic size on **both** peers (480×270 / 320×180); callee reaches `In call · 0:05` instead of blanking.

### 3. Audio stops reaching the other side when the app window is closed
- [x] Root cause: `MainActivity.onPause()` unconditionally called `web.onPause()` + `pauseTimers()`, freezing the WebView mid-call (socket heartbeat, caption loop and the mic stream the `RTCPeerConnection` reads all suspended).
- [x] Fix: new `CallForegroundService` (`foregroundServiceType="microphone|camera"`, ongoing "Call with X" notification) + `MainActivity.inCall` flag so `onPause()` skips the freeze while a call is live. JS calls `AzolvePush.setInCall(true,{video,peer})` on connect and `false` on cleanup.
- [x] Manifest: `FOREGROUND_SERVICE_MICROPHONE`, `FOREGROUND_SERVICE_CAMERA`, service declared `exported=false`, `foregroundServiceType=0xc0`.
- [x] APK verified: service in dex, both permissions, `0xc0` type. **Device-only confirmation outstanding** — needs a physical phone: start a call, background the app, confirm the peer still hears audio and the ongoing notification is present.

### 4. Live translation not working during video calls
- [x] Root cause A (real, internal): `peerLinesRef` was used twice in the echo guard in `CallStage.jsx` but **never declared**, so every caption attempt threw `peerLinesRef is not defined`, the engine reported itself unavailable, and the badge read "Live unavailable". Fixed by declaring `const peerLinesRef = useRef(new Map())`. Badge now reads `Live · EN → EN`.
- [x] Root cause B (external): the `GEMINI_API_KEY` is free tier and rate-limited. Direct call to `gemini-3.5-transcribe` returns **HTTP 429 RESOURCE_EXHAUSTED**, `limit: 3` requests/minute. No `OPENAI_API_KEY` configured.
- [x] Fix: `livecaption.js` now tries the on-device engine first everywhere, with exponential backoff (4 s → 60 s) and fallback to the device engine on server error, so it degrades honestly instead of silently failing.
- [ ] **BLOCKED ON USER**: raise the Gemini quota/billing, supply a fresh `GEMINI_API_KEY`, or add an `OPENAI_API_KEY` (Whisper) for server transcription.

### 5. Account page UI
- [x] Redesigned `Profile.jsx` + `styles-ux.css`: cover scrim, 88px avatar with a camera badge for self, country tag, tappable stat buttons (Posts/Followers/Following), a new "Your account" card (Settings, Notifications, Language & translation, Appearance, Data & account, red Log out) with "Joined March 2024" style dates, labelled segmented tabs with `role=tablist`, highlights header + scroller, and a proper empty state with a "Create a post" CTA.
- [x] Verified visually: `scripts/shot-account.py` screenshots at 390×844, light + dark, top + scrolled.

### Build
- [x] Bump 1.1.20 / versionCode 30 (Android), CURRENT_PROJECT_VERSION 30 / MARKETING_VERSION 1.1.20 (iOS), UA string.
- [x] Rebuilt **live** APK (`APP_URL=https://azolve-chat.onrender.com`, no demo data) + iOS zip.
- [x] Verified: `versionCode 30` / `1.1.20`, live URL in dex, no "Demo data" string, `CallForegroundService` present.

## v1.1.21 — Privacy UI + blank Notifications screen

### 6. Settings → Notifications went blank
- [x] Root cause: `NativePushPanel` called six functions that were **never written and never imported** — `isNativeShell`, `nativeStatus`, `fcmStatus`, `testLocalNotification`, `openNotificationSettings`, `openFullScreenSettings`, `requestBatteryExemption`. `isNativeShell()` threw a `ReferenceError` on the first render inside the Android shell, React unmounted the tree, and the user saw a white screen. A desktop browser never hit it because `isNativeShell()` is false there and the other panel renders — which is why it looked like an APK-only bug.
- [x] Implemented all of them in `lib/fcm.js` against the real `AzolvePush` bridge (`status()`, `testNotification()`, `openNotificationSettings()`, `openFullScreenSettings()`, `requestBatteryExemption()`), parsing the Java JSON and never throwing: a missing bridge or malformed JSON degrades to "unavailable" instead of crashing.
- [x] Imported `isNativeShell` from `lib/shell.js` and the new helpers into `Settings.jsx`.
- [x] Added `components/ErrorBoundary.jsx` and wrapped the settings body (keyed on the section) so no single panel can ever blank the app again — it shows the failing screen, the reason, "Try again" and "Go back".
- [x] Verified: `scripts/test-settings-fix.py` injects a fake `window.AzolvePush` (exactly what the shell does) before load, opens Notifications and asserts real rows render (`blank=False crashed=False has_rows=True`).

### 5. Privacy UI
- [x] Replaced one card of raw `<select>` dropdowns with an at-a-glance summary ("Your profile is visible to everyone · Last seen is shared with your contacts") and three grouped cards: Who can see you, Activity, Account protection.
- [x] Each setting is now a `PrivacyChoice` row: title, a plain-English consequence, and the options as tappable pills (`role=radiogroup`/`radio`, `aria-checked`) — no hidden alternatives.
- [x] Fixed `Switch` itself: it rendered **only** the toggle and put the label in `aria-label`, so every labelled toggle in Settings and Onboarding appeared with no text. It now renders a labelled row with an optional `hint`, and stays a bare toggle when no label is passed (chat settings rows).
- [x] Verified: 3 choice rows, 9 pills, clicking "Only me" sticks (`pill_click=True`); screenshots light mode at 390×844.
- [x] Bottom padding added to `.ux-set-pad` so the last card is never trapped behind the fixed nav.

### Build
- [x] Bump 1.1.21 / versionCode 31 (Android), CURRENT_PROJECT_VERSION 31 / MARKETING_VERSION 1.1.21 (iOS), UA string.
- [x] Rebuilt live APK (no demo data) + iOS zip; verified `versionCode 31` / `1.1.21`, `demo:0`, privacy + boundary code present in the bundle.

## v1.1.22 — Settings rendered "under" Profile + Account page pass

### 1. "The Settings page is rendering under the Profile window"
- [x] **Root cause:** the new "Your account" card on Profile passed `to: 'settings'`, but the second argument of `navigate(page, param)` is a Settings **section id**, not a page name. `'settings'` is not in `SECTIONS`, so `bodies['settings']` was `undefined` and the screen rendered a back-header reading "Settings" with **nothing underneath it**. The user read that empty page as Settings stuck underneath Profile.
- [x] `to: 'settings'` → `to: null` for the Settings row; `onClick` now calls `navigate('settings', row.to || undefined)`.
- [x] **Second guard:** `useState(route?.param || null)` accepted any string. Now `initialSec` only accepts ids that exist in `SECTIONS`, plus a `useEffect` on `route?.param` so Profile → Language (a real section) still jumps straight into it while the screen stays mounted.
- [x] **Third guard:** body render is now `bodies[sec] || menu` — an unknown id can never again produce a blank screen.
- [x] Verified by screenshot: the account-card Settings row now opens the real Settings menu (`dbg-3-fromcard.png`).

### 2. Content bleeding under the floating nav
- [x] The bottom nav is an opaque floating pill (`bottom: calc(14px + safe-area)`, `height: 66px`, `z-index: 60`). Page content scrolled through the **transparent gap beneath it**, so stray text appeared below the pill.
- [x] Added `.nav-scrim` (fixed, `height: calc(104px + safe-area)`, `pointer-events: none`, `z-index: 55`) fading `--bg` → transparent, hidden at `min-width: 900px`.

### 3. Account page (Profile + Settings → Account)
- [x] **Settings → Account** rewritten as an identity-first editor: `.ux-ac-hero` (avatar 76 with camera badge + hidden file input, name, @username, email), `.ux-ac-card` "Your details", fields for Display name (40-char counter), Bio (160-char counter), Country + Mood in a 2-col grid, language `<select>`, and a save block with "Save changes" + "View my profile".
- [x] Character counters fixed — they were absolutely positioned at `bottom:-14px` (under the input); now `top:13px; right:2px` on the label line.
- [x] Language dropdown read "English — English"; now collapses when `native === label`.
- [x] **Profile page:** mood chip added to the tag row, `.ux-pf-cover-fallback` replaced the flat two-colour ramp (hard edge) with a multi-stop mesh gradient, and an `isMe`-only `.ux-pf-nudge` "Finish your profile" card that lists only what is genuinely missing and disappears once filled.
- [x] `Switch` now renders its label + hint (it previously rendered only the toggle and put the label in `aria-label`, so every labelled toggle was a floating switch with no text).
- [x] Screenshots reviewed in light and dark: `acc2-{light,dark}-{top,mid,bot}.png`, `acc3-settings-{top,bot}.png`.

### Build
- [x] Bump 1.1.22 / versionCode 32 (Android), CURRENT_PROJECT_VERSION 32 / MARKETING_VERSION 1.1.22 (iOS), UA string.
- [x] Rebuilt live APK with `APP_URL=https://azolve-chat.onrender.com` (never omit — the script defaults to offline demo mode). Verified `versionCode 32` / `1.1.22`, `demo:0`, `APP_URL` in BuildConfig, and the new `ux-pf-nudge` / `nav-scrim` / `ux-ac-hero` / `screen crashed` markers present in the bundle.
- [x] iOS zip rebuilt (`outputs/AZOLVE-CHAT-iOS-1.1.22.zip`).

## v1.1.23 — Live translation moved off Gemini onto Groq

### Why
- Gemini's free tier allows **3 requests/minute** and returned `HTTP 429 RESOURCE_EXHAUSTED` part-way through a call, so captions died after a sentence or two. The user could not get billing enabled on that key.
- Groq Whisper free tier: **20 requests/min, 7,200 audio-seconds/hour, 28,800/day** (~8 hours of audio). Paid rate is **$0.04/hour** for `whisper-large-v3-turbo` (verified on Groq's own docs), vs Gemini's per-token audio billing.

### Server
- [x] `server/services/speech.js`: refactored the Whisper call into one OpenAI-compatible helper (`whisperListen`) now shared by Groq and OpenAI; added `groqListen` with `whisper-large-v3-turbo` → `whisper-large-v3` fallback that does **not** retry on 401/403/429 (a second model id fails identically).
- [x] Provider order is now **Groq → OpenAI → Gemini**. Gemini is demoted to last resort and documented as such.
- [x] Added `hasSpeechProvider()` so `/api/calls/live/status` reports `canTranscribe` from one source of truth instead of an inline env check.
- [x] A 429 now returns `reason: 'quota'` with a plain-English detail instead of a generic `provider-failed`.
- [x] `server/services/translate.js`: added a `groq` translation provider (Llama, JSON mode) and inserted it into the default chain **before** the keyless MyMemory fallback, so real captions are never served by a public demo API.
- [x] `server/services/integrations.js`: Groq row now names both the chat model and the speech model; translation chain updated.
- [x] `.env.example`: documented `GROQ_MODEL`, `GROQ_TRANSCRIBE_MODEL`, `GROQ_TRANSLATE_MODEL`, `GROQ_BASE_URL`.

### Client
- [x] `CallStage.jsx`: a failed caption attempt was silent apart from the badge going grey. Added `LIVE_REASON` mapping (`quota`, `no-speech-provider`, `provider-failed`, `unsupported`, `no-mic`, `empty-audio`) to real sentences, a `Live busy · retrying` badge state, and a `.ux-call-live-note` line under the badge that says what actually went wrong.

### Verification
- [x] `scripts/test-groq-speech.mjs` — mock Groq server speaking the real wire protocol, real WAV through the pipeline: **15/15 checks pass** (bearer auth, multipart, model id, language hint, RIFF bytes present, transcript parsed, translation via Groq JSON mode, `engine` names `groq:whisper-large-v3-turbo`).
- [x] 429 path returns `{ok:false, reason:'quota'}`; no-key path returns `{ok:false, reason:'no-speech-provider'}`.
- [x] Re-ran `scripts/test-settings-fix.py`: `notifications_ok=True privacy_ok=True pill_click=True` — no regression.
- [x] APK `versionCode 33` / `1.1.23`, `demo:0`, `APP_URL` = live URL, new caption text present in the bundle.

### Action required from the user
- Add `GROQ_API_KEY` in Render → Environment (free at console.groq.com). Nothing else needs to change; the app picks it up on the next boot and `/api/calls/live/status` flips `canTranscribe` to true.

### v1.1.23 follow-up — real Groq key wired and verified
- [x] Added `GROQ_API_KEY` to the Render service (`srv-dc06qdcs728c73ckquh0`) via the Render API.
- [x] **Found and fixed a real blocker:** `llama-3.3-70b-versatile` returns *"does not exist or you do not have access"* on this account. Available chat models are `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.x-27b`, `allam-2-7b`. Defaults changed to `openai/gpt-oss-120b` (assistant) and `openai/gpt-oss-20b` (translation, faster).
- [x] Verified against the **real** Groq API with **real audio** (6s espeak clip): `whisper-large-v3-turbo` transcribed it and translated to **hi / gu / ar** in **579–735 ms** each, all `ok:true`.
- [x] Verified the assistant path: `groq:openai/gpt-oss-120b`, 348 ms, correct Gujarati output.
- [x] Verified provider precedence with **both** keys set (as on Render): engine resolves to `groq:whisper-large-v3-turbo` and Gemini's invalid key is never called.
- [x] Confirmed `GROQ_API_KEY` present on Render and commit `2be2e97` deployed live.
- [x] `web/dist-demo` untracked + gitignored (it is a build artifact `build-android.sh` regenerates); verified a clean build still succeeds.
- [ ] Known limitation: Whisper's Hindi/Gujarati accuracy is weaker than English on synthetic audio. Re-test with real human speech; if Indic accuracy is still poor, Sarvam AI is the targeted alternative.

---

## v1.1.24 — Follow redirect, hidden Save button, invisible chat composer

All three were reproduced with Playwright at 390x844 **before** any code changed.

- [x] **Bug 1 — Follow redirected to Discover.** `Explore.jsx` "Suggested for you" cards rendered `<button onClick={() => navigate('people')}>Follow</button>`: it never called the follow API, it only navigated. Now `toggleFollow(u)` calls `API.follow(u.id)`, flips the label optimistically, trusts the server's `{following}` answer, rolls back on error, and **never navigates**. The card list now comes from `API.suggestions()`, which already excludes people you follow, so a tap can never accidentally unfollow.
- [x] **Bugs 2 & 3 — shared root cause found.** `.app > :not(.rail) { position: relative; z-index: 1 }` in `styles-v3.css` also matched `.nav-scrim`, overriding its `position: fixed`. The 104px scrim therefore became a **flex child**, so `.main` was 740px instead of 844px and clipped its overflow. Everything anchored to the bottom of a screen lost its last 104px:
  - the chat composer (`742–844`) was clipped away entirely — `elementFromPoint` over the textarea returned `DIV.app`, so it could not be seen *or* focused;
  - the edit-profile Save button (`752–804`) was clipped the same way. `.ux-edit` is `position:fixed` but `.page-wrap` has a leftover `transform` from `pageIn`, which makes `.page-wrap` its containing block — 740px, not the viewport.
- [x] Fixed the selector at the source: `.app > :not(.rail):not(.nav-scrim):not(.mobile-nav)`. Added a defensive `.app > .nav-scrim { position: fixed; ... }` in `styles-ux.css` (loaded last) and `.chat-pane, .chat-list-pane { height: 100% }` so they fill their parent instead of assuming `100dvh`.
- [x] The nav scrim is now hidden whenever the nav is hidden (`has-active` chat, `.ux-edit`, `.ux-ai`) — there is nothing to fade under a nav that is not there.
- [x] **Edit profile:** added a header **Save** button (`type="submit" form="ux-edit-form"`) so there is always a save action on screen before scrolling; the footer "Save changes" stays as the primary action.
- [x] **AI screen:** hiding the nav there (it is a full-screen conversation) keeps its composer above the fold — previously it ended up behind the floating pill once `.main` grew to full height.

### Verification (Playwright, real accounts, real DM, real API)
- [x] Follow: URL stays `#/explore`, `POST /api/users/:id/follow` fires, label goes `Follow → Following → Follow` over two taps.
- [x] Chat: textarea receives focus, typing works, Enter sends, message appears in the thread, textarea clears. `elementFromPoint` over the textarea is `TEXTAREA` at 390x844, 390x700, 360x640, 412x915 and 390x500.
- [x] Edit profile: Save is the topmost hit element at 390x844, 390x700 and 360x640; header Save saves, sheet closes, bio persists on the profile.
- [x] Sweep of chats / explore / people / communities / profile / settings / ai: `mainH` 844 everywhere, no page errors, no body overflow.
- [x] APK `versionCode 34` / `1.1.24`, `demo:0`, bundle `index-DZlF_uiK.js` matches the web build, `APP_URL` = live URL, fixes present in the packaged CSS/JS.
- [x] iOS zip `1.1.24` (build 34) with the same bundle hash.

---

# v1.1.25 — Request 12

## Issue 3 — Multiple progress indicators on the call screen
- [x] Remove the `.ux-call-phase` overlay pill from the ringing/active screen (it sits at top 84px and overlaps the header)
- [x] Stop repeating `statusText` inside `.ux-call-audio .who small` (keep only the ringing dots)
- [x] Stop repeating "Ringing… Ns left" in `.ux-call-note` (only show for connected calls)
- [x] Hide the "Live translation" badge text when live is off (icon-only compact toggle)
- [x] Hide the "Camera off" PiP during ringing so it cannot sit over the top-right controls

## Issue 2 — Notifications hub (likes, stories, connection requests)
- [x] Build `web/src/pages/Notifications.jsx` backed by `API.notifications()` + `API.contactRequests()`
- [x] Accept / decline connection requests inline
- [x] Mark all read, clear all, live refresh on `notification:new`
- [x] Add `case 'notifications'` to `AppShell.jsx` switch + `SCREEN_LABEL`

## Issue 1 — Calling notifications
- [x] Write a `notifications` row for missed / declined calls in `server/realtime.js`
- [x] Render call notifications in the hub with the phone icon

## Ship
- [x] Reproduce + verify in browser (Playwright) before/after
- [x] Bump 1.1.25 / versionCode 35 / iOS build 35
- [x] Rebuild APK + iOS zip, verify bundle hash + markers
- [x] Commit, push, poll Render for 1.1.25, deliver

## v1.1.26 — Request 13: ring a closed/backgrounded app

- [x] Reproduce the push failure against the real FCM API with the live service account
- [x] Root cause: `android.ttl` was the number `45000`; FCM v1 requires a Duration string. Every call push was rejected with INVALID_ARGUMENT before reaching any device
- [x] Stop deleting device tokens on generic INVALID_ARGUMENT (only UNREGISTERED / 404 / "not a valid registration token")
- [x] Log the real FCM rejection reason so this is never diagnosed blind again
- [x] Carry title/body inside the call data map so the ring screen names the caller
- [x] Add APNs priority 10 / content-available for iOS data-only calls
- [x] Do not finish a call when push reports zero sends — ring out and record a missed call
- [x] Do not cache a failed firebase-config fetch for the whole session
- [x] Verify locally: offline peer -> call:ringing only, no call:unavailable, token retained
- [x] Bump 1.1.26 / versionCode 36 / iOS build 36; rebuild APK + iOS zip
- [x] Commit, push, Render live on 1.1.26, live bundle == APK bundle
