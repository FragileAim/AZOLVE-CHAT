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
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.IBinder;

/**
 * Owns the MediaProjection for as long as the user is sharing their screen.
 *
 * <p>Android 14 requires the projection to be obtained by a foreground service
 * that has already claimed the {@code mediaProjection} type. Calling
 * {@code getMediaProjection()} from an activity without that service running
 * throws {@code SecurityException}, so the consent result is handed to this
 * service and the projection is created here, after {@code startForeground}.
 *
 * <p>The notification is deliberate: screen capture is invisible otherwise, and
 * the system shows its own "casting" indicator regardless. This one is the app's
 * own affordance to stop sharing without hunting for the call screen.
 */
public class ScreenShareService extends Service {

    public static final String ACTION_START = "io.azolve.chat.SCREEN_START";
    public static final String ACTION_STOP = "io.azolve.chat.SCREEN_STOP";
    public static final String EXTRA_CODE = "code";
    public static final String EXTRA_DATA = "data";

    private static final String CHANNEL = "azolve_screen_share";
    private static final int NOTIFICATION_ID = 0x5C2EE;

    /** Start the service with the result of the consent dialog. */
    static void start(Context ctx, int resultCode, Intent data) {
        if (ctx == null || data == null) return;
        try {
            Intent i = new Intent(ctx, ScreenShareService.class);
            i.setAction(ACTION_START);
            i.putExtra(EXTRA_CODE, resultCode);
            i.putExtra(EXTRA_DATA, data);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) ctx.startForegroundService(i);
            else ctx.startService(i);
        } catch (Throwable t) {
            android.util.Log.w("AzolveScreen", "could not start share service: " + t.getMessage());
        }
    }

    static void stop(Context ctx) {
        if (ctx == null) return;
        try {
            Intent i = new Intent(ctx, ScreenShareService.class);
            i.setAction(ACTION_STOP);
            ctx.startService(i);
        } catch (Throwable t) {
            android.util.Log.w("AzolveScreen", "could not stop share service: " + t.getMessage());
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? ACTION_START : intent.getAction();

        if (ACTION_STOP.equals(action)) {
            ScreenShare.end();
            stopForegroundCompat();
            stopSelf();
            return START_NOT_STICKY;
        }

        ensureChannel();
        Notification n = build();

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
            } else {
                startForeground(NOTIFICATION_ID, n);
            }
        } catch (Throwable t) {
            /* If the type cannot be claimed there is no legal way to hold a
               projection on this build, so fail cleanly rather than leave the
               process in the "started a foreground service but never called
               startForeground" state, which is a guaranteed crash. */
            android.util.Log.w("AzolveScreen", "startForeground failed: " + t.getMessage());
            ScreenShare.end();
            try { stopSelf(); } catch (Throwable ignored) { }
            return START_NOT_STICKY;
        }

        /* Only now is it legal to ask for the projection. */
        int code = intent == null ? 0 : intent.getIntExtra(EXTRA_CODE, 0);
        Intent data = null;
        try {
            if (intent != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                data = intent.getParcelableExtra(EXTRA_DATA, Intent.class);
            } else if (intent != null) {
                data = intent.getParcelableExtra(EXTRA_DATA);
            }
        } catch (Throwable t) {
            android.util.Log.w("AzolveScreen", "consent data unreadable: " + t.getMessage());
        }

        ScreenShare.begin(this, code, data);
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
        NotificationChannel ch = new NotificationChannel(
                CHANNEL, "Screen sharing", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Shown while your screen is being shared in a call");
        ch.setShowBadge(false);
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
    }

    private Notification build() {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL)
                : new Notification.Builder(this);
        b.setContentTitle("Sharing your screen")
                .setContentText("Tap to return to the call")
                .setSmallIcon(R.drawable.ic_notification_screen)
                .setColor(AzolveMessagingService.BRAND)
                .setContentIntent(pi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setSubText("Screen sharing \u00b7 live");

        Bitmap mark = AzolveMessagingService.largeIcon(this);
        if (mark != null) b.setLargeIcon(mark);

        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_action_open), "Return to call", pi).build());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            b.setVisibility(Notification.VISIBILITY_PUBLIC);
        }
        return b.build();
    }

    @Override
    public void onDestroy() {
        ScreenShare.end();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
