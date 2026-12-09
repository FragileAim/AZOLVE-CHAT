import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useApp } from '../App.jsx';
import { API } from '../lib/api.js';
import { getSocket } from '../lib/socket.js';
import { unlockAudio } from '../lib/callkit.js';
import { busyOf } from '../lib/presence.js';
import CallStage from './CallStage.jsx';
import CallBoundary from './CallBoundary.jsx';

/* ---------------------------------------------------------------------------
   CallHost
   The call stage used to live inside the Calls page, so an incoming call only
   produced a ring if the recipient happened to be looking at that page. This
   host sits above every page: it owns the one active call, rings for incoming
   invites wherever the user is, and exposes placeCall() so any screen (the
   chat header, a profile, the calls list) can start a call.
--------------------------------------------------------------------------- */

const CallCtx = createContext(null);
export const useCall = () => useContext(CallCtx) || { placeCall: () => {}, active: null };

export default function CallHost({ children }) {
  const { user, notify } = useApp();
  const [active, setActive] = useState(null);
  const activeRef = useRef(null);
  activeRef.current = active;

  /* Mobile browsers refuse to start an AudioContext outside a gesture, which
     would leave an incoming call silent. Prime it on the first touch. */
  useEffect(() => {
    const unlock = () => unlockAudio();
    window.addEventListener('pointerdown', unlock, { once: true });
    window.addEventListener('keydown', unlock, { once: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  const placeCall = useCallback(async (peer, type = 'audio') => {
    if (!peer?.id) return null;
    if (activeRef.current) {
      notify?.('You are already on a call.', 'err');
      return null;
    }
    /* Busy pre-check. The server refuses the invite anyway, but ringing a phone
       that cannot answer and only then saying "busy" is a worse experience than
       saying it up front. The value comes from the presence store, which the
       server keeps current, so this is not a guess. */
    const b = busyOf(peer);
    if (b.busy) {
      const who = peer.displayName || peer.name || 'This person';
      notify?.(`${who} is on another call right now.`, 'err');
      return null;
    }
    try {
      const r = await API.logCall({ calleeId: peer.id, type, status: 'ringing' });
      const call = {
        callId: r.callId,
        peer: {
          id: peer.id,
          displayName: peer.displayName || peer.name || 'Contact',
          avatar: peer.avatar || null,
          language: peer.language || 'en',
        },
        type,
        incoming: false,
        conversationId: r.conversationId || peer.conversationId,
      };
      setActive(call);
      getSocket()?.emit('call:invite', {
        to: peer.id,
        callId: r.callId,
        type,
        conversationId: call.conversationId,
      });
      return call;
    } catch (e) {
      notify?.(e.message || 'Could not start the call.', 'err');
      return null;
    }
  }, [notify]);

  /* Incoming invites are handled here, not in a page, so the phone rings from
     anywhere in the app. */
  useEffect(() => {
    const s = getSocket();

    const onIncoming = (p) => {
      if (!p?.callId) return;
      // Already busy: tell the caller rather than showing a second stage.
      // The same call arriving twice (socket + native push) is not "busy".
      if (activeRef.current) {
        if (activeRef.current.callId === p.callId) return;
        s?.emit('call:decline', { to: p.from?.id, callId: p.callId });
        return;
      }
      const call = {
        callId: p.callId,
        peer: p.from || { id: 'unknown', displayName: 'Unknown caller' },
        type: p.type || 'audio',
        incoming: true,
        conversationId: p.conversationId,
      };
      setActive(call);

      // A backgrounded tab still deserves a ring the OS will show.
      try {
        if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
          const n = new Notification(`Incoming ${call.type === 'video' ? 'video' : 'voice'} call`, {
            body: `${call.peer.displayName || 'Someone'} is calling on AZOLVE CHAT`,
            tag: p.callId,
            requireInteraction: true,
          });
          n.onclick = () => { try { window.focus(); } catch {} n.close(); };
        }
      } catch { /* notifications are optional */ }
      try { navigator.vibrate?.([300, 150, 300, 150, 300]); } catch {}
    };

    const onMissed = (p) => {
      if (activeRef.current && activeRef.current.callId === p?.callId) return;
      notify?.('Missed call', 'err');
    };

    /* The Android shell can hand a call straight to the page.
       When a call push arrives while the app is in the foreground, the native
       service evaluates window.__azolveNativeCall instead of drawing a second
       ring screen on top of the app. That makes the ring instant even if the
       socket happens to be reconnecting, and it returns true so the native side
       knows the call was claimed and does not fall back to a notification. */
    window.__azolveNativeCall = (p) => {
      if (!p?.callId) return false;
      onIncoming({
        callId: p.callId,
        type: p.type || 'audio',
        conversationId: p.conversationId,
        from: { id: p.fromId || 'unknown', displayName: p.fromName || 'Someone' },
      });
      return true;
    };

    s?.on('call:incoming', onIncoming);
    s?.on('call:missed', onMissed);
    return () => {
      s?.off('call:incoming', onIncoming);
      s?.off('call:missed', onMissed);
      if (window.__azolveNativeCall) delete window.__azolveNativeCall;
    };
  }, [notify, user?.id]);
  /* -------------------------------------------------------------------------
     Answering from the notification
     A push notification is handled by the service worker, not by this page, so
     there are two ways the answer can arrive: the worker opened the app with
     ?answer=<callId>, or a tab was already open and the worker posted a message
     to it. Both end up here, and both start the call immediately because the
     person already pressed Accept.
  ------------------------------------------------------------------------- */
  useEffect(() => {
    if (!user?.id) return;

    const join = (p) => {
      if (!p?.callId || activeRef.current) return;
      const peerId = p.from?.id || p.peerId;
      if (!peerId) return;
      setActive({
        callId: p.callId,
        peer: {
          id: peerId,
          displayName: p.from?.displayName || 'Contact',
          avatar: p.from?.avatar || null,
          language: p.from?.language || 'en',
        },
        type: p.type || 'audio',
        incoming: true,
        autoAccept: true,
        conversationId: p.conversationId || null,
      });
    };

    const q = new URLSearchParams(window.location.search);
    const answer = q.get('answer');
    if (answer) {
      join({
        callId: answer,
        type: q.get('type') || 'audio',
        from: { id: q.get('peer'), displayName: q.get('name') || 'Contact' },
      });
      /* Strip the parameters so a page refresh does not try to rejoin a call
         that is already over. */
      const url = new URL(window.location.href);
      ['answer', 'peer', 'type', 'name'].forEach((k) => url.searchParams.delete(k));
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    }

    const onMsg = (e) => {
      if (e.data?.type === 'azolve:answer') join(e.data.payload);
    };
    const sw = navigator.serviceWorker;
    sw?.addEventListener('message', onMsg);
    return () => sw?.removeEventListener('message', onMsg);
  }, [user?.id]);

  const close = useCallback(() => setActive(null), []);

  /* Preview builds have no server; this lets the Calls page demonstrate the
     incoming screen without pretending a real call arrived. */
  const previewIncoming = useCallback((peer) => {
    setActive({
      callId: 'preview-incoming',
      peer: peer || { id: 'preview-peer', displayName: 'Preview caller', language: 'en' },
      type: 'video',
      incoming: true,
    });
  }, []);

  return (
    <CallCtx.Provider value={{ placeCall, previewIncoming, active, close }}>
      {children}
      {active && (
        <CallBoundary callKey={active.callId} peer={active.peer} onClose={close}>
          <CallStage
            call={active}
            onClose={close}
            onRedial={() => {
              const peer = active.peer;
              const kind = active.type;
              setActive(null);
              if (peer?.id) setTimeout(() => placeCall(peer, kind), 60);
            }}
          />
        </CallBoundary>
      )}
    </CallCtx.Provider>
  );
}
