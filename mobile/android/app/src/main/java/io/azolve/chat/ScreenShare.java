package io.azolve.chat;

import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.WindowManager;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

/**
 * Screen capture for the call screen.
 *
 * <p>WebView does not implement {@code navigator.mediaDevices.getDisplayMedia}.
 * The dock button called it, the call threw, and the catch block turned that
 * into "Screen share cancelled" — so sharing a screen from the app was
 * impossible no matter what the user did. Android's own MediaProjection API is
 * the only way in, and it lives in the shell.
 *
 * <p>The capture is a mirror of the display rendered into an ImageReader. Every
 * frame is scaled down, JPEG-compressed and kept as a single base64 string that
 * the page polls. Polling rather than pushing matters: WebView is
 * single-threaded, so pushing frames with {@code evaluateJavascript} would put
 * the whole capture rate on the UI thread and stutter the call. The page asks
 * for a frame when it is ready to draw one, which keeps the bridge quiet and
 * lets the frame rate follow what the device can actually manage.
 *
 * <p>Everything is wrapped in try/catch. An exception thrown out of a method the
 * WebView calls kills the renderer silently, which is undiagnosable in the
 * field, so nothing here is allowed to throw.
 */
final class ScreenShare {

    private static final String TAG = "AzolveScreen";

    /** Longest edge of the captured image. 1024 keeps text legible while the
        per-frame JPEG stays small enough to cross the bridge at video rates. */
    private static final int MAX_EDGE = 1024;
    private static final int JPEG_QUALITY = 55;

    private static volatile boolean running = false;
    private static volatile String latest = null;
    private static volatile int frameWidth = 0;
    private static volatile int frameHeight = 0;

    private static MediaProjection projection;
    private static VirtualDisplay display;
    private static ImageReader reader;
    private static HandlerThread thread;
    private static Handler handler;

    private ScreenShare() { }

    static boolean running() { return running; }
    static String latest() { return latest; }
    static int width() { return frameWidth; }
    static int height() { return frameHeight; }

    /** Forget the last frame without touching the projection. */
    static void clearFrame() { latest = null; }

    /**
     * Start mirroring the display.
     *
     * @param resultCode the code from the consent dialog
     * @param data       the intent the consent dialog returned
     */
    static synchronized void begin(Context ctx, int resultCode, Intent data) {
        if (running) return;
        if (ctx == null || data == null) {
            Log.w(TAG, "begin without consent data");
            return;
        }

        MediaProjectionManager mpm =
                (MediaProjectionManager) ctx.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
        if (mpm == null) {
            Log.w(TAG, "no MediaProjectionManager");
            return;
        }

        try {
            projection = mpm.getMediaProjection(resultCode, data);
        } catch (Throwable t) {
            Log.w(TAG, "getMediaProjection failed: " + t.getMessage());
            projection = null;
        }
        if (projection == null) {
            Log.w(TAG, "consent refused or projection unavailable");
            return;
        }

        try {
            int[] size = targetSize(ctx);
            frameWidth = size[0];
            frameHeight = size[1];

            thread = new HandlerThread("azolve-screen");
            thread.start();
            handler = new Handler(thread.getLooper());

            reader = ImageReader.newInstance(frameWidth, frameHeight, PixelFormat.RGBA_8888, 2);
            reader.setOnImageAvailableListener(ScreenShare::onFrame, handler);

            int density = densityOf(ctx);
            display = projection.createVirtualDisplay(
                    "azolve-screen",
                    frameWidth, frameHeight, density,
                    DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                    reader.getSurface(), null, handler);

            if (display == null) {
                Log.w(TAG, "createVirtualDisplay returned null");
                teardown();
                return;
            }

            projection.registerCallback(new MediaProjection.Callback() {
                @Override public void onStop() {
                    /* The user revoked sharing from the system UI, or the OS
                       reclaimed the projection. Drop everything so the page can
                       show the button as off again. */
                    Log.i(TAG, "projection stopped by the system");
                    end();
                }
            }, handler);

            running = true;
            Log.i(TAG, "capturing at " + frameWidth + "x" + frameHeight);
        } catch (Throwable t) {
            Log.w(TAG, "begin failed: " + t.getMessage());
            teardown();
        }
    }

