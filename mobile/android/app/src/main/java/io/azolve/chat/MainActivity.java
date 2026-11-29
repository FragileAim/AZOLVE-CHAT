package io.azolve.chat;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.view.WindowManager;
import android.os.Bundle;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.webkit.ConsoleMessage;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import android.app.Activity;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * AZOLVE CHAT — native Android shell.
 *
 * The whole product is the React bundle in assets/www. This Activity exists to give that
 * bundle the things a browser tab cannot: camera + microphone permissions, media autoplay,
 * a file chooser for attachments, hardware back-button navigation and a real launcher icon.
 */
public class MainActivity extends Activity {

    /**
     * Bundled, fully offline build (VITE_DEMO=1) used when no live server is configured.
     *
     * It is served from a virtual https origin rather than file://. Vite emits ES
     * modules, and a WebView refuses to load a module (or its stylesheet) from a
     * file:// page — "blocked by CORS policy: Cross origin requests are only
     * supported for protocol schemes: http, https…". That left the app showing
     * only the static "AZOLVE CHAT" splash forever: the page finished loading, so
     * the native splash was dismissed, but the bundle never executed.
     */
    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private static final String LOCAL_URL = "https://" + ASSET_HOST + "/index.html";
    /** Everything the bundled build needs lives under assets/www. */
    private static final String ASSET_ROOT = "www";
    /** How long to wait for the React root to fill before admitting failure. */
    private static final long RENDER_WATCHDOG_MS = 15000;
    /**
     * Live server URL injected at build time:
     *   ./gradlew assembleDebug -PappUrl=https://your-app.onrender.com
     * Empty means "run the bundled offline build".
     */
    private static final String LIVE_URL = BuildConfig.APP_URL;
    private static final int REQ_PERMS = 4101;
    private static final int REQ_FILE = 4102;
    /** Quiet retries of the first navigation while the reconnect card is up. */
    private static final long AUTO_RETRY_MS = 7000;
    private static final int MAX_AUTO_RETRIES = 8;

    /* The live instance, so bridges can reach the page without holding a
       Context that outlives the Activity. */
    public static MainActivity current;

    /**
     * True between onResume and onPause.
     *
     * A call push consults this: if the app is genuinely on screen the page
     * rings, and only if the page fails to claim the call does the OS raise the
     * native ring screen. Without this flag a call that arrived while the user
     * was already looking at the app would launch a second, native ring screen
     * on top of the live call stage.
     */
    public static volatile boolean isForeground;
    /** True between the page telling us a call started and it ending. */
    public static volatile boolean inCall;

    private WebView web;
    private TtsBridge tts;
    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingWebPermission;
    private View splash;
    private View errorBox;
    private boolean firstLoadDone;
    private int retryAttempts;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = this;

