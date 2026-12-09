/* ---------------------------------------------------------------------------
   Busy registry.

   "If the other person is already on another call, their status should display
   as Busy."

   The call state machine already lived in `realtime.js`, but it was private to
   that module: `publicUser()` could not see it, so no profile, chat header or
   contact row could ever say Busy, and `presence` broadcasts carried only
   online/offline. This module is the one place that answers "is this user on a
   call right now", so both the socket layer and the REST payloads agree.

   It is deliberately tiny and dependency-free: `util.js` imports it, and
   `util.js` is imported by everything, so it must not import anything back.
--------------------------------------------------------------------------- */

/* userId -> { callId, type, since, state } */
const busy = new Map();

/**
 * Mark a user as being on a call.
 * @param {string} userId
 * @param {{callId?:string, type?:string, state?:string, since?:number}} info
 */
export function setBusy(userId, info = {}) {
  if (!userId) return null;
  const prev = busy.get(userId);
  const entry = {
    callId: info.callId || prev?.callId || null,
    type: info.type || prev?.type || 'audio',
    state: info.state || prev?.state || 'ringing',
    since: prev?.since || info.since || Date.now(),
  };
  busy.set(userId, entry);
  return entry;
}

/** Clear the busy flag. Returns the entry that was removed, if any. */
export function clearBusy(userId) {
  if (!userId) return null;
  const prev = busy.get(userId) || null;
  busy.delete(userId);
  return prev;
}

/** The busy record for a user, or null. */
export function busyOf(userId) {
  return (userId && busy.get(userId)) || null;
}

/** True when the user is ringing, connecting or talking. */
export function isBusy(userId) {
  return !!(userId && busy.has(userId));
}

/**
 * The shape the UI wants: enough to draw a dot and a word, nothing more.
 * `since` lets a caller show "on a call for 4 min" if it ever wants to.
 */
export function busySummary(userId) {
  const b = busyOf(userId);
  if (!b) return null;
  return { callId: b.callId, type: b.type, state: b.state, since: b.since };
}

/** Test seam: drop everything. */
export function resetBusy() {
  busy.clear();
}
