package io.azolve.chat;

import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Handles the Decline button on a call notification.
 *
 * The notification is posted by AzolveMessagingService, which may run with the
 * app closed and nobody signed in on this device. A BroadcastReceiver is the
 * only component that can be started from a notification action without
 * bringing up an Activity, so declining a call never flashes the app open.
 *
 * The server call is authenticated by the short-lived per-call token in the
 * push payload, not by a session. Best effort: if it fails, the caller's own
 * ring timeout still ends the call.
 */
public class CallActionReceiver extends BroadcastReceiver {

    /** Actions on the ongoing-call row. They drive the page, which owns the
        peer connection and the media tracks. */
    public static final String ACTION_CALL_MUTE = "io.azolve.chat.CALL_MUTE";
    public static final String ACTION_CALL_SPEAKER = "io.azolve.chat.CALL_SPEAKER";
    public static final String ACTION_CALL_END = "io.azolve.chat.CALL_END";

    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (intent == null) return;
        final String action = intent.getAction();

        /* In-call controls. The process is alive for the whole call (the
           foreground service guarantees it), so the page can be driven
           directly. These used to not exist at all: the row said a call was
           happening and offered nothing to do about it. */
        if (ACTION_CALL_MUTE.equals(action)) { MainActivity.deliverCallAction("mute"); return; }
        if (ACTION_CALL_SPEAKER.equals(action)) { MainActivity.deliverCallAction("speaker"); return; }
        if (ACTION_CALL_END.equals(action)) { MainActivity.deliverCallAction("end"); return; }

        final String callId = intent.getStringExtra("callId");
        final String token = intent.getStringExtra("declineToken");

        /* Swiping the call notification away, or accepting it, must silence the
           ringtone as well. The ring lives in its own service so that an
           unlocked phone keeps ringing, which means cancelling the notification
           on its own used to leave the phone ringing at nobody. */
        if (AzolveMessagingService.ACTION_DISMISS.equals(action)) {
            CallRingService.stopIfRinging(ctx, callId);
            if (callId != null) {
                try {
                    NotificationManager nm =
                            (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                    if (nm != null) nm.cancel(AzolveMessagingService.callNotificationId(callId));
                } catch (Throwable ignored) { }
            }
            return;
        }

        if (!AzolveMessagingService.ACTION_DECLINE.equals(action)) return;

        /* Drop the ringing entry immediately; the network call can take a
           moment and the user has already made their choice. */
        CallRingService.stopIfRinging(ctx, callId);
        if (callId != null) {
            try {
                NotificationManager nm =
                        (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null) nm.cancel(AzolveMessagingService.callNotificationId(callId));
            } catch (Throwable ignored) { }
        }

        /* A decline must always reach the server. When the payload carried no
           token the tap used to be local-only and the caller kept ringing, so
           fall back to the callId plus this device's own FCM token — a
           credential the server can check against the call's callee. */
        final String device = deviceToken(ctx);
        if ((token == null || token.isEmpty()) && (callId == null || callId.isEmpty())) return;

        final Context app = ctx.getApplicationContext();
        new Thread(() -> postDecline(app, token, callId, device)).start();
    }

    private static String deviceToken(Context ctx) {
        try {
            android.content.SharedPreferences sp =
                    ctx.getSharedPreferences("azolve_push", Context.MODE_PRIVATE);
            String t = sp.getString("fcm_token", "");
            return t == null ? "" : t;
        } catch (Throwable t) {
            return "";
        }
    }

    private static void postDecline(Context ctx, String token, String callId, String device) {
        String base = BuildConfig.APP_URL;
        if (base == null || base.isEmpty()) return;
        if (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        HttpURLConnection c = null;
        try {
            URL url = new URL(base + "/api/push/decline");
            c = (HttpURLConnection) url.openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            String body;
            if (token != null && !token.isEmpty()) {
                body = "{\"token\":\"" + token.replace("\\", "\\\\").replace("\"", "\\\"") + "\"}";
            } else {
                body = "{\"callId\":\"" + callId.replace("\\", "\\\\").replace("\"", "\\\"")
                        + "\",\"deviceToken\":\"" + (device == null ? "" : device.replace("\\", "\\\\").replace("\"", "\\\"")) + "\"}";
            }
            OutputStream os = c.getOutputStream();
            os.write(body.getBytes(StandardCharsets.UTF_8));
            os.close();
            c.getResponseCode();
        } catch (Throwable ignored) {
            /* The caller's ring timeout is the backstop. */
        } finally {
            if (c != null) try { c.disconnect(); } catch (Throwable ignored) { }
        }
    }
}
