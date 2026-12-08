package io.azolve.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

/**
 * Receives Firebase Cloud Messaging pushes for AZOLVE CHAT.
 *
 * Two shapes arrive here:
 *   1. A "notification" payload, which Android draws itself when the app is in
 *      the background. Nothing to do.
 *   2. A "data" payload, which always arrives here even when the app is dead.
 *      That is the one that matters for calls, because a ringing phone needs a
 *      full-screen intent and a loud channel, not a quiet tray entry.
 *
 * The server sends calls data-only and high priority on purpose: a
 * system-drawn notification cannot carry a full-screen intent, so the phone
 * would buzz in the tray instead of ringing over the lock screen.
 */
public class AzolveMessagingService extends FirebaseMessagingService {

    /**
     * v2 on purpose.
     *
     * A notification channel is immutable once created: sound, importance and
     * vibration can never be changed by an app afterwards, only by the user.
     * v1 was created without a ringtone, so every call arrived with the short
     * default notification blip instead of a ring. A new id is the only way to
     * ship a channel that actually rings.
     */
    public static final String CHANNEL_CALLS = "azolve_calls_v2";
    public static final String CHANNEL_MESSAGES = "azolve_messages";
    /** The old, sound-less call channel. Deleted on upgrade. */
    private static final String CHANNEL_CALLS_LEGACY = "azolve_calls";

    public static final String ACTION_DECLINE = "io.azolve.chat.DECLINE_CALL";
    public static final String ACTION_ACCEPT = "io.azolve.chat.ACCEPT_CALL";
    /** Swiping the call notification away also silences the ring. */
    public static final String ACTION_DISMISS = "io.azolve.chat.DISMISS_CALL";

    /**
     * How long the page gets to answer "yes, I claimed this call" before the OS
     * takes over.
     *
     * This used to be a flat 1.5 s fallback that fired whether or not the page
     * had claimed the call, so a foreground app drew its own call screen and
     * then a system notification appeared on top of it a second and a half
     * later. The fallback now only runs if the page never answered at all.
     */
    private static final long FOREGROUND_GRACE_MS = 3000;

    /** Group key so every message notification stacks under one heading. */
    private static final String GROUP_MESSAGES = "io.azolve.chat.MESSAGES";
    /** Stable id for the group summary row. */
    private static final int SUMMARY_ID = 0x4D5347;

    private final Handler handler = new Handler(Looper.getMainLooper());

    @Override
    public void onCreate() {
        super.onCreate();
        ensureChannels(this);
    }

    /** Android 8+ refuses to post to a channel that was never created. */
    public static void ensureChannels(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;

        try { nm.deleteNotificationChannel(CHANNEL_CALLS_LEGACY); } catch (Throwable ignored) { }

        NotificationChannel calls = new NotificationChannel(
                CHANNEL_CALLS, "Incoming calls", NotificationManager.IMPORTANCE_HIGH);
        calls.setDescription("Rings when someone calls you on AZOLVE CHAT");
        calls.enableVibration(true);
        calls.setVibrationPattern(new long[]{0, 900, 500, 900, 500, 900});
        calls.setBypassDnd(true);
        calls.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        calls.setShowBadge(true);
        calls.setLightColor(BRAND);
        calls.enableLights(true);

        /* The actual ringtone. A call that arrives with the default "ping" is a
           call nobody notices, which is the complaint this fixes. */
        Uri ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
        if (ring == null) ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        if (ring != null) {
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build();
            calls.setSound(ring, attrs);
        }
        nm.createNotificationChannel(calls);

        NotificationChannel msgs = new NotificationChannel(
                CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_DEFAULT);
        msgs.setDescription("New messages and mentions");
        msgs.enableVibration(true);
        msgs.setShowBadge(true);
        msgs.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        msgs.setLightColor(BRAND);
        msgs.enableLights(true);
        nm.createNotificationChannel(msgs);
    }

