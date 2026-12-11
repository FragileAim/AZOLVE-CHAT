import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { get, run, all } from './db.js';
import { now, parseJSON, id } from './util.js';
import { translateMessage } from './services/translate.js';
import { translateTranscript } from './services/speech.js';
import { sendToUser, callPayload } from './services/push.js';
import { setBusy, clearBusy, busyOf, busySummary } from './presence.js';

/* Local copy of the contact check so realtime does not import the route module
   (which imports this one back). One indexed lookup. */
const areContacts = (a, b) => !!get('SELECT 1 FROM contacts WHERE owner_id = ? AND peer_id = ?', a, b);

const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
let io = null;
const online = new Map(); // userId -> Set(socketId)

/* ---------------------------------------------------------------------------
   Call registry
   A call is tracked on the server so that ringing cannot hang forever, a busy
   user is reported as busy instead of silently ignoring the invite, and a
   dropped socket tears the call down for the other side.
--------------------------------------------------------------------------- */
const RING_TIMEOUT = Number(process.env.CALL_RING_TIMEOUT_MS || 45000);
const calls = new Map(); // callId -> call record
const userCall = new Map(); // userId -> callId
/* short-lived translation cache for live speech: callId+langs+phrase -> result */
const speechCache = new Map();

function callOf(userId) {
  const id = userCall.get(userId);
  return id ? calls.get(id) : null;
}

function setCallState(call, state, extra = {}) {
  call.state = state;
  const payload = {
    callId: call.callId,
    callerId: call.callerId,
    calleeId: call.calleeId,
    ...extra,
    state,
    type: call.type,
    conversationId: call.conversationId,
  };
  emitToUser(call.callerId, 'call:state', payload);
  emitToUser(call.calleeId, 'call:state', payload);
  return payload;
}

/* ---------------------------------------------------------------------------
   Presence with a busy flag.
   The old `presence` event carried only online/offline, so a contact who was
   mid-call looked exactly like an idle one, and the only way to discover the
   truth was to ring them and wait for the server to say no. Every transition
   that changes whether somebody is on a call now broadcasts the new state.
   ------------------------------------------------------------------------- */
function busyState(userId) {
  const c = callOf(userId);
  const b = busyOf(userId);
  if (!b && !c) return { busy: false, busyType: null, busySince: null };
  return {
    busy: true,
    busyType: b?.type || c?.type || 'audio',
    busySince: b?.since || c?.startedAt || null,
  };
}

function broadcastPresence(userId) {
  if (!userId || !io) return;
  io.emit('presence', {
    userId,
    online: isOnline(userId),
    lastSeen: now(),
    ...busyState(userId),
  });
}

export function finishCall(callId, state, extra = {}) {
  const call = calls.get(callId);
  if (!call) return null;
  clearTimeout(call.timer);
  calls.delete(callId);
  userCall.delete(call.callerId);
  userCall.delete(call.calleeId);

  /* Duration is measured from the moment the call was answered, not from the
     moment it started ringing. A 40 second ring that nobody picks up is not a
     40 second conversation. */
  const duration = extra.duration != null
    ? extra.duration
    : (call.answeredAt ? Math.max(0, Math.round((Date.now() - call.answeredAt) / 1000)) : 0);
  const endedBy = extra.endedBy || null;
  const reason = extra.reason || null;
  const byName = endedBy
    ? (get('SELECT display_name FROM users WHERE id = ?', endedBy)?.display_name || null)
    : null;

  const payload = setCallState(call, state, { ...extra, duration, endedBy, endedReason: reason, endedByName: byName });

  /* The call is over, so neither side is busy any more. This has to happen
     before the presence broadcast so the flag it reads is already cleared. */
  clearBusy(call.callerId);
  clearBusy(call.calleeId);
  broadcastPresence(call.callerId);
  broadcastPresence(call.calleeId);

  try {
    run('UPDATE calls SET status = ?, ended_at = ?, duration = ?, ended_by = ?, ended_reason = ?, answered_at = ? WHERE id = ?',
      state, now(), duration, endedBy, reason, call.answeredAt || null, callId);
  } catch { /* call row may not exist yet — signalling still works */ }

  try { pushCallOver(call, state, { ...extra, endedByName: byName }); }
  catch { /* a push must never break teardown */ }

  return payload;
}

