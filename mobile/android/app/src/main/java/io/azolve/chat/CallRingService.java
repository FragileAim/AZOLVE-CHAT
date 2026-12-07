package io.azolve.chat;

import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.VibrationEffect;
import android.os.Vibrator;

/**
 * Rings and vibrates for as long as a call is ringing.
 *
 * <p>Why this exists: a full-screen intent is only launched by Android when the
 * device is locked or the screen is off. On an unlocked phone the system just
 * posts a heads-up notification, and a notification channel plays its sound
 * exactly once — it cannot loop. So the reported behaviour was correct and
 * unavoidable with the notification alone: the lock screen rang properly, the
 * unlocked phone gave a single blip and then silence.
 *
 * <p>The ringtone therefore lives here, in a started service that loops the
 * phone's ringtone and repeats the vibration pattern until the call is
 * answered, declined, cancelled, missed or times out. It is independent of the
 * notification and of the ring screen, so exactly one of the two paths rings:
 * if IncomingCallActivity is launched it takes the sound over and stops this
 * service, otherwise this service keeps ringing.
 *
 * <p>Deliberately not a foreground service. A foreground service would have to
 * own the notification, which makes that notification unswipeable — the exact
 * complaint about the call notification being stuck in the shade. A plain
 * started service keeps the process at service priority, which is enough for
 * the 45 second ring window, and FCM grants a short background execution
 * allowance when it delivers the push.
 */
public class CallRingService extends Service {

    public static final String ACTION_START = "io.azolve.chat.RING_START";
    public static final String ACTION_STOP = "io.azolve.chat.RING_STOP";

    private static final long[] PATTERN = new long[]{0, 900, 500, 900, 500, 900};

    /** True while a ringtone is playing. Read by IncomingCallActivity. */
    public static volatile boolean running;
    /** The call currently ringing, so a stale stop cannot silence a new call. */
    public static volatile String callId;

    private MediaPlayer player;
    private Vibrator vibrator;
    /** True when the fallback promoted this service to a foreground service. */
    private boolean foreground;

    /**
     * Start ringing for a call.
     *
     * <p>Starting a service from a background context is allowed here because
     * the caller is always a Firebase message handler, which the platform
     * temporarily allowlists for exactly this.
     */
    public static void start(Context ctx, String id) {
        start(ctx, id, null, 0);
    }

    /**
     * Start ringing, with the call notification as a fallback carrier.
     *
     * <p>Android 8+ refuses to start a plain background service unless the app
     * is temporarily allowlisted, and the allowlist that a high-priority FCM
     * message grants is not guaranteed on every OEM build. When the plain start
     * is refused the service is promoted to a foreground service instead, using
     * the call notification that has already been posted. That makes the
     * notification unswipeable for the duration of the ring — which is correct
     * behaviour for an incoming call — but it guarantees the phone rings.
     */
    public static void start(Context ctx, String id, android.app.Notification notif, int notifId) {
        if (ctx == null) return;
        if (id != null && id.equals(callId) && running) return;
        Intent i = new Intent(ctx, CallRingService.class);
        i.setAction(ACTION_START);
        i.putExtra("callId", id);
        if (notif != null) {
            i.putExtra("notification", notif);
            i.putExtra("notifId", notifId);
        }
        try {
            ctx.startService(i);
            return;
        } catch (Throwable plain) {
            android.util.Log.w("AzolveRing", "plain start refused: " + plain.getMessage());
        }
        if (notif == null) return;
        try {
            i.putExtra("foreground", true);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable t) {
            android.util.Log.w("AzolveRing", "could not start ring service: " + t.getMessage());
        }
    }

    /** Stop ringing. Safe to call when nothing is ringing. */
    public static void stop(Context ctx) {
        running = false;
        callId = null;
        if (ctx == null) return;
        try {
            ctx.stopService(new Intent(ctx, CallRingService.class));
        } catch (Throwable t) {
            android.util.Log.w("AzolveRing", "could not stop ring service: " + t.getMessage());
        }
    }

    /** Stop only if the ringing call is the one given, so a late stop is harmless. */
    public static void stopIfRinging(Context ctx, String id) {
        if (id == null || id.length() == 0) return;
        if (id.equals(callId)) stop(ctx);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();
        if (ACTION_STOP.equals(action)) {
            teardown();
            stopSelf();
            return START_NOT_STICKY;
        }

        String id = intent == null ? null : intent.getStringExtra("callId");
        /* A second, different call arriving while one rings replaces it. */
        if (callId != null && id != null && !id.equals(callId)) teardown();
        callId = id;
        running = true;

        /* Only the fallback path asks for this, and it must happen immediately
           or the platform kills the process. */
        boolean fg = intent != null && intent.getBooleanExtra("foreground", false);
        if (fg) {
            try {
                android.app.Notification n =
                        intent.getParcelableExtra("notification");
                int nid = intent.getIntExtra("notifId", 0x0C412);
                if (n != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(nid, n,
                                android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                    } else {
                        startForeground(nid, n);
                    }
                    foreground = true;
                }
            } catch (Throwable t) {
                android.util.Log.w("AzolveRing", "ring foreground failed: " + t.getMessage());
                /* Never leave the "started but never called startForeground"
                   state behind: that is a guaranteed process kill. */
                running = false;
                teardown();
                stopSelf();
                return START_NOT_STICKY;
            }
        }

        startSound();
        return START_NOT_STICKY;
    }

    private void startSound() {
        if (player != null) return;
        try {
            Uri ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (ring == null) ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            if (ring != null) {
                player = new MediaPlayer();
                player.setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build());
                player.setDataSource(this, ring);
                player.setLooping(true);
                player.prepare();
                player.start();
            }
        } catch (Throwable t) {
            android.util.Log.w("AzolveRing", "ringtone failed: " + t.getMessage());
            releasePlayer();
        }

        try {
            vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
            if (vibrator != null && vibrator.hasVibrator()) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    /* Repeat from index 0 for as long as the call rings. */
                    vibrator.vibrate(VibrationEffect.createWaveform(PATTERN, 0));
                } else {
                    vibrator.vibrate(PATTERN, 0);
                }
            }
        } catch (Throwable t) {
            android.util.Log.w("AzolveRing", "vibration failed: " + t.getMessage());
        }
    }

    private void releasePlayer() {
        try {
            if (player != null) {
                if (player.isPlaying()) player.stop();
                player.release();
            }
        } catch (Throwable ignored) { }
        player = null;
    }

    private void teardown() {
        running = false;
        if (foreground) {
            foreground = false;
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(Service.STOP_FOREGROUND_REMOVE);
                } else {
                    stopForeground(true);
                }
            } catch (Throwable ignored) { }
        }
        releasePlayer();
        try {
            if (vibrator != null) vibrator.cancel();
        } catch (Throwable ignored) { }
        vibrator = null;
    }

    @Override
    public void onDestroy() {
        teardown();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