    @Override
    public void onNewToken(String token) {
        super.onNewToken(token);
        /* The WebView may not be alive yet, so hand the token to the bridge and
           let it deliver whenever the page next asks. */
        PushBridge.setToken(token);
        /* Firebase rotates a token on its own schedule — app updated, data
           cleared, install restored on a new device. Previously the new token
           sat in SharedPreferences until the app was next opened, so a phone
           that had been closed for a while received no notifications and no
           calls. Push it to the server now, using the stored session. */
        final Context ctx = getApplicationContext();
        final String session = PushBridge.sessionToken(ctx);
        if (session == null || session.isEmpty()) return;
        new Thread(() -> registerToken(ctx, token, session)).start();
    }

    /** POST /api/push/fcm/register with the stored session. Best effort. */
    private static void registerToken(Context ctx, String token, String session) {
        String base = BuildConfig.APP_URL;
        if (base == null || base.isEmpty()) return;
        if (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        java.net.HttpURLConnection c = null;
        try {
            java.net.URL url = new java.net.URL(base + "/api/push/fcm/register");
            c = (java.net.HttpURLConnection) url.openConnection();
            c.setRequestMethod("POST");
            c.setConnectTimeout(10000);
            c.setReadTimeout(10000);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("Authorization", "Bearer " + session);
            String body = "{\"token\":\"" + token.replace("\\", "\\\\").replace("\"", "\\\"")
                    + "\",\"platform\":\"android\"}";
            java.io.OutputStream os = c.getOutputStream();
            os.write(body.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            os.close();
            int code = c.getResponseCode();
            android.util.Log.i("AzolvePush", "token re-registered: HTTP " + code);
        } catch (Throwable t) {
            android.util.Log.w("AzolvePush", "token re-register failed: " + t.getMessage());
        } finally {
            if (c != null) try { c.disconnect(); } catch (Throwable ignored) { }
        }
    }

    @Override
    public void onMessageReceived(RemoteMessage msg) {
        Map<String, String> data = msg.getData();
        String kind = data.get("kind");

        String title = data.get("title");
        String body = data.get("body");
        if (title == null && msg.getNotification() != null) title = msg.getNotification().getTitle();
        if (body == null && msg.getNotification() != null) body = msg.getNotification().getBody();
        if (title == null) title = "AZOLVE CHAT";

        final String fTitle = title;
        final String fBody = body == null ? "" : body;
        final String callId = data.get("callId");
        final String fromId = data.get("fromId");
        final String type = data.get("type");
        final String fromName = data.get("fromName");
        final String declineToken = data.get("declineToken");
        final String conversationId = data.get("conversationId");

        /* ------------------------------------------------------------------
           A call that has already finished.
           The server pushes one of these when the caller hangs up, when the
           call is answered on another device, or when it rings out. Without
           it the ringing notification and the full-screen ring screen stayed
           up for the full 45 second window even though nobody was calling any
           more.
        ------------------------------------------------------------------ */
        boolean callOver = "call_ended".equals(kind) || "call_cancelled".equals(kind)
                || "call_missed".equals(kind) || "call_declined".equals(kind);
        if (callOver) {
            /* Silence the ringtone first: the ring service is what keeps the
               phone ringing on an unlocked screen, and it is independent of the
               notification, so cancelling the notification alone left the phone
               ringing at a call that was already over. */
            CallRingService.stopIfRinging(this, callId);
            if (callId != null) {
                try {
                    NotificationManager nm = getSystemService(NotificationManager.class);
                    if (nm != null) nm.cancel(callNotificationId(callId));
                } catch (Throwable ignored) { }
                IncomingCallActivity.finishIfShowing(callId);
            }
            /* A missed or declined call still deserves a quiet trace, but it
               must replace the ringing entry rather than appear as an ordinary
               chat message. Same id, no full-screen intent, not ongoing. */
            if (("call_missed".equals(kind) || "call_declined".equals(kind)) && callId != null) {
                showStatus(this, fTitle, fBody, callId, conversationId);
            }
            return;
        }

        boolean isCall = "call".equals(kind) || "incoming_call".equals(kind);

        if (!isCall) {
            show(this, fTitle, fBody, CHANNEL_MESSAGES, callId, false,
                    fromId, type, fromName, declineToken, conversationId);
            return;
        }

        /* The app is open and the page is running, so let the page ring. That is
           the same stage the socket would have opened, and it avoids a native
           ring screen on top of a call the user is already looking at. The
           decision is made by the page's own answer, not by a timer: the old
           fixed 1.5 s fallback fired before the async evaluateJavascript result
           came back, which is why a foreground app got both screens. */
        MainActivity act = MainActivity.current;
        if (act != null && MainActivity.isForeground) {
            /* onMessageReceived runs on a Firebase worker thread. WebView
               methods are single-threaded and may only be touched from the
               thread that created them, so the old direct call threw
               "A WebView method was called on thread 'FirebaseMessaging'"
               inside evaluateJavascript, the callback never ran, and the
               system notification fired immediately on top of the in-app call
               screen. Everything below is posted to the main thread. */
            handler.post(() -> {
                final boolean[] answered = {false};
                try {
                    act.evalJsWithResult(
                            nativeCallJs(callId, fromId, fromName, type, declineToken, conversationId),
                            value -> {
                                answered[0] = true;
                                /* "true" means the page mounted its own call stage. */
                                if ("true".equals(value)) {
                                    /* The page owns the call now: make sure no
                                       ringing notification or ringtone is left
                                       over from an earlier delivery of the same
                                       call. */
                                    CallRingService.stopIfRinging(
                                            AzolveMessagingService.this, callId);
                                    try {
                                        NotificationManager nm =
                                                getSystemService(NotificationManager.class);
                                        if (nm != null) nm.cancel(callNotificationId(callId));
                                    } catch (Throwable ignored) { }
                                } else {
                                    show(AzolveMessagingService.this, fTitle, fBody, CHANNEL_CALLS,
                                            callId, true, fromId, type, fromName, declineToken,
                                            conversationId);
                                }
                            });
                } catch (Throwable t) {
                    android.util.Log.w("AzolvePush", "call hand-off failed: " + t.getMessage());
                    answered[0] = true;
                    show(AzolveMessagingService.this, fTitle, fBody, CHANNEL_CALLS,
                            callId, true, fromId, type, fromName, declineToken, conversationId);
                    return;
                }
                handler.postDelayed(() -> {
                    if (answered[0]) return;
                    /* The WebView never answered: frozen JS, a crashed bundle, a
                       signed-out session. A call must never be lost because the
                       page was asleep, so the OS takes over. */
                    show(AzolveMessagingService.this, fTitle, fBody, CHANNEL_CALLS,
                            callId, true, fromId, type, fromName, declineToken, conversationId);
                }, FOREGROUND_GRACE_MS);
            });
            return;
        }

        show(this, fTitle, fBody, CHANNEL_CALLS, callId, true,
                fromId, type, fromName, declineToken, conversationId);
    }

    /** The snippet the page evaluates to claim a call pushed while it is open. */
    private static String nativeCallJs(String callId, String fromId, String fromName,
                                       String type, String declineToken, String conversationId) {
        StringBuilder sb = new StringBuilder("(function(){try{");
        sb.append("var h=window.__azolveNativeCall;");
        sb.append("if(typeof h!=='function')return false;");
        sb.append("h({callId:").append(quote(callId))
                .append(",fromId:").append(quote(fromId))
                .append(",fromName:").append(quote(fromName))
                .append(",type:").append(quote(type))
                .append(",declineToken:").append(quote(declineToken))
                .append(",conversationId:").append(quote(conversationId))
                .append("});return true;}catch(e){return false;}})()");
        return sb.toString();
    }

    private static String quote(String s) {
        return org.json.JSONObject.quote(s == null ? "" : s);
    }

    /* The product mark, decoded once. Every notification in the shade used to
       show only the small icon, which Android renders as a flat white glyph on
       a grey tile - so AZOLVE rows looked like a system alert rather than an
       app. A large icon is what makes the row look finished. */
    private static Bitmap largeIcon;

    static Bitmap largeIcon(Context ctx) {
        if (largeIcon != null && !largeIcon.isRecycled()) return largeIcon;
        try {
            largeIcon = BitmapFactory.decodeResource(ctx.getResources(), R.mipmap.ic_notification_large);
        } catch (Throwable t) {
            largeIcon = null;
        }
        return largeIcon;
    }

    /** Brand blue, sampled from the launcher gradient. */
    static final int BRAND = 0xFF5B6CFA;

    /** Draws the notification. Also used by MainActivity for a cold-start push. */
    static void show(Context ctx, String title, String body, String channel,
                     String callId, boolean isCall) {
        show(ctx, title, body, channel, callId, isCall, null, null, null, null, null);
    }

    /**
     * Draws the notification.
     *
     * The caller's id, the call type and the caller's name travel with the
     * PendingIntent because MainActivity needs them to build the `?answer=` URL.
     * Without them the app can open on a call notification but cannot join the
     * call — CallHost requires a peer id to mount the stage, so it silently did
     * nothing and the user saw a black screen.
     *
     * `conversationId` is the same idea for ordinary messages: tapping a message
     * notification has to open that thread, not the home screen.
     */
    static void show(Context ctx, String title, String body, String channel,
                     String callId, boolean isCall,
                     String fromId, String callType, String fromName,
                     String declineToken, String conversationId) {
        ensureChannels(ctx);
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;

        int reqCode = (callId != null && isCall)
                ? callId.hashCode()
                : (int) (System.currentTimeMillis() & 0x7fffffff);

        /* Tapping the body joins the call, or opens the conversation. */
        Intent open = new Intent(ctx, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (callId != null) open.putExtra("callId", callId);
        if (conversationId != null && conversationId.length() > 0) {
            open.putExtra("conversationId", conversationId);
        }
        if (isCall) {
            open.putExtra("openCall", true);
            if (fromId != null) open.putExtra("fromId", fromId);
            if (callType != null) open.putExtra("type", callType);
            if (fromName != null) open.putExtra("fromName", fromName);
        }
        PendingIntent pi = PendingIntent.getActivity(ctx, reqCode, open, flags);

        /* The full-screen intent must NOT be the WebView. See
           IncomingCallActivity: a full-screen intent aimed at MainActivity is
           drawn behind the keyguard and has to cold-boot the bundle, which is
           exactly the blank screen people were seeing when a call arrived. */
        PendingIntent fullScreen = null;
        if (isCall && callId != null) {
            Intent ring = new Intent(ctx, IncomingCallActivity.class);
            ring.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            ring.putExtra(IncomingCallActivity.EXTRA_CALL_ID, callId);
            if (fromId != null) ring.putExtra(IncomingCallActivity.EXTRA_FROM_ID, fromId);
            if (callType != null) ring.putExtra(IncomingCallActivity.EXTRA_TYPE, callType);
            if (fromName != null) ring.putExtra(IncomingCallActivity.EXTRA_FROM_NAME, fromName);
            if (declineToken != null) ring.putExtra(IncomingCallActivity.EXTRA_DECLINE_TOKEN, declineToken);
            fullScreen = PendingIntent.getActivity(ctx, reqCode + 1, ring, flags);
        }

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(ctx, channel)
                : new Notification.Builder(ctx);

        /* Two different marks: a handset for calls, a bubble for messages, and
           the A monogram for everything else. One shared glyph meant a call and
           a chat looked identical in the status bar. */
        int smallIcon = isCall
                ? R.drawable.ic_notification_call
                : R.drawable.ic_notification_message;

        b.setContentTitle(title)
                .setContentText(body)
                .setSmallIcon(smallIcon)
                .setColor(BRAND)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .setVisibility(Notification.VISIBILITY_PUBLIC);

        Bitmap mark = largeIcon(ctx);
        if (mark != null) b.setLargeIcon(mark);

        /* A call says what kind of call it is; a message says who it is from.
           The subtext sits above the title and is the first thing read. */
        if (isCall) {
            b.setSubText("video".equalsIgnoreCase(callType) ? "Incoming video call" : "Incoming voice call");
        } else if (fromName != null && fromName.length() > 0) {
            b.setSubText(fromName);
        }

        if (body != null && body.length() > 40) {
            b.setStyle(new Notification.BigTextStyle().bigText(body).setSummaryText(title));
        }

        if (isCall) {
            b.setCategory(Notification.CATEGORY_CALL);
            /* Not ongoing any more. An ongoing notification cannot be swiped
               away, which is why a call notification that was never cancelled
               (app killed, accept path missed) sat in the shade forever. It is
               swipeable now, and swiping it silences the ring. */
            b.setOngoing(false);
            b.setPriority(Notification.PRIORITY_MAX);
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                /* Pre-O there is no channel, so the ring has to be set here. */
                Uri ring = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
                if (ring != null) b.setSound(ring);
                b.setVibrate(new long[]{0, 900, 500, 900, 500, 900});
                b.setDefaults(Notification.DEFAULT_LIGHTS);
            }
            /* Not gated on Q any more: full-screen intents have existed since
               API 1, and gating them meant Android 8 and 9 phones only ever got
               a tray entry. */
            if (fullScreen != null) b.setFullScreenIntent(fullScreen, true);

            /* Accept and Decline straight from the shade, so a call can be
               handled without opening the app. The push payload already carries
               a short-lived decline token for exactly this. */
            if (callId != null) {
                Intent accept = new Intent(ctx, MainActivity.class);
                accept.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                accept.putExtra("openCall", true);
                accept.putExtra("callId", callId);
                if (fromId != null) accept.putExtra("fromId", fromId);
                if (callType != null) accept.putExtra("type", callType);
                if (fromName != null) accept.putExtra("fromName", fromName);
                if (conversationId != null && conversationId.length() > 0) {
                    accept.putExtra("conversationId", conversationId);
                }
                PendingIntent acceptPi = PendingIntent.getActivity(
                        ctx, reqCode + 2, accept, flags);
                b.addAction(new Notification.Action.Builder(
                        Icon.createWithResource(ctx, R.drawable.ic_action_accept), "Accept", acceptPi).build());

                /* Decline is always offered. When the payload carries no token
                   the receiver falls back to the callId plus this device's FCM
                   token, so the caller still stops ringing. */
                Intent decline = new Intent(ctx, CallActionReceiver.class);
                decline.setAction(ACTION_DECLINE);
                decline.putExtra("callId", callId);
                if (declineToken != null) decline.putExtra("declineToken", declineToken);
                PendingIntent declinePi = PendingIntent.getBroadcast(
                        ctx, reqCode + 3, decline, flags);
                b.addAction(new Notification.Action.Builder(
                        Icon.createWithResource(ctx, R.drawable.ic_action_decline), "Decline", declinePi).build());
            }
        } else {
            b.setCategory(Notification.CATEGORY_MESSAGE);
            /* Every message stacks under one heading instead of filling the
               shade with a separate row per message. */
            b.setGroup(GROUP_MESSAGES);
            b.setOnlyAlertOnce(false);
            /* An "Open chat" action, so a message can be read without hunting
               for the right row in the shade. */
            b.addAction(new Notification.Action.Builder(
                    Icon.createWithResource(ctx, R.drawable.ic_action_open), "Open chat", pi).build());
        }

        /* A call notification gets a stable id derived from the callId so that
           IncomingCallActivity can dismiss it the moment the user accepts or
           declines on the native ring screen. Anything else keeps a unique id
           so two messages never overwrite each other. */
        int id = (isCall && callId != null) ? callId.hashCode() : reqCode;

        if (isCall && callId != null) {
            /* Swiping the call away is a dismissal: stop the ring with it. */
            Intent dismiss = new Intent(ctx, CallActionReceiver.class);
            dismiss.setAction(ACTION_DISMISS);
            dismiss.putExtra("callId", callId);
            b.setDeleteIntent(PendingIntent.getBroadcast(ctx, reqCode + 4, dismiss, flags));
        }

        Notification built = null;
        try {
            built = b.build();
            nm.notify(id, built);
            if (!isCall) postGroupSummary(ctx, nm, flags);
        } catch (Throwable t) {
            android.util.Log.w("AzolvePush", "could not post notification: " + t.getMessage());
        }

        /* A notification channel plays its sound once and cannot loop, and a
           full-screen intent is only launched on a locked screen. The ring
           service is what makes an unlocked phone ring for the whole 45 s.
           The notification is handed over as well so the service can promote
           itself to a foreground service if Android refuses a background
           service start. */
        if (isCall && callId != null) {
            CallRingService.start(ctx, callId, built, id);
        }
    }

    /** The single "AZOLVE CHAT" row that all message notifications collapse into. */
    private static void postGroupSummary(Context ctx, NotificationManager nm, int flags) {
        try {
            Intent open = new Intent(ctx, MainActivity.class);
            open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pi = PendingIntent.getActivity(ctx, SUMMARY_ID, open, flags);
            Notification.Builder sb = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(ctx, CHANNEL_MESSAGES)
                    : new Notification.Builder(ctx);
            sb.setContentTitle("AZOLVE CHAT")
                    .setContentText("New messages")
                    .setSmallIcon(R.drawable.ic_notification)
                    .setColor(BRAND)
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .setGroup(GROUP_MESSAGES)
                    .setGroupSummary(true)
                    .setCategory(Notification.CATEGORY_MESSAGE);
            Bitmap mark = largeIcon(ctx);
            if (mark != null) sb.setLargeIcon(mark);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                /* Only the children should buzz; the summary stays silent. */
                sb.setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN);
            }
            nm.notify(SUMMARY_ID, sb.build());
        } catch (Throwable ignored) { }
    }

