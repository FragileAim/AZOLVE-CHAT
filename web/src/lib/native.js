/**
 * Links, downloads and full-screen media inside the Android shell.
 *
 * The app runs inside a WebView. A plain <a target="_blank"> or <a download>
 * is not a link and a download in that environment: the WebView either
 * navigates the single window away from the chat (so the conversation
 * disappears) or does nothing at all. Everything that leaves the app goes
 * through here, so there is exactly one place that knows the difference
 * between a browser and the native shell.
 */

const bridge = () => {
  try {
    return window.AzolvePush || null;
  } catch {
    return null;
  }
};

const isHttp = (u) => /^https?:/i.test(String(u || ''));

/**
 * Open a URL outside the app: the browser for web links, the Maps app for a
 * maps link, the dialler for tel:. Falls back to a new tab in a browser.
 */
export function openExternal(url) {
  const href = String(url || '').trim();
  if (!href) return false;

  const b = bridge();
  if (b && typeof b.openExternal === 'function') {
    try {
      b.openExternal(href);
      return true;
    } catch { /* fall through */ }
  }

  try {
    const w = window.open(href, '_blank', 'noopener,noreferrer');
    if (w) return true;
  } catch { /* popup blocked */ }

  /* Last resort: same tab, which is still better than nothing. */
  try { window.location.href = href; } catch { /* nothing left */ }
  return true;
}

/* ---------------------------------------------------------------------------
   Call audio route
   ---------------------------------------------------------------------------
   JavaScript cannot move a live call between the loudspeaker and the earpiece
   on Android: `setSinkId` is not implemented in WebView and `enumerateDevices`
   reports no audio outputs at all. The route is a property of the device audio
   mode, so it is changed in the shell and read back here. In a plain browser
   every function below reports "not available" and the caller falls back to
   `setSinkId`.
--------------------------------------------------------------------------- */

/** True when the shell can change the call audio route. */
export function nativeSpeakerAvailable() {
  const b = bridge();
  return !!(b && typeof b.setSpeaker === 'function');
}

/**
 * Route the call to the loudspeaker (`on`) or the earpiece (`!on`).
 * @returns {boolean|null} true when the shell accepted the change, false when
 *   it refused, null when there is no shell to ask.
 */
export function setNativeSpeaker(on) {
  const b = bridge();
  if (!b || typeof b.setSpeaker !== 'function') return null;
  try {
    const r = b.setSpeaker(!!on);
    if (r === 'ok') return true;
    if (r === 'failed') return false;
    return false;
  } catch {
    return false;
  }
}

/** Enter or leave call audio mode (communication mode + audio focus). */
export function setNativeCallAudio(active, speaker = true) {
  const b = bridge();
  if (!b || typeof b.callAudio !== 'function') return false;
  try {
    b.callAudio(!!active, !!speaker);
    return true;
  } catch {
    return false;
  }
}

/** A Google Maps link for a shared location, which opens in the Maps app. */
export function mapsUrl(lat, lng) {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}

const fileNameFrom = (url, fallback) => {
  try {
    const u = new URL(url, location.href);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    if (last) return last;
  } catch { /* not a URL */ }
  return fallback || 'attachment';
};

/**
 * Save a file to the device.
 *
 * In the native shell the blob is handed to DownloadManager, which is the only
 * way a WebView download survives the page navigating. In a browser the same
 * blob becomes a normal download link.
 */
export async function downloadFile(url, name) {
  const href = String(url || '').trim();
  if (!href) return false;
  const filename = name || fileNameFrom(href);

  const b = bridge();
  const nativeSave = b && typeof b.saveFile === 'function';

  /* Same-origin (and CORS-permitted) files are fetched so the download has a
     real filename and never navigates the WebView. */
  try {
    const res = await fetch(href, { credentials: 'include' });
    if (res.ok) {
      const blob = await res.blob();
      if (nativeSave) {
        const dataUrl = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ''));
          fr.onerror = () => reject(fr.error || new Error('read failed'));
          fr.readAsDataURL(blob);
        });
        b.saveFile(filename, blob.type || 'application/octet-stream', dataUrl);
        return true;
      }
      const obj = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = obj;
      a.download = filename;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(obj), 30000);
      return true;
    }
  } catch { /* cross-origin or offline: fall through to the URL itself */ }

  /* The native DownloadListener handles an http(s) URL directly. */
  if (nativeSave) {
    try {
      b.saveFile(filename, '', href);
      return true;
    } catch { /* fall through */ }
  }

  return openExternal(href);
}

export const nativeShell = () => !!bridge();
