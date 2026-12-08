package io.azolve.chat;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.util.Log;

/**
 * Call audio routing.
 *
 * <p>WebRTC inside a WebView decides its own output route, and JavaScript has
 * no way to change it: {@code HTMLMediaElement.setSinkId} is not implemented in
 * Android WebView and {@code enumerateDevices()} reports no {@code audiooutput}
 * devices at all. So the in-call speaker button could only ever show an error
 * toast, and calls stayed on the loudspeaker no matter how many times it was
 * tapped.
 *
 * <p>The route is a property of the <em>audio mode</em>, not of the media
 * element. Putting the device into {@link AudioManager#MODE_IN_COMMUNICATION}
 * and then calling {@link AudioManager#setSpeakerphoneOn(boolean)} moves the
 * whole communication route between the loudspeaker and the earpiece, which is
 * exactly what a phone call does. That is what this class owns.
 *
 * <p>Every method is defensive: an exception thrown from a bridge call kills
 * the WebView silently, so nothing here is allowed to throw.
 */
final class CallAudio {

    private static final String TAG = "AzolveAudio";

    /** Mirrors the last route we asked for, so the page can read it back. */
    private static volatile boolean speakerOn = true;
    private static volatile boolean inCall = false;

    private static AudioFocusRequest focusRequest;

    private CallAudio() { }

    private static AudioManager mgr(Context ctx) {
        try {
            return (AudioManager) ctx.getApplicationContext()
                    .getSystemService(Context.AUDIO_SERVICE);
        } catch (Throwable t) {
            return null;
        }
    }

    /**
     * Enter call audio mode. Called the moment media starts flowing, before the
     * first route change, so {@code setSpeakerphoneOn} has an effect.
     *
     * @param speaker the initial route: true for the loudspeaker, false for the
     *                earpiece.
     */
    static void enter(Context ctx, boolean speaker) {
        AudioManager am = mgr(ctx);
        if (am == null) return;
        try {
            am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        } catch (Throwable t) {
            Log.w(TAG, "setMode failed: " + t.getMessage());
        }
        requestFocus(am);
        inCall = true;
        setSpeaker(ctx, speaker);
    }

    /**
     * Move the live call between the loudspeaker and the earpiece.
     *
     * <p>Some OEM builds drop back to {@code MODE_NORMAL} when the app is
     * backgrounded, and {@code setSpeakerphoneOn} is a no-op outside a
     * communication mode. Re-asserting the mode first makes the button work
     * even after the app has been in the background.
     */
    static void setSpeaker(Context ctx, boolean on) {
        AudioManager am = mgr(ctx);
        if (am == null) return;
        try {
            if (am.getMode() != AudioManager.MODE_IN_COMMUNICATION) {
                am.setMode(AudioManager.MODE_IN_COMMUNICATION);
            }
            am.setSpeakerphoneOn(on);
            speakerOn = on;
        } catch (Throwable t) {
            Log.w(TAG, "setSpeakerphoneOn(" + on + ") failed: " + t.getMessage());
        }
    }

    static boolean speakerOn() {
        return speakerOn;
    }

    static boolean inCall() {
        return inCall;
    }

    /**
     * Leave call audio mode. Without this the phone stays in communication mode
     * after the call, which routes every notification and every video to the
     * earpiece at call volume until the process is killed.
     */
    static void leave(Context ctx) {
        AudioManager am = mgr(ctx);
        inCall = false;
        speakerOn = true;
        if (am == null) return;
        try {
            am.setSpeakerphoneOn(false);
        } catch (Throwable ignored) { }
        try {
            am.setMode(AudioManager.MODE_NORMAL);
        } catch (Throwable t) {
            Log.w(TAG, "reset mode failed: " + t.getMessage());
        }
        abandonFocus(am);
    }

    /* Audio focus is what tells the music player to pause and what keeps the
       call audible when another app tries to take the output. */
    private static void requestFocus(AudioManager am) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build();
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                        .setAudioAttributes(attrs)
                        .setAcceptsDelayedFocusGain(false)
                        .build();
                am.requestAudioFocus(focusRequest);
            } else {
                am.requestAudioFocus(null, AudioManager.STREAM_VOICE_CALL,
                        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
            }
        } catch (Throwable t) {
            Log.w(TAG, "audio focus failed: " + t.getMessage());
        }
    }

    private static void abandonFocus(AudioManager am) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (focusRequest != null) am.abandonAudioFocusRequest(focusRequest);
                focusRequest = null;
            } else {
                am.abandonAudioFocus(null);
            }
        } catch (Throwable ignored) { }
    }
}