    /**
     * A finished call: "Missed call from X", "X declined your call".
     *
     * It reuses the ringing notification's id on purpose, so it replaces the
     * ringing entry instead of leaving a stuck one behind or showing up as an
     * ordinary chat message.
     */
    static void showStatus(Context ctx, String title, String body, String callId, String conversationId) {
        ensureChannels(ctx);
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;

        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;

        Intent open = new Intent(ctx, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (conversationId != null && conversationId.length() > 0) {
            open.putExtra("conversationId", conversationId);
        }
        PendingIntent pi = PendingIntent.getActivity(ctx, callId.hashCode() + 11, open, flags);

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(ctx, CHANNEL_MESSAGES)
                : new Notification.Builder(ctx);
        b.setContentTitle(title == null || title.length() == 0 ? "Missed call" : title)
                .setContentText(body == null ? "" : body)
                .setSmallIcon(R.drawable.ic_notification_call)
                .setColor(BRAND)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .setCategory(Notification.CATEGORY_MISSED_CALL)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setGroup(GROUP_MESSAGES)
                .setSubText("Missed call");
        Bitmap mark = largeIcon(ctx);
        if (mark != null) b.setLargeIcon(mark);
        if (body != null && body.length() > 40) {
            b.setStyle(new Notification.BigTextStyle().bigText(body));
        }
        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(ctx, R.drawable.ic_action_open), "Open chat", pi).build());
        try {
            nm.notify(callNotificationId(callId), b.build());
        } catch (Throwable ignored) { }
    }

    /** Notification id for a call, shared with IncomingCallActivity. */
    public static int callNotificationId(String callId) {
        return callId == null ? 0 : callId.hashCode();
    }
}