/* ---------------------------------------------------------------------------
   Issue 4 / 5: telling the callee's phone that the call is over.

   The full-screen call screen and its notification used to live entirely on
   the phone: if the caller hung up, or the call was answered on another
   device, the callee's screen sat there ringing for the full 45 second
   timeout, and the notification stayed in the tray until it was swiped away.
   Every terminal state now pushes a data-only control message so the phone can
   clear both immediately, and a missed call replaces the ringing notification
   instead of arriving as a second, ordinary message notification.
   --------------------------------------------------------------------------- */
function pushCallOver(call, state, extra = {}) {
  const kind = state === 'missed' ? 'call_missed'
    : state === 'declined' ? 'call_declined'
    : 'call_ended';
  const label = call.type === 'video' ? 'Video call' : 'Call';
  const title = state === 'missed' ? `Missed ${label.toLowerCase()}`
    : state === 'declined' ? `${label} declined`
    : `${label} ended`;
  const body = state === 'missed'
    ? 'Tap to call back'
    : (extra.endedByName ? `Ended by ${extra.endedByName}` : 'The call has ended');

  const data = {
    kind,
    callId: call.callId,
    conversationId: call.conversationId || '',
    type: call.type || 'audio',
    title,
    body,
  };

  /* Best effort: a push failure must never stop the call from tearing down. */
  for (const uid of [call.calleeId, call.callerId]) {
    if (!uid) continue;
    sendToUser(uid, data).catch(() => {});
  }
}

/** The live state of a call, for the native call screen's poll. */
export function callState(callId) {
  const c = calls.get(callId);
  if (c) return c.state || 'ringing';
  try {
    const row = get('SELECT status FROM calls WHERE id = ?', callId);
    if (row && row.status) return row.status;
  } catch { /* no row yet */ }
  return 'ended';
}

/** The in-memory call, so an unauthenticated decline can be checked. */
export function getCall(callId) { return calls.get(callId) || null; }


/* A missed or declined call should leave a trace the person can find later.
   The calls table powers the Calls screen, but the bell and the Notifications
   page read the notifications table, so without this a missed call was
   invisible outside the Calls tab. Best effort: a notification must never be
   the reason a call fails to tear down. */
function addCallNotification(userId, { type, actorId, callId, text }) {
  if (!userId) return;
  try {
    run('INSERT INTO notifications (id, user_id, type, actor_id, entity, entity_id, text, read, created_at) VALUES (?,?,?,?,?,?,?,0,?)',
      id('n_'), userId, type, actorId || null, 'call', callId || null, text, now());
    emitToUser(userId, 'notification:new', { type, callId });
  } catch { /* notifications are best effort */ }
}

function registerCall({ callId, callerId, calleeId, type, conversationId }) {
  const call = { callId, callerId, calleeId, type, conversationId, state: 'ringing', startedAt: Date.now(), answeredAt: null };
  calls.set(callId, call);
  userCall.set(callerId, callId);
  userCall.set(calleeId, callId);

  /* Both sides are now busy: the caller because they are on a call, the callee
     because they are being rung. Announcing it immediately is what lets a third
     person see "Busy" before they even try to ring. */
  setBusy(callerId, { callId, type, state: 'ringing', since: call.startedAt });
  setBusy(calleeId, { callId, type, state: 'ringing', since: call.startedAt });
  broadcastPresence(callerId);
  broadcastPresence(calleeId);
  call.timer = setTimeout(() => {
    const c = calls.get(callId);
    if (!c || c.state !== 'ringing') return;
    finishCall(callId, 'missed', { reason: 'no-answer' });
    emitToUser(c.callerId, 'call:missed', { callId, reason: 'no-answer' });
    emitToUser(c.calleeId, 'call:missed', { callId, reason: 'no-answer' });
    const callerName = get('SELECT display_name FROM users WHERE id = ?', c.callerId)?.display_name || 'Someone';
    addCallNotification(c.calleeId, {
      type: 'call_missed', actorId: c.callerId, callId,
      text: `Missed ${c.type === 'video' ? 'video ' : ''}call from ${callerName}`,
    });
  }, RING_TIMEOUT);
  if (call.timer.unref) call.timer.unref();
  return call;
}

export function getIO() { return io; }
export const isOnline = (uid) => (online.get(uid)?.size || 0) > 0;

export function emitToUser(userId, event, payload) {
  if (io) io.to(`user:${userId}`).emit(event, payload);
}
export function emitToConv(convId, event, payload) {
  if (io) io.to(`conv:${convId}`).emit(event, payload);
}