    /** Stop mirroring and release everything. Safe to call when not running. */
    static synchronized void end() {
        running = false;
        latest = null;
        teardown();
    }

    private static void teardown() {
        try { if (display != null) display.release(); } catch (Throwable ignored) { }
        display = null;
        try { if (reader != null) reader.close(); } catch (Throwable ignored) { }
        reader = null;
        try { if (projection != null) projection.stop(); } catch (Throwable ignored) { }
        projection = null;
        try { if (thread != null) thread.quitSafely(); } catch (Throwable ignored) { }
        thread = null;
        handler = null;
    }

    /**
     * Convert the newest captured image into a base64 JPEG.
     *
     * <p>Runs on the capture thread, never on the UI thread: the page polls the
     * already-encoded result, so the encode cost stays off the renderer.
     */
    private static void onFrame(ImageReader r) {
        Image img = null;
        Bitmap raw = null;
        Bitmap out = null;
        try {
            img = r.acquireLatestImage();
            if (img == null) return;

            Image.Plane plane = img.getPlanes()[0];
            ByteBuffer buf = plane.getBuffer();
            int rowStride = plane.getRowStride();
            int pixelStride = plane.getPixelStride();
            int w = img.getWidth();
            int h = img.getHeight();
            if (pixelStride <= 0) pixelStride = 4;

            /* The surface is free to pad each row. copyPixelsFromBuffer insists
               on a tightly packed bitmap, so the padded width is used and the
               result is cropped back to the real frame. */
            int strideWidth = rowStride / pixelStride;
            if (strideWidth < w) strideWidth = w;

            raw = Bitmap.createBitmap(strideWidth, h, Bitmap.Config.ARGB_8888);
            raw.copyPixelsFromBuffer(buf);
            out = (strideWidth == w) ? raw : Bitmap.createBitmap(raw, 0, 0, w, h);

            ByteArrayOutputStream bos = new ByteArrayOutputStream(48 * 1024);
            out.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, bos);
            byte[] jpeg = bos.toByteArray();
            bos.close();

            latest = "data:image/jpeg;base64,"
                    + Base64.encodeToString(jpeg, Base64.NO_WRAP);
        } catch (Throwable t) {
            /* A dropped frame is not worth reporting; the next one will do. */
        } finally {
            try { if (img != null) img.close(); } catch (Throwable ignored) { }
            try { if (out != null && out != raw) out.recycle(); } catch (Throwable ignored) { }
            try { if (raw != null) raw.recycle(); } catch (Throwable ignored) { }
        }
    }

    /** Scaled capture size, always even so the encoder is happy. */
    private static int[] targetSize(Context ctx) {
        int sw = 1080, sh = 1920;
        try {
            WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
            DisplayMetrics dm = new DisplayMetrics();
            if (wm != null && wm.getDefaultDisplay() != null) {
                wm.getDefaultDisplay().getRealMetrics(dm);
                if (dm.widthPixels > 0 && dm.heightPixels > 0) {
                    sw = dm.widthPixels;
                    sh = dm.heightPixels;
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "could not read display size: " + t.getMessage());
        }
        float scale = Math.min(1f, MAX_EDGE / (float) Math.max(sw, sh));
        int w = Math.max(2, Math.round(sw * scale));
        int h = Math.max(2, Math.round(sh * scale));
        return new int[]{ w & ~1, h & ~1 };
    }

    private static int densityOf(Context ctx) {
        try {
            WindowManager wm = (WindowManager) ctx.getSystemService(Context.WINDOW_SERVICE);
            DisplayMetrics dm = new DisplayMetrics();
            if (wm != null) {
                wm.getDefaultDisplay().getRealMetrics(dm);
                if (dm.densityDpi > 0) return dm.densityDpi;
            }
        } catch (Throwable ignored) { }
        return 320;
    }

    /** True when this build of Android can capture at all. */
    static boolean supported(Context ctx) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP) return false;
            return ctx.getSystemService(Context.MEDIA_PROJECTION_SERVICE) != null;
        } catch (Throwable t) {
            return false;
        }
    }
}
