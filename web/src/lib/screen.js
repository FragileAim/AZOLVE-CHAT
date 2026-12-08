/**
 * Screen sharing.
 *
 * A browser captures a screen with `navigator.mediaDevices.getDisplayMedia`.
 * Android WebView does not implement it — not "blocked", not "needs a
 * permission", simply absent — so the old call screen threw a TypeError, the
 * catch block turned it into "Screen share cancelled", and sharing a screen from
 * the app was impossible.
 *
 * The shell does the capture instead: it mirrors the display with
 * MediaProjection and keeps the newest frame as a JPEG. The page polls that
 * frame, paints it onto a canvas, and hands the canvas to the call as an
 * ordinary video track. The other side needs no special handling at all — it
 * just sees a video stream, the same as a camera.
 *
 * Everything here reports "not available" in a plain browser, where the caller
 * falls back to getDisplayMedia.
 */

const bridge = () => {
  try {
    return window.AzolvePush || null;
  } catch {
    return null;
  }
};

/** True when the shell can capture the screen. */
export function nativeScreenAvailable() {
  const b = bridge();
  if (!b || typeof b.screenAvailable !== 'function') return false;
  try {
    return !!b.screenAvailable();
  } catch {
    return false;
  }
}

/**
 * Ask the shell to start capturing. This shows the system consent dialog, so
 * the answer arrives later through `window.__azolveScreenState`.
 *
 * @returns {'pending'|'on'|'unsupported'|'error'}
 */
export function startNativeScreen() {
  const b = bridge();
  if (!b || typeof b.screenStart !== 'function') return 'unsupported';
  try {
    const r = String(b.screenStart() || '');
    if (r === 'pending' || r === 'on') return r;
    if (r === 'unsupported') return 'unsupported';
    return 'error';
  } catch {
    return 'error';
  }
}

/** Stop capturing. */
export function stopNativeScreen() {
  const b = bridge();
  if (!b || typeof b.screenStop !== 'function') return false;
  try {
    b.screenStop();
    return true;
  } catch {
    return false;
  }
}

/** Newest frame as a JPEG data URL, or '' when there is none yet. */
export function nativeScreenFrame() {
  const b = bridge();
  if (!b || typeof b.screenFrame !== 'function') return '';
  try {
    return String(b.screenFrame() || '');
  } catch {
    return '';
  }
}

/** True while the shell is actually capturing. */
export function nativeScreenState() {
  const b = bridge();
  if (!b || typeof b.screenState !== 'function') return false;
  try {
    return String(b.screenState() || '') === 'on';
  } catch {
    return false;
  }
}

/** Capture size as { w, h }, or null when it is not known yet. */
export function nativeScreenSize() {
  const b = bridge();
  if (!b || typeof b.screenSize !== 'function') return null;
  try {
    const s = String(b.screenSize() || '');
    const m = s.match(/^(\d+)x(\d+)$/);
    if (!m) return null;
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (!w || !h) return null;
    return { w, h };
  } catch {
    return null;
  }
}
