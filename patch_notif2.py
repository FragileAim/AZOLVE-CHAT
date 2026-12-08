import io

# ---------------------------------------------------- CallForegroundService
p = 'mobile/android/app/src/main/java/io/azolve/chat/CallForegroundService.java'
s = io.open(p, encoding='utf-8').read()
orig = s

old = """import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;"""
new = """import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;"""
assert s.count(old) == 1, 'imports'
s = s.replace(old, new)

old = """    /** True while a call is being kept alive. Read by MainActivity.onPause. */
    public static volatile boolean running;"""
new = """    /** True while a call is being kept alive. Read by MainActivity.onPause. */
    public static volatile boolean running;

    /** When the call connected, so the notification can tick up a live timer. */
    private long startedAt;"""
assert s.count(old) == 1, 'field'
s = s.replace(old, new)

old = """        Notification n = build(peer, video);"""
new = """        if (startedAt == 0) startedAt = SystemClock.elapsedRealtime();
        Notification n = build(peer, video);"""
assert s.count(old) == 1, 'startedAt set'
s = s.replace(old, new)

old = """        b.setContentTitle(title)
                .setContentText("Tap to return to the call")
                .setSmallIcon(R.drawable.ic_notification)
                .setContentIntent(pi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_CALL);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) b.setVisibility(Notification.VISIBILITY_PUBLIC);
        return b.build();"""
new = """        b.setContentTitle(title)
                .setContentText("Tap to return to the call")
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
                .setSubText(video ? "Video call \\u00b7 ongoing" : "Voice call \\u00b7 ongoing");

        Bitmap mark = AzolveMessagingService.largeIcon(this);
        if (mark != null) b.setLargeIcon(mark);

        /* One tap target that says what it does, instead of relying on the user
           guessing that the body is tappable. */
        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_action_open), "Return to call", pi).build());

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) b.setVisibility(Notification.VISIBILITY_PUBLIC);
        return b.build();"""
assert s.count(old) == 1, 'build'
s = s.replace(old, new)

old = """    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL, "Ongoing call", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Shown while a call is in progress so audio keeps working");
        ch.setShowBadge(false);
        ch.setSound(null, null);
        ch.enableVibration(false);
        nm.createNotificationChannel(ch);
    }"""
new = """    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL, "Ongoing call", NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Shown while a call is in progress so audio keeps working");
        ch.setShowBadge(false);
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
    }"""
assert s.count(old) == 1, 'channel'
s = s.replace(old, new)

assert s != orig
io.open(p, 'w', encoding='utf-8').write(s)
print('CallForegroundService patched')

# ---------------------------------------------------- ScreenShareService
p = 'mobile/android/app/src/main/java/io/azolve/chat/ScreenShareService.java'
s = io.open(p, encoding='utf-8').read()
orig = s

old = """import android.os.Build;
import android.os.IBinder;"""
new = """import android.graphics.Bitmap;
import android.graphics.drawable.Icon;
import android.os.Build;
import android.os.IBinder;"""
assert s.count(old) == 1, 'screen imports'
s = s.replace(old, new)

old = """        b.setContentTitle("Sharing your screen")
                .setContentText("Tap to return to the call")
                .setSmallIcon(R.drawable.ic_notification)
                .setContentIntent(pi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false);"""
new = """        b.setContentTitle("Sharing your screen")
                .setContentText("Tap to return to the call")
                .setSmallIcon(R.drawable.ic_notification_screen)
                .setColor(AzolveMessagingService.BRAND)
                .setContentIntent(pi)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setSubText("Screen sharing \\u00b7 live");

        Bitmap mark = AzolveMessagingService.largeIcon(this);
        if (mark != null) b.setLargeIcon(mark);

        b.addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_action_open), "Return to call", pi).build());"""
assert s.count(old) == 1, 'screen build'
s = s.replace(old, new)

old = """        ch.setSound(null, null);
        ch.enableVibration(false);
        nm.createNotificationChannel(ch);"""
new = """        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);"""
assert s.count(old) == 1, 'screen channel'
s = s.replace(old, new)

assert s != orig
io.open(p, 'w', encoding='utf-8').write(s)
print('ScreenShareService patched')
