package io.azolve.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;

/**
 * Keeps the process alive for the whole of a call.
 *
 * <p>Without this, the moment the app is backgrounded Android treats it as an
 * ordinary cached process: the WebView is frozen, timers stop, and the
 * microphone stream the peer connection is reading from is suspended. The
 * symptom is exactly the report — "during a live call, if we close the app
 * window, our audio is no longer transmitted to the other person". The call
 * stayed connected, so the other side saw a live call with a silent partner.
 *
 * <p>A foreground service with the microphone (and camera, for video) type is
 * the only supported way to keep capture running off-screen. It is started
 * when a call connects and stopped when it ends, so there is no permanent
 * notification and no battery cost when the app is idle.
 *
 * <p><b>Why the channel was rebuilt.</b> The notification used to be posted on
 * an {@code IMPORTANCE_LOW} channel. Android 12+ <em>defers</em> a low-importance
 * foreground-service notification for ten seconds before it will draw it, and
 * then files it under "Silent" in the shade where nobody scrolls. That is the
 * report "when a live call is in progress, no notification or indicator is
 * displayed". Importance cannot be raised on an existing channel, so the old
 * channel is deleted and a new one is created at {@code IMPORTANCE_DEFAULT}.
 * It stays silent (no sound, no vibration, no badge) — a call notification
 * must never beep at you — but it is now drawn immediately.
 */
public class CallForegroundService extends Service {

    public static final String ACTION_START = "io.azolve.chat.CALL_START";
    public static final String ACTION_STOP = "io.azolve.chat.CALL_STOP";
    public static final String EXTRA_VIDEO = "video";
    public static final String EXTRA_PEER = "peer";
    public static final String EXTRA_MIC = "mic";
    public static final String EXTRA_CAM = "cam";

    /** The live channel. Importance is baked in at creation, hence the new id. */
    private static final String CHANNEL = "azolve_call_live";
    /** The retired low-importance channel, deleted on first use. */
    private static final String LEGACY_CHANNEL = "azolve_call_ongoing";

    private static final int NOTIFICATION_ID = 0x0C411;

    /** True while a call is being kept alive. Read by MainActivity.onPause. */
    public static volatile boolean running;

    /** Last start parameters, so refresh() can re-post without re-asking the UI. */
    private static volatile String lastPeer = "";
    private static volatile boolean lastVideo;
    private static volatile boolean lastMic = true;
    private static volatile boolean lastCam;
    /** Live state shown on the row. Separate from the FGS type flags above. */
    private static volatile boolean micOn = true;
    private static volatile boolean camOn;

    /** When the call connected, so the notification can tick up a live timer. */
    private long startedAt;

    public static void start(Context ctx, boolean video, String peer) {
        start(ctx, video, peer, true, video);
    }

    /**
     * Issue 9: Android 14 refuses startForeground() with the microphone or
     * camera type when the matching runtime permission is not granted, and it
     * does so by throwing SecurityException. Claiming a type we are not allowed
     * to use therefore crashes the app at the exact moment a call starts.
     * MainActivity passes in what is actually granted.
     */
    public static void start(Context ctx, boolean video, String peer, boolean mic, boolean cam) {
        lastVideo = video;
        lastMic = mic;
        lastCam = cam;
        micOn = mic;
        camOn = cam;
        lastPeer = peer == null ? "" : peer;
        try {
            Intent i = new Intent(ctx, CallForegroundService.class);
            i.setAction(ACTION_START);
            i.putExtra(EXTRA_VIDEO, video);
            i.putExtra(EXTRA_MIC, mic);
            i.putExtra(EXTRA_CAM, cam);
            i.putExtra(EXTRA_PEER, lastPeer);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable t) {
            android.util.Log.w("AzolveCall", "could not start call service: " + t.getMessage());
        }
    }

    /**
     * Re-post the ongoing-call notification with fresh content — used when the
     * peer name or the media type becomes known after the service started (the
     * native shell often starts the service before the web layer has resolved
     * who the call is with, which used to leave a nameless "Call in progress").
     */
    public static void refresh(Context ctx, String peer, boolean video) {
        if (!running) return;
        if (peer != null && !peer.isEmpty()) lastPeer = peer;
        lastVideo = video;
        try {
            Intent i = new Intent(ctx, CallForegroundService.class);
            i.setAction(ACTION_START);
            i.putExtra(EXTRA_VIDEO, lastVideo);
            i.putExtra(EXTRA_MIC, lastMic);
            i.putExtra(EXTRA_CAM, lastCam);
            i.putExtra(EXTRA_PEER, lastPeer);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable t) {
            android.util.Log.w("AzolveCall", "could not refresh call service: " + t.getMessage());
        }
    }

    public static void stop(Context ctx) {
        try {
            Intent i = new Intent(ctx, CallForegroundService.class);
            i.setAction(ACTION_STOP);
            ctx.startService(i);
        } catch (Throwable t) {
            android.util.Log.w("AzolveCall", "could not stop call service: " + t.getMessage());
        }
    }