        /* A call notification can start this activity while the phone is locked
           or the screen is off. Without these the WebView window is drawn behind
           the keyguard and the user sees a blank screen. The ring itself is
           IncomingCallActivity's job; this is the second half of the handoff,
           after Accept. */
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF07070C);
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
        setContentView(root);

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);

        /* Firebase has to be up before the page loads so a token exists by the
           time the app asks for one. A failure here is not fatal: the app works
           without push, it just will not ring when closed. */
        try {
            com.google.firebase.FirebaseApp.initializeApp(this);
            AzolveMessagingService.ensureChannels(this);
        } catch (Throwable t) {
            android.util.Log.w("AzolvePush", "Firebase init failed: " + t.getMessage());
        }

        /* Push bridge. The page calls window.AzolvePush.getToken() etc. */
        web.addJavascriptInterface(new PushBridge(this), "AzolvePush");

        /* Native text-to-speech. Android WebView has no usable speechSynthesis
           voices, so "tap to hear" was failing with "this browser has no speech
           engine". The phone's own TTS engine is used instead. */
        try {
            tts = new TtsBridge(this);
            web.addJavascriptInterface(tts, "AzolveTts");
        } catch (Throwable t) {
            android.util.Log.w("AzolveTts", "TTS bridge unavailable: " + t.getMessage());
        }

        /* Android 13+ requires the runtime notification permission before any
           notification can be posted. Asking on first launch is the only time
           the prompt makes sense. */
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 7001);
        }
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUserAgentString(s.getUserAgentString() + " AzolveChatApp/1.1.21");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            s.setSafeBrowsingEnabled(true);
        }

        web.setBackgroundColor(0xFF07070C);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);

        /* The backend is a Render free instance that sleeps after ~15 minutes idle.
           A cold start takes 30-60 seconds. Without this overlay the WebView shows
           Chromium's "Webpage not available" page, which looks like a broken app
           rather than a server waking up. */
        splash = buildSplash();
        errorBox = buildErrorBox();
        root.addView(splash, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
        root.addView(errorBox, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
        errorBox.setVisibility(View.GONE);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                firstLoadDone = true;
                if (splash != null) splash.setVisibility(View.GONE);
                watchForBlankApp();
            }

            /**
             * Serves the bundled build over https so the module graph is same-origin.
             * Returning null lets the request go to the network untouched, which is
             * what the live-server mode needs.
             */
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null || !ASSET_HOST.equals(uri.getHost())) return null;
                String path = uri.getPath();
                if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
                return assetResponse(path);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, android.webkit.WebResourceError error) {
                // Only a failed top-level navigation is worth interrupting the user for.
                if (request != null && !request.isForMainFrame()) return;
                if (firstLoadDone) return;
                if (splash != null) splash.setVisibility(View.GONE);
                if (errorBox != null) errorBox.setVisibility(View.VISIBLE);
                /* A cold start on a sleeping host used to mean an error card
                   until the user tapped "Try again". Retry on our own instead. */
                scheduleAutoRetry();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                String scheme = uri.getScheme() == null ? "" : uri.getScheme();
                String host = uri.getHost() == null ? "" : uri.getHost();
                String path = uri.getPath() == null ? "" : uri.getPath();

                /* Google refuses to draw its consent screen inside an embedded
                   WebView and answers with "disallowed_useragent". Hand the
                   sign-in start off to the real browser before it ever loads
                   here. Intercepting the start URL as well as Google's own
                   hosts matters: not every WebView build reports a server
                   redirect through this callback, and if the redirect is
                   missed the consent page opens inside the shell and fails. */
                boolean googleAuthStart = path.startsWith("/api/auth/oauth/google/start");
                boolean googleHost = host.endsWith("accounts.google.com") || host.endsWith("accounts.youtube.com");
                if (request.isForMainFrame() && (googleAuthStart || googleHost)) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, uri));
                    } catch (Exception ignored) { }
                    return true;
                }
                // Keep the app inside the WebView; hand external links to the system browser.
                if (scheme.equals("http") || scheme.equals("https") || scheme.equals("file")) {
                    return false;
                }
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) { }
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    List<String> needed = new ArrayList<>();
                    for (String r : request.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) needed.add(Manifest.permission.RECORD_AUDIO);
                        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) needed.add(Manifest.permission.CAMERA);
                    }
                    if (needed.isEmpty()) { request.grant(request.getResources()); return; }
                    List<String> missing = new ArrayList<>();
                    for (String p : needed) {
                        if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
                    }
                    if (missing.isEmpty()) {
                        request.grant(request.getResources());
                    } else {
                        pendingWebPermission = request;
                        requestPermissions(missing.toArray(new String[0]), REQ_PERMS);
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = cb;
                try {
                    Intent intent = params.createIntent();
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    startActivityForResult(Intent.createChooser(intent, "Select file"), REQ_FILE);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                android.util.Log.d("AzolveWeb", m.message() + " @" + m.lineNumber());
                return true;
            }
        });

        // Ask up-front so the first call does not stall on a permission dialog.
        List<String> ask = new ArrayList<>();
        for (String p : new String[]{Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO}) {
            if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) ask.add(p);
        }
        if (!ask.isEmpty()) {
            requestPermissions(ask.toArray(new String[0]), REQ_PERMS);
        }

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            /* A cold start can be caused by tapping an incoming-call
               notification. In that case the first URL must already carry
               ?answer=<callId>, otherwise the app boots to the home screen and
               the call is never joined — which is exactly the "screen goes
               blank when I receive a call" report. */
            String callUrl = callUrlFromIntent(getIntent());
            web.loadUrl(callUrl != null ? callUrl
                    : (LIVE_URL != null && LIVE_URL.length() > 0 ? LIVE_URL : LOCAL_URL));
        }

        /* The app may have been launched *by* the Google return trip, in which
           case the session is already sitting in the intent. */
        handleOAuthIntent(getIntent());
    }

    /**
     * Turn an incoming-call notification tap into a URL the SPA understands.
     *
     * AzolveMessagingService puts `openCall`, `callId`, `fromId`, `type` and
     * `fromName` on the PendingIntent. Nothing used to read them: the app opened,
     * loaded the home screen, and CallHost never learned there was a call to
     * join. The visible result was a black WebView with no call UI.
     *
     * CallHost already knows how to answer from a URL — the service worker uses
     * the same `?answer=` contract — so the fix is to reuse it rather than add a
     * second code path.
     *
     * Returns null when this intent is not a call, so the caller can fall back
     * to the normal start URL.
     */
    private String callUrlFromIntent(Intent intent) {
        if (intent == null) return null;
        if (!intent.getBooleanExtra("openCall", false)) return null;
        String callId = intent.getStringExtra("callId");
        if (callId == null || callId.length() == 0) return null;

        String base = (LIVE_URL != null && LIVE_URL.length() > 0) ? LIVE_URL : LOCAL_URL;
        if (base.endsWith("/")) base = base.substring(0, base.length() - 1);

        String peer = intent.getStringExtra("fromId");
        String type = intent.getStringExtra("type");
        String name = intent.getStringExtra("fromName");

        StringBuilder sb = new StringBuilder(base);
        sb.append(base.contains("?") ? '&' : '?');
        /* The unique `r` forces a real navigation instead of a same-document
           hash change, so the bundle actually re-boots and reads the query. */
        sb.append("r=").append(System.currentTimeMillis());
        sb.append("&answer=").append(Uri.encode(callId));
        if (peer != null && peer.length() > 0) sb.append("&peer=").append(Uri.encode(peer));
        sb.append("&type=").append(Uri.encode(type == null ? "audio" : type));
        if (name != null && name.length() > 0) sb.append("&name=").append(Uri.encode(name));
        sb.append("#/calls");

        /* Consume the extras so a resume or a rotation cannot replay a call that
           is already over. */
        intent.removeExtra("openCall");
        intent.removeExtra("callId");
        return sb.toString();
    }

    /** Handle a call notification tapped while the Activity is already alive. */
    private void handleCallIntent(Intent intent) {
        String url = callUrlFromIntent(intent);
        if (url == null) return;
        /* The WebView is paused in onPause(); without this the call stage is
           queued but never painted, which reads as a blank screen. */
        web.resumeTimers();
        web.onResume();
        web.loadUrl(url);
    }

    /**
     * Replay an azolve://oauth?token=… deep link into the WebView.
     *
     * The browser that finished the Google exchange is a different process with
     * its own storage, so the session cannot simply appear in the app. Rewriting
     * the link into the normal `#/auth?token=…` fragment lets the SPA's existing
     * absorbOAuthFragment() store it — one code path for web and app, no second
     * implementation to drift out of sync.
     */
    private void handleOAuthIntent(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        Uri data = intent.getData();
        String scheme = data.getScheme() == null ? "" : data.getScheme().toLowerCase();
        String host = data.getHost() == null ? "" : data.getHost().toLowerCase();
        String path = data.getPath() == null ? "" : data.getPath();

        /* Two ways in: the verified App Link (https://…/oauth/app#token=…) and
           the legacy custom scheme (azolve://oauth?token=…). */
        boolean custom = "azolve".equals(scheme) && "oauth".equals(host);
        boolean appLink = "https".equals(scheme) && path.startsWith("/oauth/app");
        if (!custom && !appLink) return;
        if (LIVE_URL == null || LIVE_URL.length() == 0) return;

        /* An App Link carries the session in the fragment, the custom scheme in
           the query. Accept either, whichever is present. */
        String q = appLink ? data.getFragment() : data.getQuery();
        if (q == null || q.length() == 0) q = data.getQuery();
        if (q == null || q.length() == 0) q = data.getFragment();
        if (q == null || q.length() == 0) return;
        if (q.startsWith("?")) q = q.substring(1);

        String base = LIVE_URL.endsWith("/") ? LIVE_URL.substring(0, LIVE_URL.length() - 1) : LIVE_URL;
        /* The unique query is load-bearing. Navigating to the same URL with only
           a different hash is a same-document change: the bundle never re-runs,
           absorbOAuthFragment() never reads the token, and the person is left
           staring at the login form. A fresh query forces a real page load. */
        String target = base + "/?r=" + System.currentTimeMillis() + "#/auth?" + q;
        web.loadUrl(target);
        /* Consume it so a rotation or a resume does not replay a stale token. */
        intent.setData(null);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleOAuthIntent(intent);
        handleCallIntent(intent);
    }

    /**
     * Read a file out of assets/www and answer with the right MIME type. A wrong
     * type here is fatal for module scripts — WebView refuses to execute a module
     * unless it is served as JavaScript.
     */
    private WebResourceResponse assetResponse(String path) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Cache-Control", "no-cache");

        String rel = ASSET_ROOT + path;
        InputStream in = null;
        try {
            in = getAssets().open(rel);
        } catch (IOException missing) {
            /* Unknown path with no extension is an app route (hash routing means
               this is rare) — hand back index.html so the app can render it. */
            if (!path.contains(".")) {
                try {
                    in = getAssets().open(ASSET_ROOT + "/index.html");
                    return new WebResourceResponse("text/html", "utf-8", 200, "OK", headers, in);
                } catch (IOException ignored) { /* fall through to 404 */ }
            }
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers,
                    new ByteArrayInputStream(new byte[0]));
        }
        return new WebResourceResponse(mimeFor(path), "utf-8", 200, "OK", headers, in);
    }

    private String mimeFor(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html") || p.endsWith(".htm")) return "text/html";
        if (p.endsWith(".js") || p.endsWith(".mjs")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".webmanifest") || p.endsWith(".manifest")) return "application/manifest+json";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".gif")) return "image/gif";
        if (p.endsWith(".ico")) return "image/x-icon";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".woff")) return "font/woff";
        if (p.endsWith(".ttf")) return "font/ttf";
        if (p.endsWith(".mp3")) return "audio/mpeg";
        if (p.endsWith(".mp4")) return "video/mp4";
        if (p.endsWith(".wasm")) return "application/wasm";
        return "application/octet-stream";
    }

    /**
     * A page that "finishes loading" but renders nothing used to look identical to
     * a slow start: splash gone, blank screen, no way forward. Check that the React
     * root actually has content, and if it does not, say so and offer a retry.
     */
    private void watchForBlankApp() {
        web.postDelayed(() -> {
            if (errorBox != null && errorBox.getVisibility() == View.VISIBLE) return;
            web.evaluateJavascript(
                    "(function(){var r=document.getElementById('root');return r?r.childElementCount:0;})()",
                    value -> {
                        int count = 0;
                        try { count = Integer.parseInt(value.replaceAll("[^0-9]", "")); } catch (Exception ignored) { }
                        if (count > 0) return;
                        if (splash != null) splash.setVisibility(View.GONE);
                        if (errorBox != null) errorBox.setVisibility(View.VISIBLE);
                    });
        }, RENDER_WATCHDOG_MS);
    }

    /**
     * Branded first-paint screen.
     *
     * This used to be a *second* design stacked on top of the window-background
     * splash, which itself sat on top of the React splash and the `#preboot`
     * block in index.html — four different loading screens in a row, each with
     * its own layout. It now mirrors the React splash exactly (same wordmark,
     * same teal accent, same tagline, same thin progress line), so the handover
     * is invisible and the app looks like it is loading once, not four times.
     */
    private View buildSplash() {
        FrameLayout box = new FrameLayout(this);
        box.setBackgroundColor(0xFF07070C);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER_HORIZONTAL);

        TextView word = new TextView(this);
        word.setText("AZOLVE");
        word.setTextColor(0xFFFFFFFF);
        word.setTextSize(34f);
        word.setTypeface(null, android.graphics.Typeface.BOLD);
        word.setLetterSpacing(0.22f);
        word.setGravity(Gravity.CENTER);

        TextView sub = new TextView(this);
        sub.setText("CHAT");
        sub.setTextColor(0xFF18E0C8);
        sub.setTextSize(13f);
        sub.setLetterSpacing(0.52f);
        sub.setGravity(Gravity.CENTER);
        sub.setPadding(0, dp(6), 0, 0);

        TextView tag = new TextView(this);
        tag.setText("Every language. One conversation.");
        tag.setTextColor(0xFF8A8AA0);
        tag.setTextSize(12f);
        tag.setGravity(Gravity.CENTER);
        tag.setPadding(0, dp(18), 0, 0);

        /* A 2dp indeterminate line reads as "working" without the chunky spinner
           that made the old screen look like a system dialog. */
        ProgressBar line = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        line.setIndeterminate(true);
        LinearLayout.LayoutParams lpBar = new LinearLayout.LayoutParams(dp(120), dp(2));
        lpBar.topMargin = dp(26);

        col.addView(word);
        col.addView(sub);
        col.addView(tag);
        col.addView(line, lpBar);

        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.CENTER;
        box.addView(col, lp);
        return box;
    }

    /**
     * Shown only when the very first navigation fails.
     *
     * The old copy told the user the app "may be waking up — on the free tier
     * that can take up to a minute", which leaked hosting details and made the
     * product look like a hobby project. It also had no automatic retry, so a
     * 40-second cold start meant staring at an error until you tapped a button.
     * Now it retries on its own and says nothing about the infrastructure.
     */
    private View buildErrorBox() {
        FrameLayout box = new FrameLayout(this);
        box.setBackgroundColor(0xFF07070C);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER_HORIZONTAL);
        int pad = dp(32);
        col.setPadding(pad, 0, pad, 0);

        TextView mark = new TextView(this);
        mark.setText("AZOLVE");
        mark.setTextColor(0xFFFFFFFF);
        mark.setTextSize(20f);
        mark.setTypeface(null, android.graphics.Typeface.BOLD);
        mark.setLetterSpacing(0.22f);
        mark.setGravity(Gravity.CENTER);

        TextView msg = new TextView(this);
        msg.setText("Reconnecting…");
        msg.setTextColor(0xFFE8E8F0);
        msg.setTextSize(16f);
        msg.setGravity(Gravity.CENTER);
        msg.setPadding(0, dp(22), 0, 0);

        TextView hint = new TextView(this);
        hint.setText("AZOLVE CHAT is having trouble reaching your workspace. "
                + "Check your connection — this screen will continue on its own.");
        hint.setTextColor(0xFF8A8AA0);
        hint.setTextSize(13f);
        hint.setGravity(Gravity.CENTER);
        hint.setLineSpacing(dp(4), 1f);
        hint.setPadding(0, dp(10), 0, 0);

        TextView retry = new TextView(this);
        retry.setText("Try again");
        retry.setTextColor(0xFFFFFFFF);
        retry.setTextSize(16f);
        retry.setTypeface(null, android.graphics.Typeface.BOLD);
        retry.setGravity(Gravity.CENTER);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0xFF6D5EF8);
        bg.setCornerRadius(dp(12));
        retry.setBackground(bg);
        LinearLayout.LayoutParams rp = new LinearLayout.LayoutParams(dp(170), dp(46));
        rp.topMargin = dp(26);
        retry.setOnClickListener(v -> retryFirstLoad());

        col.addView(mark);
        col.addView(msg);
        col.addView(hint);
        col.addView(retry, rp);

        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.CENTER;
        box.addView(col, lp);
        return box;
    }

    /** One place that knows how to restart the first navigation. */
    private void retryFirstLoad() {
        if (errorBox != null) errorBox.setVisibility(View.GONE);
        if (splash != null) splash.setVisibility(View.VISIBLE);
        firstLoadDone = false;
        web.loadUrl(LIVE_URL != null && LIVE_URL.length() > 0 ? LIVE_URL : LOCAL_URL);
    }

    /**
     * Retry the first navigation on a backoff while the error card is up.
     *
     * A server that has gone to sleep answers nothing for 30-60 seconds. Making
     * the person tap "Try again" six times is not a recovery strategy; retrying
     * quietly is. The card stays visible so there is still something to read,
     * and the button remains as a manual override.
     */
    private void scheduleAutoRetry() {
        if (retryAttempts >= MAX_AUTO_RETRIES) return;
        retryAttempts++;
        web.postDelayed(() -> {
            if (firstLoadDone) return;
            if (errorBox == null || errorBox.getVisibility() != View.VISIBLE) return;
            web.loadUrl(LIVE_URL != null && LIVE_URL.length() > 0 ? LIVE_URL : LOCAL_URL);
        }, AUTO_RETRY_MS);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode != REQ_PERMS) return;
        if (pendingWebPermission != null) {
            List<String> grant = new ArrayList<>();
            for (int i = 0; i < permissions.length; i++) {
                if (results[i] == PackageManager.PERMISSION_GRANTED) {
                    if (permissions[i].equals(Manifest.permission.RECORD_AUDIO)) grant.add(PermissionRequest.RESOURCE_AUDIO_CAPTURE);
                    if (permissions[i].equals(Manifest.permission.CAMERA)) grant.add(PermissionRequest.RESOURCE_VIDEO_CAPTURE);
                }
            }
            if (grant.isEmpty()) pendingWebPermission.deny();
            else pendingWebPermission.grant(grant.toArray(new String[0]));
            pendingWebPermission = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            if (filePathCallback == null) return;
            Uri[] out = null;
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    out = new Uri[n];
                    for (int i = 0; i < n; i++) out[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    out = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(out);
            filePathCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        // Let the web app close a modal / leave a chat first.
        web.evaluateJavascript(
                "(function(){try{return window.__azolveBack ? window.__azolveBack() : 'no';}catch(e){return 'no';}})()",
                value -> {
                    boolean handled = value != null && value.contains("true");
                    if (handled) return;
                    if (web.canGoBack()) web.goBack();
                    else moveTaskToBack(true);
                });
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        web.saveState(out);
    }

    @Override
    protected void onPause() {
        super.onPause();
        isForeground = false;
        /* A call must survive being backgrounded. web.onPause() and
           pauseTimers() freeze the page: the socket stops heart-beating, the
           caption loop stops, and the microphone stream the peer connection is
           reading is suspended — which is why the other person went silent the
           moment the app was closed. While a call is running the page keeps
           executing and CallForegroundService keeps the process alive. */
        if (CallForegroundService.running || inCall) {
            android.util.Log.i("AzolveCall", "onPause during a call: keeping the WebView alive");
            return;
        }
        web.onPause();
        web.pauseTimers();
    }

    @Override
    protected void onResume() {
        super.onResume();
        isForeground = true;
        web.resumeTimers();
        web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (current == this) current = null;
        if (tts != null) { tts.shutdown(); tts = null; }
        if (CallForegroundService.running) CallForegroundService.stop(this);
        inCall = false;
        if (web != null) {
            web.loadUrl("about:blank");
            web.destroy();
        }
        super.onDestroy();
    }

    /**
     * Called from the page when a call starts and ends.
     *
     * <p>Two things have to happen together: a foreground service so Android
     * does not freeze or reclaim the process, and a flag so onPause() knows not
     * to pause the WebView. Either one alone leaves the microphone dead.
     */
    public void setInCall(boolean active, boolean video, String peer) {
        inCall = active;
        if (active) {
            CallForegroundService.start(this, video, peer);
        } else {
            CallForegroundService.stop(this);
        }
    }

    /** Run a snippet in the page. Used by the native bridges to report back. */
    public void evalJs(String js) {
        try {
            if (web != null) web.evaluateJavascript(js, null);
        } catch (Throwable ignored) { /* page is gone */ }
    }

    /** Run a snippet and read its result. Used to let the page claim a push. */
    public void evalJsWithResult(String js, ValueCallback<String> cb) {
        try {
            if (web != null) web.evaluateJavascript(js, cb);
            else if (cb != null) cb.onReceiveValue("null");
        } catch (Throwable ignored) {
            if (cb != null) {
                try { cb.onReceiveValue("null"); } catch (Throwable ignored2) { /* page gone */ }
            }
        }
    }
}
