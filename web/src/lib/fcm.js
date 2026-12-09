/* ============================================================================
   Firebase Cloud Messaging — client registration.
   ----------------------------------------------------------------------------
   The server can only ring a device it has a token for. This module obtains
   that token and registers it, and it is deliberately defensive:

   - If the server has no Firebase config, it does nothing. No error, no noise.
   - On web it loads the Firebase SDK from Google's CDN on demand, so the app
     bundle does not grow and nothing is fetched until a signed-in user exists.
   - In the Android shell it uses the Capacitor PushNotifications plugin, which
     is the only path that works inside a WebView (the web SDK's Push API does
     not exist there).
   - Every failure is reported as a reason string, never swallowed silently
     into "notifications are on" when they are not.
   ========================================================================== */
import { api } from './api.js';

const FCM_SDK = 'https://www.gstatic.com/firebasejs/10.12.2';

let cachedConfig = null;
let registering = null;
let lastReason = null;

export const fcmLastReason = () => lastReason;

const nativePush = () => {
  try {
    return window.Capacitor?.Plugins?.PushNotifications || null;
  } catch {
    return null;
  }
};

/* The Android shell is a plain Activity + WebView, not a Capacitor bridge, so
   the Capacitor plugin is absent there. It exposes window.AzolvePush instead. */
const androidBridge = () => {
  try {
    const b = window.AzolvePush;
    return b && typeof b.getToken === 'function' ? b : null;
  } catch {
    return null;
  }
};

async function serverConfig() {
  if (cachedConfig !== null) return cachedConfig;
  try {
    const d = await api('/push/firebase-config');
    /* Only cache a real answer. A failed fetch used to be cached as `false`
       for the life of the page, so one cold start on a sleeping server meant
       this session never registered for push — and therefore never rang. */
    cachedConfig = d?.ready ? d : false;
    return cachedConfig;
  } catch {
    return false;
  }
}

/* ------------------------------ native path ------------------------------ */

async function registerNative(plugin) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };

    plugin.addListener('registration', async ({ value }) => {
      try {
        await api('/push/fcm/register', { method: 'POST', body: { token: value, platform: 'android' } });
        done(resolve, { ok: true, transport: 'fcm-native' });
      } catch (e) {
        done(reject, e);
      }
    });
    plugin.addListener('registrationError', err => {
      lastReason = err?.error || 'registration failed';
      done(reject, new Error(lastReason));
    });

    /* Android 13+ asks for notification permission at runtime. */
    Promise.resolve(plugin.requestPermissions?.())
      .then(p => {
        if (p && p.receive === 'denied') {
          lastReason = 'permission denied';
          done(reject, new Error(lastReason));
          return;
        }
        return plugin.register();
      })
      .catch(e => { lastReason = String(e?.message || e); done(reject, e); });
  });
}

/* ---------------------------- android bridge ---------------------------- */

/* Polls the bridge until a token appears. Firebase fetches it over the network
   on first run, so it is not there instantly. This used to give up after six
   seconds, which is not enough on a cold start over mobile data — the token
   arrived after the loop had already given up, so the device was never
   registered with the server and the phone could not be rung at all. Twenty
   seconds, and a re-register on every resume, makes that self-healing. */
async function registerAndroidBridge(bridge) {
  bridge.requestToken?.();
  for (let i = 0; i < 28; i++) {
    const token = String(bridge.getToken?.() || '');
    if (token) {
      await api('/push/fcm/register', { method: 'POST', body: { token, platform: 'android' } });
      return { ok: true, transport: 'fcm-android' };
    }
    await new Promise(r => setTimeout(r, 700));
  }
  throw new Error('Firebase did not issue a device token');
}

/* -------------------------------- web path -------------------------------- */

async function registerWeb(cfg) {
  const [{ initializeApp }, { getMessaging, getToken, onMessage }] = await Promise.all([
    import(/* @vite-ignore */ `${FCM_SDK}/firebase-app.js`),
    import(/* @vite-ignore */ `${FCM_SDK}/firebase-messaging.js`),
  ]);

  if (!('Notification' in window)) throw new Error('this browser has no notifications');
  if (Notification.permission === 'denied') throw new Error('permission denied');

  const permission = Notification.permission === 'granted'
    ? 'granted'
    : await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('permission denied');

  const app = initializeApp(cfg);
  const messaging = getMessaging(app);
  const token = await getToken(messaging, { vapidKey: cfg.vapidKey });
  if (!token) throw new Error('no token issued');

  await api('/push/fcm/register', { method: 'POST', body: { token, platform: 'web' } });

  /* Foreground messages do not raise a system notification, so surface them
     in-app instead of letting them vanish. */
  onMessage(messaging, payload => {
    try {
      window.dispatchEvent(new CustomEvent('azolve:push', { detail: payload }));
    } catch { /* no listeners */ }
  });

  return { ok: true, transport: 'fcm-web' };
}

/* -------------------------------- public --------------------------------- */

/**
 * Register this device for push. Safe to call on every sign-in: the server
 * upserts by token, so repeat calls are cheap.
 * @returns {Promise<{ok:boolean, transport?:string, reason?:string}>}
 */