/** Per-recipient delivery: every participant receives the message in their own language. */
/** A short, human preview for a push notification, per message type. */
function pushPreview(message, displayBody) {
  if (message.type === 'image') return '📷 Photo';
  if (message.type === 'video') return '🎥 Video';
  if (message.type === 'audio' || message.type === 'voice') return '🎤 Voice message';
  if (message.type === 'file') return '📎 Attachment';
  if (message.type === 'location') return '📍 Location';
  if (message.type === 'contact') return '👤 Contact';
  const t = (displayBody || '').trim();
  if (!t) return 'New message';
  return t.length > 140 ? t.slice(0, 139) + '…' : t;
}

export async function deliverMessage(message, conversationId) {
  const parts = all('SELECT * FROM participants WHERE conversation_id = ?', conversationId);
  const sender = get('SELECT * FROM users WHERE id = ?', message.sender_id);
  const conv = get('SELECT * FROM conversations WHERE id = ?', conversationId);
  await Promise.all(parts.map(async (p) => {
    const u = get('SELECT * FROM users WHERE id = ?', p.user_id);
    if (!u) return;
    const lang = p.language_override || u.language || 'en';
    /* The socket payload must look exactly like the REST payload. It used to be
       the raw database row, which meant the client received `created_at` and
       `client_id` where it expected `createdAt` and `clientId`. The visible
       symptoms were a message stamped "Invalid Date", the sender's own bubble
       drawn on the receiving side, and every message appearing twice because
       the optimistic copy could not be matched to its echo. */
    let payload = {
      id: message.id,
      conversationId,
      senderId: message.sender_id,
      body: message.deleted ? '' : (message.body || ''),
      displayBody: message.deleted ? '' : message.body,
      originalBody: message.original_body ?? message.body,
      originalLang: message.original_lang,
      translated: false,
      type: message.type,
      mediaUrl: message.media_url,
      mediaMeta: message.media_meta ? parseJSON(message.media_meta, null) : null,
      replyTo: null,
      createdAt: message.created_at,
      editedAt: message.edited_at,
      deleted: !!message.deleted,
      pinned: !!message.pinned,
      starred: false,
      scheduledFor: message.scheduled_for,
      silent: !!message.silent,
      location: message.location ? parseJSON(message.location, null) : null,
      contact: message.contact ? parseJSON(message.contact, null) : null,
      reactions: {},
      reads: [],
      clientId: message.client_id,
    };
    if (message.type === 'text' && !message.deleted) {
      const t = await translateMessage(message, lang, { viewerId: p.user_id });
      payload = { ...payload, displayBody: t.text, translated: t.translated, displayLang: t.lang, translationProvider: t.provider };
    }
    payload.sender = sender ? { id: sender.id, displayName: sender.display_name, username: sender.username, avatar: sender.avatar } : null;
    emitToUser(p.user_id, 'message:new', payload);

    /* ---------------------------------------------------------------------
       Push for people who are not connected.
       This is the whole reason a chat message never reached a closed app: the
       socket emit above is the only delivery attempt, and a socket only exists
       while the app is open. Anyone offline got silence.
       Rules: never notify the sender, never notify a muted or archived thread,
       never notify for a silent message or a deleted one.
    --------------------------------------------------------------------- */
    const isMine = p.user_id === message.sender_id;
    const offline = !isOnline(p.user_id);
    if (isMine || !offline || message.deleted || message.silent) return;
    if (Number(p.muted) === 1 || Number(p.archived) === 1) return;

    const senderName = sender?.display_name || 'AZOLVE CHAT';
    const group = conv && conv.type !== 'dm';
    const title = group ? `${senderName} · ${conv.title || 'Group'}` : senderName;

    sendToUser(p.user_id, {
      kind: 'message',
      title,
      body: pushPreview(message, payload.displayBody),
      tag: `conv-${conversationId}`,
      data: {
        conversationId,
        messageId: message.id,
        kind: 'message',
      },
    }).catch(() => { /* push is best-effort; the message is already stored */ });
  }));
  if (parts.length) {
    for (const p of parts) {
      if (p.user_id !== message.sender_id && !p.muted) {
        emitToUser(p.user_id, 'conversation:updated', { conversationId });
      }
    }
  }
}

