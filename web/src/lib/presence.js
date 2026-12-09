import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

/* ---------------------------------------------------------------------------
   Live presence + busy store

   Before this file there was no presence store at all. Every screen read
   `user.online` straight off whatever the last API response happened to
   contain, which meant a contact's status was frozen at page load and never
   changed again until you navigated. Worse, there was no such thing as "busy":
   the server refused a second call and told the caller, but nothing anywhere
   in the UI said a person was already on a call.

   The server now publishes `presence` events that carry both the online flag
   and the busy flag (see server/realtime.js broadcastPresence). This module
   keeps the last known value per user id, notifies subscribers, and exposes
   hooks so a component re-renders when that person's status changes.

   Deliberately tiny and dependency-free: it is read by Avatar, which is
   rendered on almost every screen.
--------------------------------------------------------------------------- */

/** userId -> { online, lastSeen, busy, busyType, busySince, at } */
const store = new Map();
const listeners = new Set();

/** Bumped on every change so useSyncExternalStore can compare cheaply. */
let revision = 0;

function notify() {
  revision += 1;
  for (const fn of listeners) {
    try { fn(revision); } catch { /* a broken subscriber must not stop the rest */ }
  }
}

function normalise(p) {
  if (!p || !p.userId) return null;
  return {
    online: !!p.online,
    lastSeen: p.lastSeen || null,
    busy: !!p.busy,
    busyType: p.busyType || null,
    busySince: p.busySince || null,
    at: Date.now(),
  };
}

/**
 * Merge a presence payload into the store. Exported so the socket wiring and
 * tests can feed it directly.
 */
export function applyPresence(payload) {
  const p = normalise(payload);
  if (!p) return;
  const prev = store.get(payload.userId);
  /* Presence events are cheap and frequent; skip the notify when nothing that
     is actually rendered has changed. */
  if (prev
    && prev.online === p.online
    && prev.busy === p.busy
    && prev.busyType === p.busyType
    && prev.busySince === p.busySince) {
    return;
  }
  store.set(payload.userId, p);
  notify();
}

/** Drop everything — used on sign-out so one account never sees another's. */
export function resetPresence() {
  if (!store.size) return;
  store.clear();
  notify();
}

/** Raw record, or null when we have never heard about this user. */
export function presenceOf(userId) {
  return (userId && store.get(userId)) || null;
}

/**
 * Busy state for a user, falling back to the `busy` fields the API attaches to
 * every serialised user. The fallback matters on first paint: the page has a
 * user object from the fetch before any socket event has arrived.
 */
export function busyOf(user) {
  const id = typeof user === 'string' ? user : user?.id;
  const live = presenceOf(id);
  if (live) return { busy: live.busy, busyType: live.busyType, busySince: live.busySince };
  return {
    busy: !!user?.busy,
    busyType: user?.busyType || null,
    busySince: user?.busySince || null,
  };
}

/** Online state, same fallback rule. */
export function onlineOf(user) {
  const id = typeof user === 'string' ? user : user?.id;
  const live = presenceOf(id);
  if (live) return live.online;
  return !!user?.online;
}

export function isBusy(user) {
  return busyOf(user).busy;
}

function subscribe(fn) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function snapshot() {
  return revision;
}

/** Re-render whenever any presence changes. */
export function usePresenceRevision() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Live status for one user. */
export function usePresence(user) {
  const id = typeof user === 'string' ? user : user?.id;
  usePresenceRevision();
  const live = presenceOf(id);
  if (live) return { ...live, known: true };
  return {
    online: !!user?.online,
    lastSeen: user?.lastSeen || null,
    busy: !!user?.busy,
    busyType: user?.busyType || null,
    busySince: user?.busySince || null,
    known: false,
  };
}

/**
 * "Busy · on a call" / "Online" / "Last seen …" / "Offline".
 * One helper so the chat list, the chat header and the profile all say the same
 * thing. `t` is optional — without it the English strings are used.
 */
export function statusLabel(user, { t = null, lastSeenText = null } = {}) {
  const p = snapshotOf(user);
  if (p.busy) {
    const kind = p.busyType === 'video' ? 'video call' : 'a call';
    return t?.busyOnCall ? t.busyOnCall.replace('{kind}', kind) : `Busy · on ${kind}`;
  }
  if (p.online) return t?.online || 'Online';
  if (lastSeenText) return lastSeenText;
  return t?.offline || 'Offline';
}

/* Non-hook read used by statusLabel so it can be called from anywhere. */
function snapshotOf(user) {
  const id = typeof user === 'string' ? user : user?.id;
  const live = presenceOf(id);
  if (live) return live;
  return {
    online: !!user?.online,
    lastSeen: user?.lastSeen || null,
    busy: !!user?.busy,
    busyType: user?.busyType || null,
    busySince: user?.busySince || null,
  };
}

/**
 * Attach the store to a socket. Safe to call more than once: the listeners are
 * removed again when the returned disposer runs, which is what a React effect
 * needs. Also seeds the store from the `presence:init` snapshot the server
 * sends on connect, if it sends one.
 */
export function installPresence(socket) {
  if (!socket) return () => {};
  const onPresence = (p) => applyPresence(p);
  const onSnapshot = (list) => {
    if (Array.isArray(list)) list.forEach(applyPresence);
  };
  socket.on('presence', onPresence);
  socket.on('presence:init', onSnapshot);
  return () => {
    socket.off?.('presence', onPresence);
    socket.off?.('presence:init', onSnapshot);
  };
}

/** How long a busy person has been on the call, in whole seconds. */
export function busyForSeconds(user) {
  const b = busyOf(user);
  if (!b.busy || !b.busySince) return 0;
  const s = Math.floor((Date.now() - Number(b.busySince)) / 1000);
  return s > 0 ? s : 0;
}

/**
 * A ticking clock so "on a call for 4:12" stays true. Returns a counter that
 * changes once a second while `active` is true, and nothing otherwise — an
 * idle app must not wake up every second.
 */
export function useTicker(active, periodMs = 1000) {
  const [, setN] = useState(0);
  const bump = useCallback(() => setN((n) => n + 1), []);
  useEffect(() => {
    if (!active) return undefined;
    const id = setInterval(bump, periodMs);
    return () => clearInterval(id);
  }, [active, periodMs, bump]);
}