export function registerPush() {
  if (registering) return registering;
  registering = (async () => {
    const cfg = await serverConfig();
    const plugin = nativePush();
    const bridge = androidBridge();

    /* The Android shell first: it is the only path that can ring a closed app. */
    if (bridge) {
      try {
        return await registerAndroidBridge(bridge);
      } catch (e) {
        lastReason = String(e?.message || e);
        /* fall through — the page may still register for web push */
      }
    }

    /* A Capacitor build with the plugin installed. */
    if (plugin) {
      try {
        return await registerNative(plugin);
      } catch (e) {
        lastReason = lastReason || String(e?.message || e);
      }
    }

    if (!cfg) {
      lastReason = 'Firebase is not configured on the server';
      return { ok: false, reason: lastReason };
    }

    try {
      return await registerWeb(cfg.config);
    } catch (e) {
      lastReason = String(e?.message || e);
      return { ok: false, reason: lastReason };
    }
  })().finally(() => { registering = null; });
  return registering;
}

/** Honest one-line summary for the Settings screen. */
export async function pushStatus() {
  try {
    const s = await api('/push/fcm/status');
    return {
      configured: !!s.configured,
      devices: s.devices || 0,
      projectId: s.projectId || null,
      reason: s.error || lastReason || null,
    };
  } catch {
    return { configured: false, devices: 0, projectId: null, reason: lastReason };
  }
}

/* ---------------------------------------------------------------------------
   Keeping a call alive off-screen
   ---------------------------------------------------------------------------
   Android freezes a backgrounded WebView: timers stop, the socket stops
   heart-beating, and the microphone stream the peer connection reads from is
   suspended. The call still *looks* connected to the other person, who then
   hears silence. The shell can prevent that, but only if it is told a call is
   running — hence these two calls.

   On the web there is nothing to do: a hidden tab keeps WebRTC capture alive,
   so this is a no-op there and never throws.
--------------------------------------------------------------------------- */
export function setNativeInCall(active, { video = false, peer = '' } = {}) {
  try {
    const b = androidBridge();
    if (!b?.setInCall) return false;
    b.setInCall(!!active, !!video, String(peer || ''));
    return true;
  } catch {
    return false;
  }
}

export function nativeInCall() {
  try {
    const b = androidBridge();
    return b?.inCall ? !!b.inCall() : false;
  } catch {
    return false;
  }
}

/* Mic and camera state for the ongoing-call row. While the app is in the
   background that row is the only place either is visible, so it has to say
   whether you are muted rather than always claiming a healthy call. */
export function setNativeCallState({ mic = true, cam = false } = {}) {
  try {
    const b = androidBridge();
    if (!b?.setCallState) return false;
    b.setCallState(!!mic, !!cam);
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------------------
   Native shell status, and the exact system dialogs that fix it
   ---------------------------------------------------------------------------
   Settings → Notifications reports the Android push chain link by link: a
   Firebase token, the token registered on the server, notification permission,
   full-screen-intent permission and the battery exemption. Any one broken link
   produces the same symptom — the phone stays silent — so each is shown with
   its real state, and the ones the user can fix get a button that opens the
   precise system setting.

   Everything below is the only place that talks to `AzolvePush`, the
   Javascript interface injected by PushBridge.java. None of it may throw: a
   render-time exception here blanks the entire screen, which is exactly what
   used to happen, because these six functions were referenced by the Settings
   screen but had never actually been written.
--------------------------------------------------------------------------- */

const bridge = () => {
  try {
    return window.AzolvePush || null;
  } catch {
    return null;
  }
};

const unavailable = { ok: false, reason: 'This only works inside the AZOLVE app.' };

/** Parse the shell's status JSON into a stable shape. Never throws. */
export function nativeStatus() {
  const b = bridge();
  if (!b) return null;
  try {
    const raw = b.status();
    if (!raw) return null;
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return {
      platform: o.platform || 'android',
      token: o.token || '',
      firebase: !!o.firebase,
      notifications: !!o.notifications,
      fullScreen: !!o.fullScreen,
      batteryOptimised: !!o.batteryOptimised,
      sdk: Number(o.sdk) || 0,
      error: o.error || null,
    };
  } catch (e) {
    /* A broken status call must still render the panel, just with every link
       shown as failing, so the user can still reach the fix buttons. */
    return {
      platform: 'android',
      token: '',
      firebase: false,
      notifications: false,
      fullScreen: false,
      batteryOptimised: false,
      sdk: 0,
      error: String(e?.message || e),
    };
  }
}

/** Server-side view of this account's registered devices. */
export async function fcmStatus() {
  try {
    return await pushStatus();
  } catch (e) {
    return { configured: false, devices: 0, projectId: null, reason: String(e?.message || e) };
  }
}

const callBridge = (name, ...args) => {
  const b = bridge();
  if (!b || typeof b[name] !== 'function') return unavailable;
  try {
    const r = b[name](...args);
    if (r === 'ok' || r === true) return { ok: true };
    const msg = String(r || '');
    return { ok: false, reason: msg.startsWith('error:') ? msg.slice(6) : (msg || 'The app could not do that') };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
};

/** Post a notification from the app itself, with no server involved. */
export const testLocalNotification = (asCall = true) => callBridge('testNotification', !!asCall);

export const openNotificationSettings = () => callBridge('openNotificationSettings');
export const openFullScreenSettings = () => callBridge('openFullScreenSettings');
export const requestBatteryExemption = () => callBridge('requestBatteryExemption');
