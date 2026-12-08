import io

p = 'mobile/android/app/src/main/java/io/azolve/chat/AzolveMessagingService.java'
s = io.open(p, encoding='utf-8').read()
orig = s

# ---------------------------------------------------------------- imports
old = """import android.graphics.Color;"""
new = """import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;"""
assert s.count(old) == 1, 'imports'
s = s.replace(old, new)

# ------------------------------------------------- large-icon helper + brand
old = """    /** Draws the notification. Also used by MainActivity for a cold-start push. */"""
new = """    /* The product mark, decoded once. Every notification in the shade used to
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

    /** Draws the notification. Also used by MainActivity for a cold-start push. */"""
assert s.count(old) == 1, 'helper anchor'
s = s.replace(old, new)

# ------------------------------------------------------ call / message body
old = """        b.setContentTitle(title)
                .setContentText(body)
                /* The product mark, not android.R.drawable.sym_action_call.
                   The system drawable was the generic handset every app gets,
                   which is the "generic Android icon" report. */
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(0xFF2B50FF)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .setVisibility(Notification.VISIBILITY_PUBLIC);

        if (body != null && body.length() > 40
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN) {
            b.setStyle(new Notification.BigTextStyle().bigText(body));
        }
"""
new = """        /* Two different marks: a handset for calls, a bubble for messages, and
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
"""
assert s.count(old) == 1, 'call/message body'
s = s.replace(old, new)

# ---------------------------------------------------------- action icons
old = """                b.addAction(new Notification.Action.Builder(
                        android.R.drawable.sym_action_call, "Accept", acceptPi).build());"""
new = """                b.addAction(new Notification.Action.Builder(
                        Icon.createWithResource(ctx, R.drawable.ic_action_accept), "Accept", acceptPi).build());"""
assert s.count(old) == 1, 'accept action'
s = s.replace(old, new)

old = """                b.addAction(new Notification.Action.Builder(
                        android.R.drawable.ic_menu_close_clear_cancel, "Decline", declinePi).build());"""
new = """                b.addAction(new Notification.Action.Builder(
                        Icon.createWithResource(ctx, R.drawable.ic_action_decline), "Decline", declinePi).build());"""
assert s.count(old) == 1, 'decline action'
s = s.replace(old, new)

# --------------------------------------------------- message group + number
old = """        } else {
            b.setCategory(Notification.CATEGORY_MESSAGE);
            /* Every message stacks under one heading instead of filling the
               shade with a separate row per message. */
            b.setGroup(GROUP_MESSAGES);
        }"""
new = """        } else {
            b.setCategory(Notification.CATEGORY_MESSAGE);
            /* Every message stacks under one heading instead of filling the
               shade with a separate row per message. */
            b.setGroup(GROUP_MESSAGES);
            b.setOnlyAlertOnce(false);
            /* An "Open chat" action, so a message can be read without hunting
               for the right row in the shade. */
            b.addAction(new Notification.Action.Builder(
                    Icon.createWithResource(ctx, R.drawable.ic_action_open), "Open chat", pi).build());
        }"""
assert s.count(old) == 1, 'message group'
s = s.replace(old, new)

# ------------------------------------------------------------- summary row
old = """            sb.setContentTitle("AZOLVE CHAT")
                    .setContentText("New messages")
                    .setSmallIcon(R.drawable.ic_notification)
                    .setColor(0xFF2B50FF)
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .setGroup(GROUP_MESSAGES)
                    .setGroupSummary(true)
                    .setCategory(Notification.CATEGORY_MESSAGE);"""
new = """            sb.setContentTitle("AZOLVE CHAT")
                    .setContentText("New messages")
                    .setSmallIcon(R.drawable.ic_notification)
                    .setColor(BRAND)
                    .setAutoCancel(true)
                    .setContentIntent(pi)
                    .setGroup(GROUP_MESSAGES)
                    .setGroupSummary(true)
                    .setCategory(Notification.CATEGORY_MESSAGE);
            Bitmap mark = largeIcon(ctx);
            if (mark != null) sb.setLargeIcon(mark);"""
assert s.count(old) == 1, 'summary'
s = s.replace(old, new)

# ------------------------------------------------------------ missed call
old = """        b.setContentTitle(title == null || title.length() == 0 ? "Missed call" : title)
                .setContentText(body == null ? "" : body)
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(0xFF2B50FF)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .setCategory(Notification.CATEGORY_MISSED_CALL)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setGroup(GROUP_MESSAGES);"""
new = """        b.setContentTitle(title == null || title.length() == 0 ? "Missed call" : title)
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
                Icon.createWithResource(ctx, R.drawable.ic_action_open), "Open chat", pi).build());"""
assert s.count(old) == 1, 'missed call'
s = s.replace(old, new)

# ----------------------------------------------------------- channel polish
old = """        NotificationChannel msgs = new NotificationChannel(
                CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_DEFAULT);
        msgs.setDescription("New messages and mentions");
        msgs.enableVibration(true);
        nm.createNotificationChannel(msgs);"""
new = """        NotificationChannel msgs = new NotificationChannel(
                CHANNEL_MESSAGES, "Messages", NotificationManager.IMPORTANCE_DEFAULT);
        msgs.setDescription("New messages and mentions");
        msgs.enableVibration(true);
        msgs.setShowBadge(true);
        msgs.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        msgs.setLightColor(BRAND);
        msgs.enableLights(true);
        nm.createNotificationChannel(msgs);"""
assert s.count(old) == 1, 'message channel'
s = s.replace(old, new)

old = """        calls.setLightColor(Color.parseColor("#2B50FF"));"""
new = """        calls.setLightColor(BRAND);"""
assert s.count(old) == 1, 'call channel light'
s = s.replace(old, new)

# Icon needs importing on API 23+; it has existed since then, and the app's
# minSdk is well above it, so a plain import is safe.
old = """import android.graphics.BitmapFactory;"""
new = """import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;"""
assert s.count(old) == 1, 'icon import'
s = s.replace(old, new)

assert s != orig
io.open(p, 'w', encoding='utf-8').write(s)
print('AzolveMessagingService patched')
