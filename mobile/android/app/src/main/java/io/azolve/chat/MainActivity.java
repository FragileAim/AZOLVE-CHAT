package io.azolve.chat;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.DownloadManager;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.NetworkInfo;
import android.net.Uri;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.os.Build;
import android.view.WindowManager;
import android.os.Bundle;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.URLUtil;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.view.ViewGroup;
import android.graphics.Bitmap;

import android.app.Activity;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayDeque;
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

    /** Called by CallActionReceiver for the in-call notification buttons. */
    public static void deliverCallAction(String kind) {
        MainActivity a = current;
        if (a == null) return;
        a.runOnUiThread(() -> a.applyCallAction(kind));
    }

    private void applyCallAction(String kind) {
        if (kind == null) return;
        String js = "window.__azolveCallAction&&window.__azolveCallAction('"
                + kind.replace("'", "") + "')";
        try {
            if (web != null) web.evaluateJavascript(js, null);
        } catch (Throwable t) {
            android.util.Log.w("AzolveCall", "call action failed: " + t.getMessage());
        }
    }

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
    private static final int REQ_NOTIFS = 4103;
    private static final int REQ_CAMERA_FILE = 4104;
    private static final int REQ_SCREEN = 4105;
    /** Quiet retries of the first navigation while the reconnect card is up. */
    private static final long AUTO_RETRY_MS = 6000;
    /**
     * There is deliberately no cap any more.
     *
     * The old code stopped after 8 tries (about 56 seconds) while the card
     * still promised it "will continue on its own". A Render cold start can
     * take longer than that, so the app gave up exactly when the server was
     * about to wake. Retries now continue with a gentle backoff until the app
     * loads or the user leaves.
     */
    private static final long AUTO_RETRY_MAX_MS = 15000;
    /** After this many failed live loads, use the copy bundled in the APK. */
    private static final int OFFLINE_FALLBACK_AFTER = 3;
    /** How long a page gets to render before we admit it is blank. */
    private static final long BLANK_CHECK_MS = 9000;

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
    private Uri pendingCameraUri;
    private PermissionRequest pendingWebPermission;
    private String[] pendingWebResources;
    private View splash;
    private View errorBox;
    private FrameLayout rootView;
    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private boolean firstLoadDone;
    /** True once React has actually rendered into #root. */
    private boolean appMounted = false;
    private int retryAttempts;
    /** True once the bundled copy is what is on screen. */
    private boolean usingLocalBundle;

    private final Handler ui = new Handler(Looper.getMainLooper());

    /**
     * One permission dialog at a time.
     *
     * Android only shows a single runtime-permission dialog at a time. The old
     * code called requestPermissions() twice in onCreate (notifications, then
     * camera+mic) and again from onPermissionRequest, so the second call was
     * silently dropped — which is why a first launch either asked for
     * notifications but never for the camera, or the other way round, and why a
     * call that asked for the mic while another prompt was open never got an
     * answer.
     */
    private final ArrayDeque<Object[]> permQueue = new ArrayDeque<>();
    private boolean permInFlight;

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
        rootView = root;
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
            enqueuePerms(new String[]{"android.permission.POST_NOTIFICATIONS"}, REQ_NOTIFS);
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
        /* target=_blank used to load in the same WebView, replacing the chat.
           With multiple windows enabled the request reaches onCreateWindow,
           which hands it to the system browser. */
        s.setSupportMultipleWindows(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setUserAgentString(s.getUserAgentString() + " AzolveChatApp/1.1.33");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            s.setSafeBrowsingEnabled(true);
        }

        web.setBackgroundColor(0xFF07070C);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);

        /* Attachments. A WebView has no download UI of its own: an <a download>
           tap was simply swallowed, which is why tapping a file did nothing.
           http(s) goes to the system DownloadManager; a blob:/data: URL (what
           the app produces for an uploaded file) is read in-page and written
           out by the bridge. */
        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url == null || url.isEmpty()) return;
            String name = URLUtil.guessFileName(url, contentDisposition, mimeType);
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                String js = "(function(){try{fetch(" + org.json.JSONObject.quote(url) + ")"
                        + ".then(function(r){return r.blob();}).then(function(b){"
                        + "var fr=new FileReader();fr.onload=function(){"
                        + "try{window.AzolvePush.saveFile(" + org.json.JSONObject.quote(name) + ","
                        + org.json.JSONObject.quote(mimeType == null ? "application/octet-stream" : mimeType) + ","
                        + "fr.result);}catch(e){}};fr.readAsDataURL(b);});}catch(e){}})()";
                web.evaluateJavascript(js, null);
                return;
            }
            try {
                DownloadManager dm = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm == null) { openExternally(Uri.parse(url)); return; }
                DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
                String cookie = CookieManager.getInstance().getCookie(url);
                if (cookie != null && !cookie.isEmpty()) req.addRequestHeader("Cookie", cookie);
                if (userAgent != null) req.addRequestHeader("User-Agent", userAgent);
                req.setMimeType(mimeType);
                req.setTitle(name);
                req.setDescription("AZOLVE CHAT download");
                req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
                dm.enqueue(req);
                android.widget.Toast.makeText(this, "Downloading " + name, android.widget.Toast.LENGTH_SHORT).show();
            } catch (Throwable t) {
                android.util.Log.w("AzolveWeb", "download failed: " + t.getMessage());
                openExternally(Uri.parse(url));
            }
        });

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
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                /* Arm the blank check from the start of the navigation, not from
                   onPageFinished. A page whose bundle never executes still fires
                   onPageFinished, but a page that hangs never does — and that was
                   the case where the loading bar stayed forever with no retry. */
                armBlankCheck();
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                firstLoadDone = true;
                if (splash != null) splash.setVisibility(View.GONE);
                if (errorBox != null) errorBox.setVisibility(View.GONE);
                retryAttempts = 0;
                armBlankCheck();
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
                /* Chromium's own "Webpage not available" page used to appear
                   when a later navigation failed (accepting a call while the
                   server was asleep, for example). Cover it with the branded
                   card instead, whatever the load number. */
                if (inCall) return;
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
                /* Everything that is not the app itself belongs to the system.
                   Before this, a shared location card, an attachment link or any
                   web link opened *inside* the WebView and replaced the chat,
                   with no way back. Internal navigation is hash-only, so it
                   never reaches this callback. */
                if (request.isForMainFrame() && isExternalHost(host)) {
                    openExternally(uri);
                    return true;
                }
                if (scheme.equals("http") || scheme.equals("https") || scheme.equals("file")) {
                    return false;
                }
                openExternally(uri);
                return true;
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    /* A second request while one is still unanswered would
                       overwrite it, and the first call would hang forever with
                       no camera and no mic. Resolve the stale one first. */
                    if (pendingWebPermission != null) {
                        try { pendingWebPermission.deny(); } catch (Throwable ignored) { }
                        pendingWebPermission = null;
                        pendingWebResources = null;
                    }

                    List<String> needed = new ArrayList<>();
                    for (String r : request.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) needed.add(Manifest.permission.RECORD_AUDIO);
                        if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) needed.add(Manifest.permission.CAMERA);
                    }
                    if (needed.isEmpty()) { request.grant(request.getResources()); return; }

                    List<String> missing = new ArrayList<>();
                    for (String p : needed) {
                        if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED && !missing.contains(p)) {
                            missing.add(p);
                        }
                    }
                    if (missing.isEmpty()) {
                        request.grant(request.getResources());
                        return;
                    }
                    pendingWebPermission = request;
                    pendingWebResources = request.getResources();
                    enqueuePerms(missing.toArray(new String[0]), REQ_PERMS);
                });
            }

            /**
             * The file picker.
             *
             * It used to offer only the document browser, so there was no way to
             * take a photo and attach it. The chooser now carries a camera
             * intent as an initial intent, which Android shows as a second
             * option next to Files.
             */
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = cb;
                try {
                    Intent content = params.createIntent();
                    content.addCategory(Intent.CATEGORY_OPENABLE);

                    Intent chooser = new Intent(Intent.ACTION_CHOOSER);
                    chooser.putExtra(Intent.EXTRA_INTENT, content);
                    chooser.putExtra(Intent.EXTRA_TITLE, "Attach");

                    try {
                        Intent capture = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                        java.io.File dir = new java.io.File(getCacheDir(), "captures");
                        if (!dir.exists()) dir.mkdirs();
                        java.io.File photo = new java.io.File(dir, "azolve_" + System.currentTimeMillis() + ".jpg");
                        pendingCameraUri = androidx.core.content.FileProvider.getUriForFile(
                                MainActivity.this, getPackageName() + ".files", photo);
                        capture.putExtra(MediaStore.EXTRA_OUTPUT, pendingCameraUri);
                        capture.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                        chooser.putExtra(Intent.EXTRA_INITIAL_INTENTS, new Intent[]{capture});
                    } catch (Throwable t) {
                        /* No camera app, or no FileProvider: the picker still works. */
                        pendingCameraUri = null;
                    }

                    startActivityForResult(chooser, REQ_FILE);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
            }

            /** target=_blank: hand the URL to the system browser, never the shell. */
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                          android.os.Message resultMsg) {
                try {
                    WebView popup = new WebView(MainActivity.this);
                    popup.setWebViewClient(new WebViewClient() {
                        @Override
                        public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                            openExternally(req.getUrl());
                            v.destroy();
                            return true;
                        }
                    });
                    WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                    transport.setWebView(popup);
                    resultMsg.sendToTarget();
                    return true;
                } catch (Throwable t) {
                    return false;
                }
            }

            /** Full-screen video. Without this a <video> fullscreen request did nothing. */
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (customView != null) {
                    try { callback.onCustomViewHidden(); } catch (Throwable ignored) { }
                    return;
                }
                customView = view;
                customViewCallback = callback;
                if (rootView != null) {
                    rootView.addView(view, new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT,
                            FrameLayout.LayoutParams.MATCH_PARENT));
                }
                if (web != null) web.setVisibility(View.GONE);
                getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
            }

            @Override
            public void onHideCustomView() {
                if (customView == null) return;
                if (rootView != null) rootView.removeView(customView);
                customView = null;
                if (web != null) web.setVisibility(View.VISIBLE);
                getWindow().clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                try { if (customViewCallback != null) customViewCallback.onCustomViewHidden(); } catch (Throwable ignored) { }
                customViewCallback = null;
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
            enqueuePerms(ask.toArray(new String[0]), REQ_PERMS);
        }

        /* A cold start caused by tapping Accept (or the body) of a call
           notification. This has to run before callUrlFromIntent below, because
           that method consumes openCall/callId so a rotation cannot replay a
           finished call — and the old handleCallIntent was only wired to
           onNewIntent, which a cold start never reaches. Between those two
           things, the call notification was never cancelled when the app had
           been closed. */
        dismissCallNotification(getIntent());

        if (savedInstanceState != null) {
            web.restoreState(savedInstanceState);
        } else {
            /* A cold start can be caused by tapping an incoming-call
               notification. In that case the first URL must already carry
               ?answer=<callId>, otherwise the app boots to the home screen and
               the call is never joined — which is exactly the "screen goes
               blank when I receive a call" report. */
            String callUrl = callUrlFromIntent(getIntent());
            String chatUrl = chatUrlFromIntent(getIntent());
            web.loadUrl(callUrl != null ? callUrl
                    : (chatUrl != null ? chatUrl : startUrl()));
        }

        /* The app may have been launched *by* the Google return trip, in which
           case the session is already sitting in the intent. */
        handleOAuthIntent(getIntent());
        /* A cold start from a message notification: the URL above already
           carries the thread, so there is nothing left to do here. */
        getIntent().removeExtra("conversationId");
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

        String base = baseUrl();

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

    /**
     * A message notification tap must open that conversation.
     *
     * The PendingIntent has always carried the conversationId; nothing read it,
     * so every message notification opened the home screen.
     */
    private String chatUrlFromIntent(Intent intent) {
        if (intent == null) return null;
        String convId = intent.getStringExtra("conversationId");
        if (convId == null || convId.length() == 0) return null;
        intent.removeExtra("conversationId");
        return baseUrl() + "?r=" + System.currentTimeMillis() + "#/chats/" + Uri.encode(convId);
    }

    private String baseUrl() {
        String base = (LIVE_URL != null && LIVE_URL.length() > 0) ? LIVE_URL : LOCAL_URL;
        return base.endsWith("/") ? base.substring(0, base.length() - 1) : base;
    }

    /**
     * Where the first navigation should go.
     *
     * With no network at all there is no point showing "Reconnecting…" over an
     * empty WebView: the app shell that ships inside the APK is already on the
     * device, so it is loaded immediately and the person can at least read
     * their cached conversations.
     */
    private String startUrl() {
        if (LIVE_URL == null || LIVE_URL.length() == 0) return LOCAL_URL;
        if (!hasNetwork()) {
            usingLocalBundle = true;
            return LOCAL_URL;
        }
        return LIVE_URL;
    }

    private boolean hasNetwork() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            NetworkInfo ni = cm.getActiveNetworkInfo();
            return ni != null && ni.isConnected();
        } catch (Throwable t) {
            return true;
        }
    }

    /** True for any host that is not this app's own server. */
    private boolean isExternalHost(String host) {
        if (host == null || host.isEmpty()) return false;
        if (ASSET_HOST.equals(host)) return false;
        try {
            String live = Uri.parse(LIVE_URL == null ? "" : LIVE_URL).getHost();
            if (live != null && live.equalsIgnoreCase(host)) return false;
        } catch (Throwable ignored) { }
        return true;
    }

    /**
     * Hand a URL to whatever app owns it. geo:/maps links go to Maps, http(s)
     * to the default browser, everything else to the system.
     */
    private void openExternally(Uri uri) {
        if (uri == null) return;
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, uri);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Throwable t) {
            /* No handler for the scheme: fall back to a browser for http(s). */
            try {
                if ("http".equals(uri.getScheme()) || "https".equals(uri.getScheme())) {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                }
            } catch (Throwable ignored) { }
        }
    }

    /** Handle a call notification tapped while the Activity is already alive. */
    private void handleCallIntent(Intent intent) {
        if (intent == null || !intent.getBooleanExtra("openCall", false)) return;
        String callId = intent.getStringExtra("callId");
        if (callId == null || callId.length() == 0) return;

        /* Issue: pressing Accept left the ringing notification in the shade
           forever, and the phone kept ringing. Both are torn down here, before
           anything else happens. */
        dismissCallNotification(intent);

        String fromId = intent.getStringExtra("fromId");
        String fromName = intent.getStringExtra("fromName");
        String type = intent.getStringExtra("type");
        String convId = intent.getStringExtra("conversationId");

        /* The WebView is paused in onPause(); without this the call stage is
           queued but never painted, which reads as a blank screen. */
        if (web != null) {
            web.resumeTimers();
            web.onResume();
        }

        /* If the app is already running, hand the call to the live page instead
           of reloading the whole bundle. A reload meant a slow server could
           make the caller give up before the app finished booting, and a failed
           load showed Chromium's error page. */
        if (firstLoadDone && web != null) {
            String js = "(function(){try{var h=window.__azolveNativeCall;"
                    + "if(typeof h!=='function')return false;"
                    + "h({callId:" + quote(callId)
                    + ",fromId:" + quote(fromId)
                    + ",fromName:" + quote(fromName)
                    + ",type:" + quote(type)
                    + ",conversationId:" + quote(convId)
                    + "});return true;}catch(e){return false;}})()";
            intent.removeExtra("openCall");
            intent.removeExtra("callId");
            web.evaluateJavascript(js, value -> {
                if ("true".equals(value)) return;
                /* No handler on the page (broken bundle): fall back to a load. */
                String url = callUrlFromIntent(intent);
                if (url != null && web != null) web.loadUrl(url);
            });
            return;
        }

        String url = callUrlFromIntent(intent);
        if (url != null && web != null) web.loadUrl(url);
    }

    /**
     * Silence everything that belongs to a ringing call: the ringtone service,
     * the notification and the native ring screen.
     *
     * <p>Called both from onNewIntent (app already running) and from onCreate
     * (cold start from the Accept action), because those are two completely
     * different code paths and only the first one used to clean up.
     */
    private void dismissCallNotification(Intent intent) {
        if (intent == null || !intent.getBooleanExtra("openCall", false)) return;
        String callId = intent.getStringExtra("callId");
        if (callId == null || callId.length() == 0) return;
        CallRingService.stopIfRinging(this, callId);
        try {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.cancel(AzolveMessagingService.callNotificationId(callId));
        } catch (Throwable ignored) { }
        IncomingCallActivity.finishIfShowing(callId);
    }

    /** Handle a message notification tapped while the Activity is already alive. */
    private void handleChatIntent(Intent intent) {
        String convId = intent == null ? null : intent.getStringExtra("conversationId");
        if (convId == null || convId.length() == 0) return;
        intent.removeExtra("conversationId");
        if (firstLoadDone && web != null) {
            web.evaluateJavascript("location.hash='#/chats/" + convId.replace("'", "") + "';", null);
        }
    }

    private static String quote(String v) {
        return org.json.JSONObject.quote(v == null ? "" : v);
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
        handleChatIntent(intent);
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
        hint.setText(usingLocalBundle
                ? "Showing the offline copy of AZOLVE CHAT. Retrying the live server in the background."
                : "AZOLVE CHAT is having trouble reaching your workspace. "
                  + "Check your connection — retrying automatically.");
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
        appMounted = false;
        retryAttempts = 0;
        web.loadUrl(startUrl());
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
        retryAttempts++;

        /* Issue 23: the old code gave up after eight tries (~56s) while the
           card promised it would keep going. A cold Render container can take
           longer than that, so the retry loop never stops now; it just slows
           down. Delay grows 6s -> 9s -> 12s -> 15s and stays there. */
        long delay = AUTO_RETRY_MS + (long) Math.min(retryAttempts - 1, 3) * 3000L;
        if (delay > AUTO_RETRY_MAX_MS) delay = AUTO_RETRY_MAX_MS;

        /* Issue 24: after a few failures assume the network is the problem and
           fall back to the copy of the app bundled in the APK, so a first
           launch with no internet shows the real UI instead of "Reconnecting…"
           forever. The live site is still retried in the background. */
        final boolean tryLocal = retryAttempts >= OFFLINE_FALLBACK_AFTER && !usingLocalBundle;

        web.postDelayed(() -> {
            /* appMounted, not firstLoadDone: a page that finished loading but
               never rendered anything is exactly what we are retrying. */
            if (appMounted) return;
            if (errorBox == null || errorBox.getVisibility() != View.VISIBLE) return;

            if (tryLocal && LOCAL_URL != null && LOCAL_URL.length() > 0) {
                usingLocalBundle = true;
                web.loadUrl(LOCAL_URL);
                /* Probe the live site once, later, so a server that came back
                   is picked up without the offline copy being replaced by a
                   failing load. If the probe fails we simply fall back to the
                   bundled copy again. */
                ui.postDelayed(() -> {
                    if (hasNetwork() && LIVE_URL != null && LIVE_URL.length() > 0) {
                        web.loadUrl(LIVE_URL);
                    }
                }, AUTO_RETRY_MAX_MS * 4);
                return;
            }

            /* Once the offline copy is on screen, keep it there: retrying the
               live site from a working offline UI is how the app ended up back
               on the error card with no way out. */
            if (usingLocalBundle && LOCAL_URL != null && LOCAL_URL.length() > 0) {
                web.loadUrl(LOCAL_URL);
                return;
            }
            web.loadUrl(startUrl());
        }, delay);
    }

    /**
     * Issue 22: the "blank screen" check.
     *
     * <p>The old code only reacted to onReceivedError. A page that loads with
     * HTTP 200 but whose bundle never mounts leaves the splash sitting there
     * forever with no way out. This arms a timer after every navigation and
     * looks at whether React actually rendered anything into #root.
     */
    private void armBlankCheck() {
        if (web == null) return;
        web.removeCallbacks(blankCheck);
        web.postDelayed(blankCheck, BLANK_CHECK_MS);
    }

    private final Runnable blankCheck = new Runnable() {
        @Override public void run() {
            if (web == null) return;
            web.evaluateJavascript(
                    "(function(){try{var r=document.getElementById('root');"
                            + "if(!r)return 0;return r.childElementCount;}catch(e){return -1;}})()",
                    value -> {
                        int n;
                        try { n = Integer.parseInt(String.valueOf(value).replaceAll("[^0-9-]", "")); }
                        catch (Throwable ignored) { n = -1; }

                        if (n > 0) {
                            /* React is mounted: this is a real page, not a
                               blank one. Clear whatever the retry loop left
                               behind and stop checking. */
                            appMounted = true;
                            if (errorBox != null) errorBox.setVisibility(View.GONE);
                            if (splash != null) splash.setVisibility(View.GONE);
                            return;
                        }

                        /* Still empty. onPageFinished fires for a page whose
                           bundle never executed, which is exactly the case the
                           old check missed, so this cannot depend on the load
                           having "finished". */
                        if (splash != null) splash.setVisibility(View.GONE);
                        if (errorBox != null) errorBox.setVisibility(View.VISIBLE);
                        scheduleAutoRetry();
                        if (web != null) web.postDelayed(blankCheck, BLANK_CHECK_MS);
                    });
        }
    };

    /**
     * Issue 11/12: one permission prompt at a time.
     *
     * <p>Android will only show one runtime-permission dialog at a time. The
     * old code fired the notification request and the camera/mic request in
     * the same tick, so the second one was silently dropped; and a WebView
     * permission request that arrived while a prompt was open was never
     * answered at all, which left the call hanging. Everything now goes
     * through this queue.
     */
    private void enqueuePerms(String[] perms, int code) {
        if (perms == null || perms.length == 0) return;
        if (permInFlight) {
            permQueue.add(new Object[]{perms, code});
            return;
        }
        permInFlight = true;
        try {
            requestPermissions(perms, code);
        } catch (Throwable t) {
            permInFlight = false;
            drainPermQueue();
        }
    }

    private void drainPermQueue() {
        Object[] next = permQueue.poll();
        if (next == null) return;
        enqueuePerms((String[]) next[0], (Integer) next[1]);
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);

        if (requestCode == REQ_PERMS && pendingWebPermission != null) {
            /* Issue 8: build the grant list from what the page ASKED for and
               what is now actually granted, not from the result array alone.
               The old code only looked at the permissions in this one request,
               so a video call where the mic was already allowed but the camera
               was just granted sent back "camera only" and getUserMedia failed
               with NotAllowedError. */
            List<String> grant = new ArrayList<>();
            String[] asked = pendingWebResources != null ? pendingWebResources : new String[0];
            for (String res : asked) {
                String perm = null;
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) perm = Manifest.permission.RECORD_AUDIO;
                else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) perm = Manifest.permission.CAMERA;
                if (perm == null) continue;
                if (checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED
                        && !grant.contains(res)) {
                    grant.add(res);
                }
            }
            try {
                if (grant.isEmpty()) pendingWebPermission.deny();
                else pendingWebPermission.grant(grant.toArray(new String[0]));
            } catch (Throwable ignored) { /* page navigated away */ }
            pendingWebPermission = null;
            pendingWebResources = null;
        }

        permInFlight = false;
        drainPermQueue();
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_SCREEN) {
            /* The user answered the system "start recording or casting" dialog.
               A refusal is a normal outcome, not an error: the page is told so
               it can put the button back and say why. */
            if (resultCode == RESULT_OK && data != null) {
                ScreenShareService.start(this, resultCode, data);
                evalJs("window.__azolveScreenState && window.__azolveScreenState('on')");
            } else {
                evalJs("window.__azolveScreenState && window.__azolveScreenState('denied')");
            }
            return;
        }
        if (requestCode == REQ_FILE) {
            if (filePathCallback == null) return;
            Uri[] out = null;
            /* Issue 20: a photo taken with the camera comes back with a null
               data intent on some OEMs; the URI we handed to the camera app is
               the real answer. */
            if (resultCode != RESULT_OK && pendingCameraUri != null) {
                out = new Uri[]{pendingCameraUri};
            }
            if (resultCode == RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int n = data.getClipData().getItemCount();
                    out = new Uri[n];
                    for (int i = 0; i < n; i++) out[i] = data.getClipData().getItemAt(i).getUri();
                } else if (data.getData() != null) {
                    out = new Uri[]{data.getData()};
                }
            }
            pendingCameraUri = null;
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
        if (customView != null) {
            try { ((ViewGroup) customView.getParent()).removeView(customView); } catch (Throwable ignored) { }
            customView = null;
        }
        if (ui != null) ui.removeCallbacksAndMessages(null);
        if (web != null) web.removeCallbacks(blankCheck);
        if (tts != null) { tts.shutdown(); tts = null; }
        if (CallForegroundService.running) CallForegroundService.stop(this);
        /* Never leave the device in communication mode: it routes every later
           notification and video to the earpiece at call volume. */
        CallAudio.leave(this);
        stopScreenShare();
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
            /* Issue 9: on Android 14 startForeground() with the microphone type
               throws SecurityException if RECORD_AUDIO was denied, and an
               uncaught throw from a bridge call kills the app. Only claim the
               types we can legally claim. */
            boolean mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                    == PackageManager.PERMISSION_GRANTED;
            boolean cam = checkSelfPermission(Manifest.permission.CAMERA)
                    == PackageManager.PERMISSION_GRANTED;
            /* If both were denied there is no capture type to claim. The
               service then runs as a plain data-sync foreground service, which
               needs no runtime permission, so the process still survives being
               backgrounded and Android 14 does not throw
               MissingForegroundServiceTypeException (which used to be an
               uncaught RemoteServiceException crash a few seconds into the
               call). */
            if (CallForegroundService.running) {
                /* The service is already up — the page re-reported the same
                   call, or a reconnect landed. Re-post the row so the peer name
                   and the media type are current rather than leaving the
                   nameless "Call in progress" the first pass produced. */
                CallForegroundService.refresh(this, peer, video && cam);
            } else {
                CallForegroundService.start(this, video && cam, peer, mic, video && cam);
            }
            /* Video calls start on the loudspeaker, voice calls on the
               earpiece — the same defaults a phone dialler uses. The page
               re-asserts the route whenever the button is tapped. */
            CallAudio.enter(this, video);
        } else {
            CallForegroundService.stop(this);
            CallAudio.leave(this);
            /* A share that outlived its call would keep mirroring the display
               and leave the notification up with nothing to return to. */
            stopScreenShare();
        }
    }

    /** Run a snippet in the page. Used by the native bridges to report back. */
    /**
     * Ask the user for permission to capture the screen, then start mirroring.
     *
     * <p>Called from the page through PushBridge. The consent dialog is a
     * system activity, so the answer arrives in onActivityResult; nothing is
     * captured until the user has agreed.
     */
    public void startScreenShare() {
        if (!ScreenShare.supported(this)) {
            evalJs("window.__azolveScreenState && window.__azolveScreenState('unsupported')");
            return;
        }
        try {
            android.media.projection.MediaProjectionManager mpm =
                    (android.media.projection.MediaProjectionManager)
                            getSystemService(MEDIA_PROJECTION_SERVICE);
            if (mpm == null) {
                evalJs("window.__azolveScreenState && window.__azolveScreenState('unsupported')");
                return;
            }
            startActivityForResult(mpm.createScreenCaptureIntent(), REQ_SCREEN);
        } catch (Throwable t) {
            android.util.Log.w("AzolveScreen", "could not ask for consent: " + t.getMessage());
            evalJs("window.__azolveScreenState && window.__azolveScreenState('unsupported')");
        }
    }

    /** Stop mirroring and take the notification down. */
    public void stopScreenShare() {
        try {
            ScreenShareService.stop(this);
        } catch (Throwable t) {
            android.util.Log.w("AzolveScreen", "could not stop sharing: " + t.getMessage());
        }
    }

    public void evalJs(String js) {
        try {
            if (web != null) web.evaluateJavascript(js, null);
        } catch (Throwable ignored) { /* page is gone */ }
    }

    /**
     * Run a snippet and read its result. Used to let the page claim a push.
     *
     * <p>WebView is single-threaded: every method has to be called from the
     * thread the WebView was created on. Firebase delivers messages on its own
     * worker thread, and calling evaluateJavascript from there threw
     * "A WebView method was called on thread 'FirebaseMessaging'. All WebView
     * methods must be called on the same thread", so the callback never ran and
     * the push handler fell straight through to the system notification. That
     * is why a call arriving in the open app produced both the in-app screen and
     * a notification. Anything arriving off the main thread is re-posted here.
     */
    public void evalJsWithResult(String js, ValueCallback<String> cb) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            ui.post(() -> evalJsWithResult(js, cb));
            return;
        }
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
