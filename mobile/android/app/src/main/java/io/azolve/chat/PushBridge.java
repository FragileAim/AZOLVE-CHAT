package io.azolve.chat;

import android.app.Activity;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import android.webkit.JavascriptInterface;

import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;

import org.json.JSONObject;

/**
 * The bridge the web layer talks to for push.
 *
 * The Capacitor PushNotifications plugin is not usable here because MainActivity
 * is a plain android.app.Activity, not a Capacitor BridgeActivity, and pulling in
 * the whole Capacitor bridge just for push would add megabytes to a 750 KB APK.
 * So the page calls window.AzolvePush instead, which is a handful of methods.
 *
 * Everything returns a string and never throws across the bridge: an exception
 * thrown in a @JavascriptInterface method kills the WebView silently, which is
 * exactly the kind of failure that is impossible to diagnose in the field.
 */
public class PushBridge {

    private static final String TAG = "AzolvePush";
    private static final String PREFS = "azolve_push";
    private static final String KEY_TOKEN = "fcm_token";
    /** The signed-in session, kept so a rotated FCM token can be re-registered
        with the server while the app is closed. */
    private static final String KEY_SESSION = "session_token";

    /* The token can arrive before the page exists. Keep it here so a late
       getToken() call still gets the right answer. */
    private static volatile String cachedToken = null;

    private final Activity activity;

    PushBridge(Activity activity) {
        this.activity = activity;
    }

    static void setToken(String token) {
        cachedToken = token;
        try {
            Context ctx = FirebaseApp.getInstance().getApplicationContext();
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            sp.edit().putString(KEY_TOKEN, token).apply();
        } catch (Throwable t) {
            Log.w(TAG, "could not persist token: " + t.getMessage());
        }
    }

    /**
     * Remembers the signed-in session so a token rotation can reach the server
     * without the WebView being alive. Called by the page after login.
     */
    @JavascriptInterface
    public String setSession(String token) {
        try {
            SharedPreferences sp = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            sp.edit().putString(KEY_SESSION, token == null ? "" : token).apply();
            return "ok";
        } catch (Throwable e) {
            return "error:" + e.getMessage();
        }
    }