export function initRealtime(httpServer) {
  io = new Server(httpServer, { cors: { origin: true, credentials: true }, maxHttpBufferSize: 5e6 });
  io.use((socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('unauthorized'));
      const p = jwt.verify(token, SECRET);
      const s = get('SELECT * FROM sessions WHERE id = ? AND revoked = 0', p.sid);
      if (!s) return next(new Error('unauthorized'));
      socket.userId = p.sub;
      next();
    } catch { next(new Error('unauthorized')); }
  });

  io.on('connection', (socket) => {
    const uid = socket.userId;
    socket.join(`user:${uid}`);
    if (!online.has(uid)) online.set(uid, new Set());
    online.get(uid).add(socket.id);
    run('UPDATE users SET last_seen = ? WHERE id = ?', now(), uid);
    io.emit('presence', { userId: uid, online: true, lastSeen: now(), ...busyState(uid) });

    for (const c of all('SELECT conversation_id FROM participants WHERE user_id = ?', uid)) socket.join(`conv:${c.conversation_id}`);

    socket.on('typing', ({ conversationId, typing }) => {
      if (!conversationId) return;
      socket.to(`conv:${conversationId}`).emit('typing', { conversationId, userId: uid, typing: !!typing });
    });

    socket.on('read', ({ conversationId }) => {
      run('UPDATE participants SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?', now(), conversationId, uid);
      socket.to(`conv:${conversationId}`).emit('read', { conversationId, userId: uid, at: now() });
    });

    socket.on('join', ({ conversationId }) => { if (conversationId) socket.join(`conv:${conversationId}`); });

    /* ----------------------------- WebRTC calls ---------------------------- */
    socket.on('call:invite', ({ to, callId, type, conversationId }) => {
      if (!to || !callId) return;
      const caller = get('SELECT * FROM users WHERE id = ?', uid);

      /* Calling is a contact-only action, same as messaging. */
      if (!areContacts(uid, to)) {
        emitToUser(uid, 'call:not-contact', {
          callId, to,
          peer: { id: to, displayName: get('SELECT display_name FROM users WHERE id = ?', to)?.display_name },
        });
        return;
      }

      // Already in a call? Tell the caller instead of ringing into the void.
      let busyWith = callOf(to);
      /* A call record can outlive the client that created it (tab killed,
         phone asleep, network dropped before the end event). Left alone it
         would block every future call to that person, which looks exactly
         like "calling does nothing". Anything that never reached 'active'
         and is older than the ring window is treated as dead. */
      if (busyWith && busyWith.state !== 'ended' && busyWith.state !== 'active'
          && Date.now() - busyWith.startedAt > RING_TIMEOUT + 15000) {
        finishCall(busyWith.callId, 'missed', { reason: 'stale' });
        busyWith = null;
      }
      if (busyWith && busyWith.state !== 'ended') {
        const peerName = get('SELECT display_name FROM users WHERE id = ?', to)?.display_name || null;
        const state = busyState(to);
        emitToUser(uid, 'call:busy', {
          callId, to, reason: 'busy',
          busy: true,
          busyType: state.busyType,
          busySince: state.busySince,
          peer: { id: to, displayName: peerName, language: get('SELECT language FROM users WHERE id = ?', to)?.language || 'en' },
        });
        /* The caller already wrote a `ringing` row via POST /api/calls. Leaving
           it as ringing makes the Calls screen claim a call that never rang, so
           it is corrected to busy here — the one place that knows why. */
        try {
          run('UPDATE calls SET status = ?, ended_at = ?, duration = 0, ended_reason = ? WHERE id = ?',
            'busy', now(), 'busy', callId);
        } catch { /* row may not exist for a native-originated invite */ }
        return;
      }
      const mine = callOf(uid);
      if (mine) finishCall(mine.callId, 'ended', { reason: 'replaced' });

      /* Register first, in both cases. The call has to exist on the server even
         when the other person only ever sees a notification, otherwise tapping
         Decline on the notification has nothing to decline and the caller keeps
         ringing until the timeout. */
      registerCall({ callId, callerId: uid, calleeId: to, type, conversationId });

      const from = { id: uid, displayName: caller?.display_name, avatar: caller?.avatar, language: caller?.language };
      emitToUser(uid, 'call:ringing', { callId, ringTimeout: RING_TIMEOUT });

      /* A socket is NOT proof that a human can see the ring.
         This used to be `if (isOnline(to)) { emit; return; }`, and that single
         early return is why a ringing phone stayed silent. A backgrounded
         Android app keeps its socket open (the OS only freezes the WebView's
         JavaScript), so the callee looked online, the invite went to a page that
         was not executing, and no push was ever sent. The phone did not ring, no
         notification appeared, and the caller heard ringing until the timeout.
         So: always emit AND always push. The native shell suppresses the
         duplicate when the app is genuinely in the foreground. */
      const online = isOnline(to);
      if (online) {
        emitToUser(to, 'call:incoming', { callId, type, conversationId, from, ringTimeout: RING_TIMEOUT });
      }

      /* Push is the only transport that can wake a closed or backgrounded app,
         and it carries Accept and Decline actions so the call can be answered
         without opening the app. */
      sendToUser(to, callPayload({ callId, from, type, conversationId, toUserId: to }))
        .then((sent) => {
          if (sent > 0 || online) return;
          /* Nothing was delivered. This used to finish the call immediately as
             "peer-offline" and tell the caller it was unavailable, which is
             wrong twice over: a push that fails for a transient reason (an
             expired OAuth token, an FCM hiccup, a device in Doze) is not proof
             that nobody is there, and the instant teardown left the callee with
             no record of the call at all.
             So the call keeps ringing for the full window. If it is genuinely
             unanswered, registerCall's timer records a missed call for both
             sides, and the callee finds it the moment they open the app. */
          console.warn(`[call] ${callId}: no device reached for ${to} (offline, no token, or push rejected); ringing out`);
        })
        .catch((e) => {
          /* A push failure must never end a call. */
          console.warn(`[call] ${callId}: push error for ${to}: ${e?.message || e}`);
        });
    });

    socket.on('call:accept', ({ to, callId, simulated }) => {
      const call = calls.get(callId);
      if (call) {
        clearTimeout(call.timer);
        call.state = 'connecting';
        call.answeredAt = Date.now();
        setCallState(call, 'connecting');
      }
      /* `simulated` is only ever set by the built-in preview call, where there
         is no real peer to negotiate with. Never trust it from a real client
         for anything except skipping the peer connection. */
      emitToUser(to, 'call:accepted', { callId, by: uid, simulated: simulated === true });
    });

    socket.on('call:decline', ({ to, callId }) => {
      const call = calls.get(callId);
      const byName = get('SELECT display_name FROM users WHERE id = ?', uid)?.display_name || null;
      finishCall(callId, 'declined', { endedBy: uid, reason: 'declined' });
      emitToUser(to, 'call:declined', { callId, by: uid, byName, reason: 'declined' });
      addCallNotification(to, {
        type: 'call_declined', actorId: uid, callId,
        text: `${byName || 'They'} declined your call`,
      });
      /* The caller may have closed the tab already; nothing else records this. */
      if (!call) {
        try {
          run('UPDATE calls SET status = ?, ended_at = ?, duration = 0, ended_by = ?, ended_reason = ? WHERE id = ?',
            'declined', now(), uid, 'declined', callId);
        } catch { /* no row */ }
      }
    });

    socket.on('call:end', ({ to, callId }) => {
      const call = calls.get(callId);
      const byName = get('SELECT display_name FROM users WHERE id = ?', uid)?.display_name || null;
      const payload = finishCall(callId, 'completed', { endedBy: uid, reason: 'hangup' });
      const duration = payload?.duration || 0;
      emitToUser(to, 'call:ended', { callId, by: uid, byName, duration, reason: 'hangup' });
      /* The call may already have been torn down by a disconnect; make sure the
         log still records who hung up. */
      if (!call) {
        try {
          run('UPDATE calls SET status = ?, ended_at = ?, duration = ?, ended_by = ?, ended_reason = ? WHERE id = ?',
            'completed', now(), duration, uid, 'hangup', callId);
        } catch { /* no row */ }
      }
    });

    // Media is live — mark the call active so a late invite reports busy.
    socket.on('call:connected', ({ to, callId }) => {
      const call = calls.get(callId);
      if (call) {
        call.state = 'active';
        setCallState(call, 'active');
        /* Still busy, but now genuinely talking rather than ringing. The
           distinction is what lets the UI say "On a call" instead of "Ringing". */
        setBusy(call.callerId, { callId, type: call.type, state: 'active', since: call.startedAt });
        setBusy(call.calleeId, { callId, type: call.type, state: 'active', since: call.startedAt });
        broadcastPresence(call.callerId);
        broadcastPresence(call.calleeId);
      }
      emitToUser(to, 'call:connected', { callId, by: uid });
    });

    socket.on('call:signal', ({ to, callId, signal }) => {
      emitToUser(to, 'call:signal', { callId, from: uid, signal });
    });

    /* Plain passthrough of a caption the sender already translated.
       It used to forward only `{text, lang}`, which silently dropped the
       original sentence, its language and the "was this actually translated"
       flag — so the receiver could not show the original line, could not tell a
       real translation from a passthrough, and the echo guard on both sides
       compared a translation against a transcript and never matched. */
    socket.on('call:caption', ({ to, callId, text, lang, source, srcLang, translated, unavailable, engine }) => {
      emitToUser(to, 'call:caption', {
        callId, from: uid,
        text, lang,
        source: source || text,
        srcLang: srcLang || lang,
        translated: translated !== false,
        unavailable: !!unavailable,
        engine: engine || null,
      });
    });

    /* ---- live call translation ------------------------------------------
       The speaker's device sends what it heard. We translate it into the
       listener's own language before it ever reaches them, so the caption the
       other person sees is already in their language. The sender gets an ack
       with the same translation so both sides show the identical line.

       A tiny per-call cache keeps repeated short phrases ("ok", "yes", "one
       minute") from hitting the provider over and over on a long call.
    --------------------------------------------------------------------- */
    socket.on('call:speech', async ({ to, callId, text, lang }, ack) => {
      const clean = String(text || '').trim().slice(0, 600);
      if (!clean) return;
      const peer = get('SELECT language FROM users WHERE id = ?', to);
      const target = (peer?.language || 'en').slice(0, 8);
      const src = String(lang || 'en').slice(0, 8);
      const key = `${callId}:${src}:${target}:${clean.toLowerCase()}`;

      let out = speechCache.get(key);
      if (!out) {
        const t = await translateTranscript(clean, src, target);
        out = { source: t.source || clean, translated: t.translated || clean, srcLang: t.srcLang || src, targetLang: target, engine: t.engine };
        if (speechCache.size > 400) speechCache.clear();
        speechCache.set(key, out);
      }

      const payload = {
        callId, from: uid, source: out.source, text: out.translated,
        srcLang: out.srcLang, lang: out.targetLang, engine: out.engine,
        at: now(),
      };
      emitToUser(to, 'call:caption', payload);
      // ack goes back to the speaker so their own transcript panel stays in sync
      try { ack?.({ ok: true, ...payload, mine: true }); } catch { /* no ack handler */ }
      emitToUser(uid, 'call:caption:ack', payload);
    });

    // Mirror mute / camera state so the other side can show "Muted".
    socket.on('call:toggle', ({ to, callId, muted, camOn }) => {
      emitToUser(to, 'call:toggle', { callId, from: uid, muted, camOn });
    });

    // Request the peer to renegotiate (ICE restart after a network change).
    socket.on('call:renegotiate', ({ to, callId, reason }) => {
      emitToUser(to, 'call:renegotiate', { callId, from: uid, reason });
    });

    // Explicit "I need a fresh offer" after an ICE failure.
    socket.on('call:ice-restart', ({ to, callId }) => {
      emitToUser(to, 'call:ice-restart', { callId, from: uid });
    });

    socket.on('disconnect', () => {
      const set = online.get(uid);
      if (set) {
        set.delete(socket.id);
        if (!set.size) {
          online.delete(uid);
          run('UPDATE users SET last_seen = ? WHERE id = ?', now(), uid);
          io.emit('presence', { userId: uid, online: false, lastSeen: now(), ...busyState(uid) });
          // A closed tab / lost network must not leave the other side ringing.
          const call = callOf(uid);
          if (call) {
            const peer = call.callerId === uid ? call.calleeId : call.callerId;
            const state = call.state === 'ringing' ? 'missed' : 'completed';
            const payload = finishCall(call.callId, state, { reason: 'peer-offline', endedBy: uid });
            if (state === 'missed') {
              const who = get('SELECT display_name FROM users WHERE id = ?', uid)?.display_name || 'Someone';
              addCallNotification(peer, {
                type: 'call_missed', actorId: uid, callId: call.callId,
                text: `Missed call from ${who}`,
              });
            }
            emitToUser(peer, state === 'missed' ? 'call:missed' : 'call:ended', {
              callId: call.callId,
              reason: 'peer-offline',
              by: uid,
              byName: get('SELECT display_name FROM users WHERE id = ?', uid)?.display_name || null,
              duration: payload?.duration || 0,
            });
          }
        }
      }
    });
  });
  return io;
}