    /**
     * Re-post the row with the current microphone and camera state.
     *
     * <p>Called from the page whenever mute or the camera changes. The row is
     * the only place either is visible while the app is in the background, so
     * it must not keep claiming a healthy call while the microphone is off.
     */
    public static void refreshState(Context ctx, boolean mic, boolean cam) {
        if (!running) return;
        micOn = mic;
        camOn = cam;
        try {
            Intent i = new Intent(ctx, CallForegroundService.class);
            i.setAction(ACTION_START);
            i.putExtra(EXTRA_VIDEO, lastVideo);
            i.putExtra(EXTRA_MIC, lastMic);
            i.putExtra(EXTRA_CAM, lastCam);
            i.putExtra(EXTRA_PEER, lastPeer);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable t) {
            android.util.Log.w("AzolveCall", "could not refresh call state: " + t.getMessage());
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            running = false;
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }

        boolean video = intent != null && intent.getBooleanExtra(EXTRA_VIDEO, lastVideo);
        boolean mic = intent == null || intent.getBooleanExtra(EXTRA_MIC, lastMic);
        boolean cam = intent != null && intent.getBooleanExtra(EXTRA_CAM, video);
        String peer = intent == null ? lastPeer : intent.getStringExtra(EXTRA_PEER);
        running = true;

        ensureChannel();
        if (startedAt == 0) startedAt = SystemClock.elapsedRealtime();
        Notification n = build(peer, video);

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                int types = 0;
                if (mic) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                if (cam) types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
                if (types == 0) {
                    /* Nothing to claim. On Android 14 a service that declares a
                       foregroundServiceType cannot call startForeground() with
                       no type at all — it throws
                       MissingForegroundServiceTypeException, and because the
                       service was started with startForegroundService() the
                       platform then kills the process with
                       RemoteServiceException. That was the crash when a call
                       started with both microphone and camera denied. dataSync
                       needs no runtime permission, so it is a safe type to
                       claim for the lifetime of the call. */
                    types = ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC;
                }
                startForeground(NOTIFICATION_ID, n, types);
            } else {
                startForeground(NOTIFICATION_ID, n);
            }
        } catch (Throwable t) {
            /* Android 14 throws if the type was not declared or the app was not
               visible when it started. Losing the service is bad but must never
               take the call down with it — and it must never leave the process
               in the "started a foreground service but never called
               startForeground" state, which is a guaranteed crash. */
            android.util.Log.w("AzolveCall", "startForeground failed: " + t.getMessage());
            try {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } catch (Throwable t2) {
                android.util.Log.w("AzolveCall", "startForeground retry failed: " + t2.getMessage());
                running = false;
                try { stopSelf(); } catch (Throwable ignored) { }
            }
        }
        return START_NOT_STICKY;
    }

    private void stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) stopForeground(STOP_FOREGROUND_REMOVE);
            else stopForeground(true);
        } catch (Throwable ignored) { }
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;

        /* Importance is immutable once a channel exists, so the old silent
           channel cannot be promoted in place. Delete it and use a new id. */
        try {
            NotificationChannel old = nm.getNotificationChannel(LEGACY_CHANNEL);
            if (old != null) nm.deleteNotificationChannel(LEGACY_CHANNEL);
        } catch (Throwable ignored) { }

        NotificationChannel ch = new NotificationChannel(
                CHANNEL, "Ongoing call", NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription("Shown while a call is in progress so audio keeps working");
        ch.setShowBadge(false);
        /* DEFAULT so Android draws it at once instead of deferring it for ten
           seconds, but silent so a call never beeps or buzzes. */
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.enableLights(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
    }

    /** PendingIntent that fires one of the in-call notification actions. */
    private PendingIntent broadcast(String action, int reqCode) {
        Intent i = new Intent(this, CallActionReceiver.class);
        i.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(this, reqCode, i, flags);
    }

    private Notification build(String peer, boolean video) {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);

        String title = peer == null || peer.isEmpty()
                ? (video ? "Video call in progress" : "Call in progress")
                : (video ? "Video call with " + peer : "Call with " + peer);

        /* Say what the call is actually doing. "Tap to return to the call" was
           the only line, so a muted microphone and a dead one looked the same. */
        StringBuilder state = new StringBuilder();
        state.append(micOn ? "Microphone on" : "Microphone muted");
        if (video) state.append(camOn ? " \u00b7 Camera on" : " \u00b7 Camera off");
        state.append(" \u00b7 Tap to return");

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        b.setContentTitle(title)
                .setContentText(state.toString())
                .setSmallIcon(R.drawable.ic_notification_call)
                .setColor(AzolveMessagingService.BRAND)
                .setContentIntent(pi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_CALL)
                /* A live call timer. The old row said "Call in progress" with no
                   sense of how long, and no way to tell a stuck call from a
                   real one. */
                .setWhen(startedAt == 0 ? System.currentTimeMillis() : startedAt)
                .setShowWhen(true)
                .setUsesChronometer(true)
                .setSubText(video ? "Video call \u00b7 ongoing" : "Voice call \u00b7 ongoing");

        /* Pre-O there are no channels, so the priority has to be set on the
           notification itself or it is treated as PRIORITY_DEFAULT and can be
           held back. */
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            b.setPriority(Notification.PRIORITY_LOW);
        }

        /* Android 12+ may still hold a foreground-service notification back for
           ten seconds even at DEFAULT importance. This flag opts out of that
           deferral entirely, which is what makes the row appear the instant the
           call connects. */
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }

        Bitmap mark = AzolveMessagingService.largeIcon(this);
        if (mark != null) b.setLargeIcon(mark);

        /* Real controls, not just a label. The row used to offer one "Return to
           call" tap target and nothing else, so from the shade there was no way
           to mute or hang up — the only way to act on a call was to bring the
           whole app back to the foreground. */
        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this,
                        micOn ? R.drawable.ic_action_mic : R.drawable.ic_action_mic_off),
                micOn ? "Mute" : "Unmute",
                broadcast(CallActionReceiver.ACTION_CALL_MUTE, 11)).build());
        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_action_speaker),
                "Speaker",
                broadcast(CallActionReceiver.ACTION_CALL_SPEAKER, 12)).build());
        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_action_decline),
                "End call",
                broadcast(CallActionReceiver.ACTION_CALL_END, 13)).build());
        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_action_open), "Return", pi).build());

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) b.setVisibility(Notification.VISIBILITY_PUBLIC);
        return b.build();
    }

    @Override
    public void onDestroy() {
        running = false;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