    /**
     * Issue 18/19: open a link outside the app.
     *
     * A WebView has one window. Letting it follow a link replaces the whole
     * chat with the target page and there is no way back, which is why a shared
     * location or an attachment link "opened inside the app". The OS browser
     * (or the Maps app, for a maps URL) is the right destination.
     */
    @JavascriptInterface
    public String openExternal(String url) {
        try {
            String u = url == null ? "" : url.trim();
            if (u.isEmpty()) return "error:empty";
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(u));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(i);
            return "ok";
        } catch (Throwable e) {
            /* No browser installed, or an unparseable URL. Try the plain
               http(s) form before giving up. */
            try {
                String u = url == null ? "" : url.trim();
                if (u.startsWith("http")) {
                    Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(u));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    activity.startActivity(i);
                    return "ok";
                }
            } catch (Throwable ignored) { }
            return "error:" + e.getMessage();
        }
    }

    /**
     * Issue 17: save an attachment to the phone.
     *
     * Accepts either a data: URL (already fetched by the page, so the file has
     * a real name and never navigates the WebView) or an http(s) URL, which is
     * handed to DownloadManager.
     */
    @JavascriptInterface
    public String saveFile(String name, String mime, String source) {
        try {
            String src = source == null ? "" : source.trim();
            String fileName = name == null || name.trim().isEmpty() ? "azolve-file" : name.trim();
            if (src.isEmpty()) return "error:empty";

            if (src.startsWith("data:")) {
                int comma = src.indexOf(',');
                if (comma < 0) return "error:bad-data";
                String meta = src.substring(5, comma);
                boolean base64 = meta.contains(";base64");
                String payload = src.substring(comma + 1);
                byte[] bytes = base64
                        ? android.util.Base64.decode(payload, android.util.Base64.DEFAULT)
                        : Uri.decode(payload).getBytes("UTF-8");

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    android.content.ContentValues cv = new android.content.ContentValues();
                    cv.put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, fileName);
                    cv.put(android.provider.MediaStore.MediaColumns.MIME_TYPE,
                            mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                    cv.put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH,
                            android.os.Environment.DIRECTORY_DOWNLOADS);
                    Uri out = activity.getContentResolver()
                            .insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                    if (out == null) return "error:no-target";
                    java.io.OutputStream os = activity.getContentResolver().openOutputStream(out);
                    if (os == null) return "error:no-stream";
                    os.write(bytes);
                    os.close();
                } else {
                    java.io.File dir = android.os.Environment
                            .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS);
                    if (!dir.exists()) dir.mkdirs();
                    java.io.File out = new java.io.File(dir, fileName);
                    java.io.FileOutputStream os = new java.io.FileOutputStream(out);
                    os.write(bytes);
                    os.close();
                }
                return "ok";
            }

            if (src.startsWith("http")) {
                android.app.DownloadManager dm =
                        (android.app.DownloadManager) activity.getSystemService(Context.DOWNLOAD_SERVICE);
                if (dm == null) return "error:no-download-manager";
                android.app.DownloadManager.Request req =
                        new android.app.DownloadManager.Request(Uri.parse(src));
                req.setTitle(fileName);
                req.setNotificationVisibility(
                        android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
                req.setDestinationInExternalPublicDir(
                        android.os.Environment.DIRECTORY_DOWNLOADS, fileName);
                req.addRequestHeader("Cookie", android.webkit.CookieManager.getInstance().getCookie(src));
                dm.enqueue(req);
                return "ok";
            }

            return "error:unsupported";
        } catch (Throwable e) {
            Log.w(TAG, "saveFile failed: " + e.getMessage());
            return "error:" + e.getMessage();
        }
    }

    /** The stored session token, or an empty string. */
    static String sessionToken(Context ctx) {
        try {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String t = sp.getString(KEY_SESSION, "");
            return t == null ? "" : t;
        } catch (Throwable e) {
            return "";
        }
    }

    /** Last known token, or an empty string. Never blocks. */
    @JavascriptInterface
    public String getToken() {
        if (cachedToken != null && !cachedToken.isEmpty()) return cachedToken;
        try {
            SharedPreferences sp = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String t = sp.getString(KEY_TOKEN, "");
            return t == null ? "" : t;
        } catch (Throwable e) {
            return "";
        }
    }

    /**
     * Asks Firebase for the token. A synchronous JS call cannot wait on a
     * network round trip, so this returns immediately and the page polls
     * getToken(). Returns "ok" when a token is already known, "pending" when a
     * fetch was started, "error:..." when Firebase refused.
     */
    @JavascriptInterface
    public String requestToken() {
        String existing = getToken();
        if (!existing.isEmpty()) return "ok";
        try {
            FirebaseMessaging.getInstance().getToken()
                    .addOnSuccessListener(t -> setToken(t))
                    .addOnFailureListener(e -> Log.w(TAG, "token fetch failed: " + e.getMessage()));
            return "pending";
        } catch (Throwable e) {
            Log.w(TAG, "requestToken: " + e.getMessage());
            return "error:" + e.getMessage();
        }
    }

    /** Subscribes to a topic so a broadcast can reach every install. */
    @JavascriptInterface
    public String subscribe(String topic) {
        try {
            FirebaseMessaging.getInstance().subscribeToTopic(topic);
            return "ok";
        } catch (Throwable e) {
            return "error:" + e.getMessage();
        }
    }

    /** Lets the page show a notification for a push it received in the foreground. */
    @JavascriptInterface
    public String notify(String title, String body, boolean isCall) {
        try {
            activity.runOnUiThread(() -> AzolveMessagingService.show(
                    activity, title, body,
                    isCall ? AzolveMessagingService.CHANNEL_CALLS : AzolveMessagingService.CHANNEL_MESSAGES,
                    null, isCall));
            return "ok";
        } catch (Throwable e) {
            return "error:" + e.getMessage();
        }
    }

    /** True when Firebase actually initialised, so the page can report honestly. */
    @JavascriptInterface
    public boolean available() {
        try {
            return !FirebaseApp.getApps(activity).isEmpty();
        } catch (Throwable e) {
            return false;
        }
    }

    /* ------------------------------------------------------------------------
       Diagnostics
       ------------------------------------------------------------------------
       "I get no notification when someone calls" has four independent causes
       and they all look identical from the outside:

         1. no device token registered with the server
         2. the notification permission was never granted (Android 13+)
         3. the full-screen intent permission is denied (Android 14+)
         4. the phone's battery optimiser is killing the app in the background

       These methods expose each one so the Settings screen can show the real
       state and offer the exact system dialog that fixes it, instead of asking
       the user to guess.
       --------------------------------------------------------------------- */

    /** A JSON object describing what this device can actually do. */
    @JavascriptInterface
    public String status() {
        JSONObject o = new JSONObject();
        try {
            o.put("platform", "android");
            o.put("token", getToken());
            o.put("firebase", available());
            o.put("notifications", notificationsEnabled());
            o.put("fullScreen", fullScreenAllowed());
            o.put("batteryOptimised", batteryOptimised());
            o.put("sdk", Build.VERSION.SDK_INT);
        } catch (Throwable e) {
            try { o.put("error", String.valueOf(e.getMessage())); } catch (Throwable ignored) { }
        }
        return o.toString();
    }

    private boolean notificationsEnabled() {
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                if (activity.checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                        != PackageManager.PERMISSION_GRANTED) return false;
            }
            NotificationManager nm =
                    (NotificationManager) activity.getSystemService(Context.NOTIFICATION_SERVICE);
            return nm == null || nm.areNotificationsEnabled();
        } catch (Throwable e) {
            return false;
        }
    }

    private boolean fullScreenAllowed() {
        try {
            NotificationManager nm =
                    (NotificationManager) activity.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return false;
            if (Build.VERSION.SDK_INT >= 34) return nm.canUseFullScreenIntent();
            /* Before 14 the permission is granted at install time. */
            return true;
        } catch (Throwable e) {
            return true;
        }
    }

    private boolean batteryOptimised() {
        try {
            PowerManager pm = (PowerManager) activity.getSystemService(Context.POWER_SERVICE);
            if (pm == null) return false;
            return !pm.isIgnoringBatteryOptimizations(activity.getPackageName());
        } catch (Throwable e) {
            return false;
        }
    }

    /** Opens this app's notification settings page. */
    @JavascriptInterface
    public String openNotificationSettings() {
        try {
            Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            i.putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName());
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(i);
            return "ok";
        } catch (Throwable e) {
            return "error:" + e.getMessage();
        }
    }

    /** Android 14+: the "allow full-screen notifications" switch. */
    @JavascriptInterface
    public String openFullScreenSettings() {
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                Intent i = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT);
                i.setData(Uri.parse("package:" + activity.getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(i);
                return "ok";
            }
            return openNotificationSettings();
        } catch (Throwable e) {
            return "error:" + e.getMessage();
        }
    }

    /** Asks the system to stop putting the app to sleep, which is what makes
        OEM battery savers drop FCM delivery on Xiaomi, Oppo, Vivo and Realme. */
    @JavascriptInterface
    public String requestBatteryExemption() {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + activity.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            activity.startActivity(i);
            return "ok";
        } catch (Throwable e) {
            try {
                Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(i);
                return "ok";
            } catch (Throwable e2) {
                return "error:" + e2.getMessage();
            }
        }
    }

    /**
     * Posts a local notification right now, with no server involved.
     *
     * This isolates the one thing a user cannot otherwise test: whether this
     * phone will draw a notification from this app at all. If the test arrives
     * and a real call does not, the problem is delivery (token / server), not
     * the phone.
     */
    @JavascriptInterface
    public String testNotification(boolean asCall) {
        try {
            activity.runOnUiThread(() -> AzolveMessagingService.show(
                    activity,
                    asCall ? "Test call" : "AZOLVE CHAT notifications work",
                    asCall ? "This is how an incoming call looks on this phone"
                           : "This is how a message notification looks on this phone",
                    asCall ? AzolveMessagingService.CHANNEL_CALLS : AzolveMessagingService.CHANNEL_MESSAGES,
                    null, asCall));
            return "ok";
        } catch (Throwable e) {
            return "error:" + e.getMessage();
        }
    }

    /**
     * Tell the shell that a call is running, or that it has ended.
     *
     * <p>This is what keeps audio flowing when the app is backgrounded. The page
     * calls it the moment a call connects and again when it ends; MainActivity
     * then stops pausing the WebView and raises a foreground service so Android
     * does not freeze the microphone. Without it, closing the app window left
     * the other person hearing silence on a call that still looked connected.
     */
    @JavascriptInterface
    public String setInCall(boolean active, boolean video, String peer) {
        try {
            if (activity instanceof MainActivity) {
                MainActivity main = (MainActivity) activity;
                activity.runOnUiThread(() -> main.setInCall(active, video, peer));
            }
            return "ok";
        } catch (Throwable e) {
            Log.w(TAG, "setInCall failed: " + e.getMessage());
            return "error:" + e.getMessage();
        }
    }

    /**
     * Mic and camera state for the ongoing-call notification.
     *
     * <p>The row is the only place either is visible while the app is in the
     * background, so it has to say "microphone muted" rather than always
     * claiming a healthy call.
     */
    @JavascriptInterface
    public String setCallState(boolean mic, boolean cam) {
        try {
            CallForegroundService.refreshState(activity, mic, cam);
            return "ok";
        } catch (Throwable e) {
            Log.w(TAG, "setCallState failed: " + e.getMessage());
            return "error:" + e.getMessage();
        }
    }

    /** Whether the call service is currently holding the process alive. */
    @JavascriptInterface
    public boolean inCall() {
        try {
            return CallForegroundService.running;
        } catch (Throwable e) {
            return false;
        }
    }

    /**
     * Route the live call between the loudspeaker and the earpiece.
     *
     * <p>The in-call speaker button used to call {@code setSinkId} on the
     * remote {@code <audio>} element. Android WebView does not implement that
     * method and reports no {@code audiooutput} devices, so the button only ever
     * produced "this device does not allow switching the audio output" and the
     * call stayed on the loudspeaker. The route belongs to the audio mode, not
     * to the media element, so it is changed here.
     */
    @JavascriptInterface
    public String setSpeaker(boolean on) {
        try {
            CallAudio.setSpeaker(activity, on);
            return CallAudio.speakerOn() == on ? "ok" : "failed";
        } catch (Throwable e) {
            Log.w(TAG, "setSpeaker failed: " + e.getMessage());
            return "error:" + e.getMessage();
        }
    }

    /** The route the shell currently believes it is on. */
    @JavascriptInterface
    public boolean speakerOn() {
        try {
            return CallAudio.speakerOn();
        } catch (Throwable e) {
            return true;
        }
    }

    /**
     * Enter or leave call audio mode without touching the foreground service.
     * Kept separate from {@link #setInCall} so the page can restore the mode
     * after the WebView is resumed, when Android may have reset it.
     */
    @JavascriptInterface
    public String callAudio(boolean active, boolean speaker) {
        try {
            if (active) CallAudio.enter(activity, speaker);
            else CallAudio.leave(activity);
            return "ok";
        } catch (Throwable e) {
            Log.w(TAG, "callAudio failed: " + e.getMessage());
            return "error:" + e.getMessage();
        }
    }

    /* -----------------------------------------------------------------------
       Screen sharing
       -----------------------------------------------------------------------
       WebView has no getDisplayMedia, so the page cannot capture the screen on
       its own. These four methods are the whole surface: ask for consent, stop,
       read the newest frame, and ask whether capture is live. The page draws the
       frames onto a canvas and feeds that canvas into the call as a video track,
       which means the other side needs no special handling at all.
    ----------------------------------------------------------------------- */

    /** True when the shell can capture the screen. */
    @JavascriptInterface
    public boolean screenAvailable() {
        try {
            return ScreenShare.supported(activity);
        } catch (Throwable e) {
            return false;
        }
    }

    /**
     * Show the system consent dialog.
     * @return "pending" while the dialog is up, "on" if already sharing,
     *   "unsupported" when the shell cannot capture.
     */
    @JavascriptInterface
    public String screenStart() {
        try {
            if (!ScreenShare.supported(activity)) return "unsupported";
            if (ScreenShare.running()) return "on";
            activity.runOnUiThread(() -> {
                try {
                    if (activity instanceof MainActivity) ((MainActivity) activity).startScreenShare();
                } catch (Throwable t) {
                    Log.w(TAG, "screenStart ui failed: " + t.getMessage());
                }
            });
            return "pending";
        } catch (Throwable e) {
            Log.w(TAG, "screenStart failed: " + e.getMessage());
            return "error";
        }
    }

    /** Stop capturing. */
    @JavascriptInterface
    public String screenStop() {
        try {
            activity.runOnUiThread(() -> {
                try {
                    if (activity instanceof MainActivity) ((MainActivity) activity).stopScreenShare();
                } catch (Throwable t) {
                    Log.w(TAG, "screenStop ui failed: " + t.getMessage());
                }
            });
            return "ok";
        } catch (Throwable e) {
            Log.w(TAG, "screenStop failed: " + e.getMessage());
            return "error";
        }
    }

    /** Newest captured frame as a JPEG data URL, or "" when there is none yet. */
    @JavascriptInterface
    public String screenFrame() {
        try {
            String f = ScreenShare.latest();
            return f == null ? "" : f;
        } catch (Throwable e) {
            return "";
        }
    }

    /** "on" while capture is live, "off" otherwise. */
    @JavascriptInterface
    public String screenState() {
        try {
            return ScreenShare.running() ? "on" : "off";
        } catch (Throwable e) {
            return "off";
        }
    }

    /** Capture size as "width x height", for sizing the canvas. */
    @JavascriptInterface
    public String screenSize() {
        try {
            int w = ScreenShare.width();
            int h = ScreenShare.height();
            if (w <= 0 || h <= 0) return "";
            return w + "x" + h;
        } catch (Throwable e) {
            return "";
        }
    }
}
