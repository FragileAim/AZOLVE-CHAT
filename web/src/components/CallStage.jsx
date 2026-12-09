import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useApp } from '../App.jsx';
import { Icon, Avatar } from './UI.jsx';
import { API } from '../lib/api.js';
import { getSocket } from '../lib/socket.js';
import { fmtDur, startRing, stopRing, blip, meterStream, listDevices, stopStream } from '../lib/callkit.js';
import { langOf } from '../lib/i18n.js';
import { useSpeech, speak } from '../lib/speech.js';
import { startLiveCaption, fetchSpeechBudget } from '../lib/livecaption.js';
import { SpeakingBars } from './Hear.jsx';
import { getIceConfig, toRtcConfig, readQuality } from '../lib/rtc.js';

/* Turn a machine reason from the speech service into something a person can
   act on. The service reports codes (`quota`, `no-speech-provider`, ...) so
   the UI never has to guess, but a code is not a sentence. */
const LIVE_REASON = {
  quota: 'The translation service is busy right now. It will pick up again in a moment.',
  throttled: 'Live translation is pacing itself to stay inside the free speech quota. Captions arrive a little slower.',
  'no-speech-provider': 'Live translation is not switched on for this server yet.',
  'provider-failed': 'The translation service could not hear that. Check the microphone and try again.',
  unsupported: 'This browser has no speech engine. Use the AZOLVE app or Chrome.',
  'no-mic': 'Microphone access is needed for live translation.',
  'empty-audio': 'Nothing was picked up from the microphone.',
};
const liveReasonText = (code, detail) =>
  LIVE_REASON[code] || detail || code || 'unknown error';


import { setNativeInCall, setNativeCallState } from '../lib/fcm.js';
import { setNativeSpeaker, setNativeCallAudio, nativeSpeakerAvailable } from '../lib/native.js';
import {
  nativeScreenAvailable, startNativeScreen, stopNativeScreen,
  nativeScreenFrame, nativeScreenState, nativeScreenSize,
} from '../lib/screen.js';

/* Fallback only — the authoritative list comes from /api/rtc/config so TURN
   credentials can be rotated server-side without a rebuild. */
const ICE = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

/* ------------------------------- waveform -------------------------------- */
function Waveform({ level, bars = 28, active = true }) {
  return (
    <div className={`cv-wave ${active ? '' : 'idle'}`} aria-hidden>
      {Array.from({ length: bars }).map((_, i) => {
        const live = typeof level === 'number' && level > 0.02 ? level : 0;
        // with no microphone signal the bars still breathe in a soft wave,
        // so the stage never looks dead
        const idle = 0.15 + 0.13 * Math.abs(Math.sin(i * 0.62));
        const wobble = 0.45 + 0.55 * Math.abs(Math.sin((i / bars) * Math.PI * 2.2 + performance.now() / 900));
        const h = live
          ? Math.max(12, Math.min(100, live * 120 * wobble + 10))
          : Math.max(12, Math.min(100, idle * 100));
        return <i key={i} style={{ height: `${h}%`, animationDelay: `${i * 40}ms` }} />;
      })}
    </div>
  );
}

/* ------------------------------ control btn ------------------------------ */
function Ctrl({ icon, label, on, danger, onClick, disabled, badge }) {
  return (
    <button
      type="button"
      className={`cv-ctrl ${on ? 'on' : ''} ${danger ? 'danger' : ''}`}
      onClick={onClick}
      disabled={disabled}
      aria-pressed={!!on}
    >
      <span className="cv-ctrl-ic">
        <Icon name={icon} size={21} />
        {badge ? <i className="cv-ctrl-badge">{badge}</i> : null}
      </span>
      <span className="cv-ctrl-lbl">{label}</span>
    </button>
  );
}

/* ================================ stage ================================== */
function CallStageInner({ call, onClose, onRedial }) {
  const { user, notify } = useApp();
  const sp = useSpeech();
  const video = call.type === 'video';

  const [phase, setPhase] = useState(call.incoming ? 'incoming' : 'ringing');
  const [simulated, setSimulated] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [muted, setMuted] = useState(false);
  const [camOn, setCamOn] = useState(video);
  /* Video calls start on the loudspeaker, voice calls on the earpiece - the
     same defaults a phone dialler uses. The shell is told this route when the
     call connects, so the button and the real output never disagree. */
  const [speaker, setSpeaker] = useState(video);
  const [sharing, setSharing] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [showCaptions, setShowCaptions] = useState(false);
  const [panel, setPanel] = useState(null);
  const [captions, setCaptions] = useState([]);
  const [captionDraft, setCaptionDraft] = useState('');
  const [level, setLevel] = useState(0);
  const [quality, setQuality] = useState('good');
  const [devices, setDevices] = useState({ cams: [], mics: [] });
  const [facing, setFacing] = useState('user');
  const [pipPos, setPipPos] = useState({ x: 0, y: 0 });
  const [error, setError] = useState(null);
  const [turnReady, setTurnReady] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const [peerMuted, setPeerMuted] = useState(false);
  const [ringLeft, setRingLeft] = useState(0);
  /* Who ended the call, why, and how long it ran. Kept together so the ended
     screen can answer the only question people have at that moment. */
  const [endInfo, setEndInfo] = useState(null);

  /* The browser tab title is the only "indicator" a web build has, and it used
     to stay "AZOLVE CHAT" for the whole call. Put the peer and the running time
     into it so a minimised or backgrounded tab still says a call is live. */
  const baseTitleRef = useRef(null);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    if (baseTitleRef.current == null) baseTitleRef.current = document.title;
    const peer = call.peer?.displayName || 'Unknown';
    const label = phase === 'active' ? `${fmtDur(seconds)} · ${peer}`
      : phase === 'ringing' ? `Calling ${peer}…`
        : phase === 'incoming' ? `Incoming call · ${peer}`
          : phase === 'connecting' ? `Connecting · ${peer}`
            : null;
    if (label) document.title = `${label} — AZOLVE CHAT`;
    return () => {
      if (baseTitleRef.current != null) document.title = baseTitleRef.current;
    };
  }, [phase, seconds, call.peer?.displayName]);

  /* ---- live translation ---- */
  const [liveOn, setLiveOn] = useState(true);
  const [liveStatus, setLiveStatus] = useState({ state: 'idle', engine: null });
  const [liveLine, setLiveLine] = useState(null);
  const [autoSpeak, setAutoSpeak] = useState(true);

  const localRef = useRef(null);
  const remoteRef = useRef(null);
  /* Audio-only calls had nowhere to play the other person. The remote <video>
     element is only rendered for video calls, so on a voice call `ontrack`
     attached the stream to a null ref and the call was silent in both
     directions even though the peer connection was healthy. This element is
     always mounted, so there is always a sink for remote audio. */
  const remoteAudioRef = useRef(null);
  const remoteStreamRef = useRef(null);
  /* True once the remote-audio caption engine has produced a real line. It is
     what stops the peer's relayed captions from appearing a second time next to
     the ones we transcribed ourselves. */
  const remoteOkRef = useRef(false);
  const pcRef = useRef(null);
  const pcPromiseRef = useRef(null);
  const streamRef = useRef(null);
  const timerRef = useRef(null);
  const pendingIce = useRef([]);
  const acceptedRef = useRef(false);
  const stageRef = useRef(null);
  const dragRef = useRef(null);
  const initiatorRef = useRef(false);
  const restartRef = useRef(0);
  const liveRef = useRef(null);
  /* Screen share: the canvas stream we published, the timer that polls the
     shell for frames, and the camera track we took off the wire so it can
     go back when sharing stops. */
  const screenRef = useRef(null);
  const sharingRef = useRef(false);
  const camTrackRef = useRef(null);
  /* Resolver waiting for the shell to report the outcome of the consent
     dialog. Android answers asynchronously through `__azolveScreenState`. */
  const screenWaitRef = useRef(null);
  /* The socket listeners are bound once, in an effect that does not depend on
     `liveOn`. Reading the state variable inside them would capture the value
     from the render that bound them — always `true` — so incoming captions
     kept being shown and read aloud after the toggle was switched off. A ref
     is always current, so the gate actually closes. */
  const liveOnRef = useRef(true);
  const autoSpeakRef = useRef(true);
  const speakingRef = useRef(false);
  /* Lines the peer has just said, normalised, with the time we heard them.
     Used to drop our own microphone picking up their speaker. It was
     referenced in two places but never declared, so every caption attempt
     threw "peerLinesRef is not defined" and the engine reported itself
     unavailable \u2014 which is exactly what "live translation is not working"
     looked like from the outside. */
  const peerLinesRef = useRef(new Map());
  const callId = call.callId;
  const peerId = call.peer?.id;

  /* Whether the other side is actually sending a video track. Declared here,
     with the other hooks, and NOT further down the file: this component
     returns early for the `ended` and `incoming` screens, so a hook placed
     after those returns is skipped on the ringing render and then appears on
     the active render. React counts hooks by position, so accepting a call
     changed the count and threw "Rendered more hooks than during the previous
     render" (#310) \u2014 which blanked the callee's screen the moment they
     picked up. */
  const [remoteHasVideo, setRemoteHasVideo] = useState(false);
  const showRemoteVideo = video && remoteHasVideo && (phase === 'active' || phase === 'connecting');

  /* Attach the inbound stream to the full-screen <video> as soon as that
     element exists. `ontrack` usually fires while the stage is still ringing,
     when the <video> is not mounted yet, so the sink it wrote to was null.
     Keyed on showRemoteVideo so it runs exactly when the element appears. */
  useEffect(() => {
    if (!showRemoteVideo) return;
    const el = remoteRef.current;
    const stream = remoteStreamRef.current;
    if (!el || !stream) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    const p = el.play?.();
    if (p && p.catch) p.catch(() => { /* retried on the next pointerdown */ });
  }, [showRemoteVideo, phase]);

  const peerLang = useMemo(() => langOf(call.peer?.language || 'en'), [call.peer?.language]);

  /* --------------------------- live captions ----------------------------- */
  /* Every caption lands here: our own speech, the other person's, and typed
     notes. Speaking the incoming line is what makes this feel like live
     translation rather than subtitles — but the mic is paused while the voice
     plays, otherwise the phone hears its own translation and loops. */
  const speakLine = useCallback(async (text, lang) => {
    if (!sp.supported || !text) return;
    speakingRef.current = true;
    /* The remote-audio engine hears the speaker, not the room, so reading a
       translation aloud cannot feed back into it. Only the microphone path has
       to be paused while the voice plays. */
    const pausing = liveRef.current?.source !== 'remote';
    if (pausing) liveRef.current?.pause?.();
    try { await speak({ text, lang: lang || 'en', id: 'live-caption' }); } catch { /* engine refused */ }
    speakingRef.current = false;
    if (pausing && liveRef.current) liveRef.current.resume?.();
  }, [sp.supported]);

  const addCaption = useCallback((c) => {
    if (!c?.text) return;
    /* One gate for every live path: our own speech, the peer's speech, and the
       server's translation of our own line. When live translation is off,
       nothing arrives here at all — no card, no history entry, no voice. */
    if (!liveOnRef.current) return;
    setCaptions(prev => [...prev.slice(-5), c]);
    setLiveLine(c);
    setShowCaptions(true);
    if (!c.mine && autoSpeakRef.current) speakLine(c.text, c.lang);
  }, [speakLine]);

  useEffect(() => { autoSpeakRef.current = autoSpeak; }, [autoSpeak]);

  /* Turning live translation off has to be immediate and complete: stop the
     recogniser, drop the line on screen, and stop the voice that is already
     reading a translation out loud. Leaving any of those running is what made
     the toggle look like it did nothing. */
  const toggleLive = useCallback(() => {
    const next = !liveOnRef.current;
    liveOnRef.current = next;
    setLiveOn(next);
    if (next) return;
    try { liveRef.current?.stop?.(); } catch { /* already gone */ }
    liveRef.current = null;
    try { sp.stop?.(); } catch { /* engine refused */ }
    speakingRef.current = false;
    setLiveLine(null);
    setShowCaptions(false);
    setLiveStatus({ state: 'off', engine: null });
  }, [sp]);

  /* ------------------------------ media ---------------------------------- */
  /* -------------------------------------------------------------------------
     Phase visibility
     "Once a call is active it does not show the flow — ringing, ongoing,
     ended." The state machine was correct but two of its states were
     invisible: ICE connects in a few hundred milliseconds, so `connecting`
     flashed past in one frame, and `active` only changed a small line of text.
     A minimum dwell on `connecting` plus a persistent phase pill makes the
     progression readable.
  ------------------------------------------------------------------------- */
  const connectingAtRef = useRef(0);
  const goActive = useCallback(() => {
    const since = Date.now() - (connectingAtRef.current || 0);
    const wait = Math.max(0, 550 - since);
    if (wait === 0) { setPhase('active'); return; }
    setTimeout(() => setPhase('active'), wait);
  }, []);

  const acquire = useCallback(async (withVideo) => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: withVideo ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
      streamRef.current = stream;
      if (localRef.current) localRef.current.srcObject = stream;
      listDevices().then(setDevices);
      return stream;
    } catch (e) {
      setError(e.name === 'NotAllowedError'
        ? 'Camera and microphone access was blocked. Allow it in your browser, then retry.'
        : 'No camera or microphone available on this device.');
      try {
        const audioOnly = await navigator.mediaDevices.getUserMedia({ audio: true });
        streamRef.current = audioOnly;
        return audioOnly;
      } catch {
        return null;
      }
    }
  }, [facing]);

  /* --------------------------- peer connection --------------------------- */
  const ensurePC = useCallback(async (initiator) => {
    if (pcRef.current) return pcRef.current;
    /* accept() and the first inbound offer can both land within a few
       milliseconds. Without this lock each would build its own
       RTCPeerConnection, the offer would be applied to the one that is not
       sending media, and the call would connect with no audio. */
    if (pcPromiseRef.current) return pcPromiseRef.current;

    pcPromiseRef.current = (async () => {
    // Ask the server which STUN/TURN servers to use, then build the peer.
    const cfg = await getIceConfig();
    setTurnReady(!!cfg.hasTurn);
    const pc = new RTCPeerConnection(toRtcConfig(cfg));
    pcRef.current = pc;
    initiatorRef.current = initiator;

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        getSocket()?.emit('call:signal', { to: peerId, callId, signal: { candidate: e.candidate } });
      }
    };
    pc.ontrack = (e) => {
      const stream = e.streams[0] || new MediaStream([e.track]);
      remoteStreamRef.current = stream;
      /* Remember whether the peer is actually sending video. Without this the
         stage drew a black <video> whenever the other side had the camera off,
         which looks identical to a broken call. */
      const hasVideo = stream.getVideoTracks().length > 0 || e.track?.kind === 'video';
      if (hasVideo) setRemoteHasVideo(true);
      e.track?.addEventListener?.('ended', () => {
        if (!stream.getVideoTracks().some(t => t.readyState === 'live')) setRemoteHasVideo(false);
      });
      /* Play into whichever sinks exist. The audio element is always present;
         the video element only exists on a video call, and may not have
         mounted yet — the effect above re-attaches it when it does. */
      const sinks = [remoteAudioRef.current, remoteRef.current].filter(Boolean);
      sinks.forEach((el) => {
        if (el.srcObject !== stream) el.srcObject = stream;
        const p = el.play?.();
        if (p && p.catch) p.catch(() => { /* retried on the next gesture below */ });
      });
      goActive();
      getSocket()?.emit('call:connected', { to: peerId, callId });
    };
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'connected') { goActive(); setQuality(q => (q === 'lost' ? 'good' : q)); }
      if (st === 'disconnected') setQuality('weak');
      if (st === 'failed') restartIce();
    };
    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      if (s === 'checking') setQuality('connecting');
      if (s === 'connected' || s === 'completed') setQuality(q => (q === 'connecting' ? 'good' : q));
      if (s === 'failed') restartIce();
    };

    const stream = streamRef.current || await acquire(video);
    if (stream) stream.getTracks().forEach(t => pc.addTrack(t, stream));

    if (initiator) {
      const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: video });
      await pc.setLocalDescription(offer);
      getSocket()?.emit('call:signal', { to: peerId, callId, signal: offer });
    }
    return pc;
    })().finally(() => { pcPromiseRef.current = null; });
    return pcPromiseRef.current;
  }, [peerId, callId, video, acquire]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Recover from a network switch instead of dropping the call. The caller
     side re-offers with iceRestart so a fresh candidate pair is gathered. */
  const restartIce = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc || restartRef.current > 2) { setQuality('lost'); setPhase('ended'); return; }
    restartRef.current += 1;
    setQuality('connecting');
    setReconnecting(true);
    try {
      if (initiatorRef.current) {
        const offer = await pc.createOffer({ iceRestart: true, offerToReceiveAudio: true, offerToReceiveVideo: video });
        await pc.setLocalDescription(offer);
        getSocket()?.emit('call:signal', { to: peerId, callId, signal: offer });
      } else {
        getSocket()?.emit('call:ice-restart', { to: peerId, callId });
      }
      setTimeout(() => setReconnecting(false), 4000);
    } catch {
      setQuality('lost');
      setPhase('ended');
    }
  }, [peerId, callId, video]); // eslint-disable-line react-hooks/exhaustive-deps

  const flushIce = useCallback(async () => {
    const pc = pcRef.current;
    if (!pc) return;
    const queue = pendingIce.current;
    pendingIce.current = [];
    for (const c of queue) { try { await pc.addIceCandidate(c); } catch {} }
  }, []);

  /* ---------------------------- quality poll ----------------------------- */
  useEffect(() => {
    if (phase !== 'active') return;
    let alive = true;
    const tick = async () => {
      const q = await readQuality(pcRef.current);
      if (alive) setQuality(q);
    };
    tick();
    const id = setInterval(tick, 3000);
    return () => { alive = false; clearInterval(id); };
  }, [phase]);

  /* ------------------------------ signalling ----------------------------- */
  useEffect(() => {
    const s = getSocket();
    if (!s) return;

    const onAccepted = async ({ simulated: sim }) => {
      if (acceptedRef.current) return;
      acceptedRef.current = true;
      stopRing();
      blip('connect');
      connectingAtRef.current = Date.now();
      setPhase('connecting');
      if (sim) { setSimulated(true); setTimeout(() => setPhase('active'), 1100); return; }
      await ensurePC(true);
    };

    const onDeclined = (p) => {
      stopRing(); blip('end');
      setEndInfo({ reason: 'declined', by: p?.by || null, byName: p?.byName || null, duration: 0 });
      setPhase('ended');
    };
    const onEnded = (p) => {
      stopRing(); blip('end');
      setEndInfo({ reason: p?.reason || 'hangup', by: p?.by || null, byName: p?.byName || null, duration: p?.duration ?? null });
      setPhase('ended');
    };
    const onMissed = (p) => {
      stopRing(); blip('end');
      setEndInfo({ reason: p?.reason || 'no-answer', by: null, byName: null, duration: 0 });
      setPhase('ended');
    };
    const onBusy = () => { stopRing(); blip('end'); setEndInfo({ reason: 'busy' }); setPhase('ended'); };

    /* The server tells us up front when the other person has no live socket,
       so the caller is not left listening to a ring that nobody hears. */
    const onUnavailable = () => { stopRing(); blip('end'); setEndInfo({ reason: 'offline' }); setPhase('ended'); };

    const onRinging = ({ ringTimeout }) => {
      const secs = Math.round((ringTimeout || 45000) / 1000);
      setRingLeft(secs);
    };

    const onToggle = ({ muted: m }) => setPeerMuted(!!m);

    const onIceRestart = async () => {
      if (!initiatorRef.current) return;
      const pc = pcRef.current;
      if (!pc) return;
      try {
        const offer = await pc.createOffer({ iceRestart: true, offerToReceiveAudio: true, offerToReceiveVideo: video });
        await pc.setLocalDescription(offer);
        s.emit('call:signal', { to: peerId, callId, signal: offer });
      } catch {}
    };

    const onSignal = async ({ signal }) => {
      if (simulated) return;
      const pc = pcRef.current || await ensurePC(false);
      if (!pc) return;
      if (signal.type === 'offer') {
        await pc.setRemoteDescription(signal);
        await flushIce();
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        s.emit('call:signal', { to: peerId, callId, signal: answer });
      } else if (signal.type === 'answer') {
        await pc.setRemoteDescription(signal);
        await flushIce();
      } else if (signal.candidate) {
        if (pc.remoteDescription) { try { await pc.addIceCandidate(signal.candidate); } catch {} }
        else pendingIce.current.push(signal.candidate);
      }
    };

    const onCaption = ({ text, lang, source, srcLang, translated, unavailable }) => {
      const line = String(source || text || '').trim();
      if (line) {
        const norm = line.toLowerCase().replace(/\s+/g, ' ');
        peerLinesRef.current.set(norm, Date.now());
        /* keep the guard window small and bounded */
        if (peerLinesRef.current.size > 40) {
          const cutoff = Date.now() - 25000;
          for (const [k, at] of peerLinesRef.current) if (at < cutoff) peerLinesRef.current.delete(k);
        }
      }
      /* The peer's device keeps sending captions whether or not this side
         wants them. With live translation off they must not be shown, stored
         or read aloud — that was the whole "it stays on after I switch it
         off" complaint. */
      if (!liveOnRef.current) return;
      /* We are transcribing the peer's audio ourselves now, so a relayed
         speech caption would be the same sentence a second time, in a
         different translation. Typed captions have no `source` field and are
         always shown — those are deliberate messages, not a duplicate stream. */
      if (source && remoteOkRef.current) return;
      /* The server now tells us whether the line it sent is a real translation
         or a passthrough of the transcript. Trust that flag instead of assuming
         every incoming line was translated. */
      addCaption({
        text, lang, source, srcLang, mine: false,
        translated: translated !== false,
        unavailable: !!unavailable,
      });
    };
    /* our own speech comes back translated so both sides show the same line */
    const onCaptionAck = ({ text, lang, source, srcLang, translated, unavailable }) => {
      if (!liveOnRef.current) return;
      addCaption({
        text, lang, source, srcLang, mine: true,
        translated: translated !== false,
        unavailable: !!unavailable,
      });
    };

    s.on('call:accepted', onAccepted);
    s.on('call:declined', onDeclined);
    s.on('call:ended', onEnded);
    s.on('call:missed', onMissed);
    s.on('call:busy', onBusy);
    s.on('call:unavailable', onUnavailable);
    s.on('call:ringing', onRinging);
    s.on('call:toggle', onToggle);
    s.on('call:ice-restart', onIceRestart);
    s.on('call:signal', onSignal);
    s.on('call:caption', onCaption);
    s.on('call:caption:ack', onCaptionAck);
    return () => {
      s.off('call:accepted', onAccepted);
      s.off('call:declined', onDeclined);
      s.off('call:ended', onEnded);
      s.off('call:missed', onMissed);
      s.off('call:busy', onBusy);
      s.off('call:unavailable', onUnavailable);
      s.off('call:ringing', onRinging);
      s.off('call:toggle', onToggle);
      s.off('call:ice-restart', onIceRestart);
      s.off('call:signal', onSignal);
      s.off('call:caption', onCaption);
      s.off('call:caption:ack', onCaptionAck);
    };
  }, [peerId, callId, simulated, ensurePC, flushIce, video, addCaption]);

  /* ------------------------- live translation loop ------------------------ */
  /* -------------------------------------------------------------------------
     Captions of the OTHER person, in your language.
     -------------------------------------------------------------------------
     This engine used to record `streamRef` — our own microphone. Every caption
     was therefore our own voice, labelled "You". To read the other person they
     had to switch live translation on too, and muting ourselves stopped the
     engine so we could read nothing at all. That is the report "live
     translation is not functioning properly".

     It now records the REMOTE audio track — what actually comes out of the
     speaker — and translates that into our language. That is what live
     translation means from the listener's side: it needs nothing from the
     other person's settings, it works against an older build, and there is no
     acoustic echo to filter because we read the decoded stream rather than the
     room.

     The microphone path is kept as a fallback for the case where the remote
     track never arrives; it relays through the server to the peer, which is
     what this build did for every call before.
  ------------------------------------------------------------------------- */
  useEffect(() => {
    if (phase !== 'active' || !liveOn) {
      liveRef.current?.stop?.();
      liveRef.current = null;
      remoteOkRef.current = false;
      setLiveStatus({ state: liveOn ? 'idle' : 'off', engine: null });
      return undefined;
    }
    const myLang = user.language || 'en';
    const theirLang = call.peer?.language || 'en';
    let cancelled = false;
    let engine = { stop() {} };
    let micEngine = null;
    let pollTimer = null;
    let pollCount = 0;
    let remoteStarted = false;
    let budget = null;

    const stopAll = () => {
      try { engine?.stop?.(); } catch { /* already gone */ }
      try { micEngine?.stop?.(); } catch { /* already gone */ }
      clearTimeout(pollTimer);
      pollTimer = null;
    };

    /* The old path: our microphone, transcribed on the server, relayed to the
       peer, and the peer's relayed lines shown here. Only used when the remote
       track cannot be captured. */
    const startMicFallback = (reason) => {
      if (cancelled || micEngine) return;
      console.debug('[live-caption] remote capture unavailable, using the microphone:', reason);
      try {
        micEngine = startLiveCaption({
          stream: streamRef.current,
          lang: myLang,
          targetLang: theirLang,
          source: 'mic',
          sliceStart: budget?.minGapMs || 0,
          onStatus: st => { if (!cancelled) setLiveStatus({ ...st, source: 'mic' }); },
          onSegment: seg => {
            if (cancelled || !seg?.final) return;
            const source = String(seg.source || '').trim();
            if (!source) return;
            /* Did we just hear this from the peer? Then it is our microphone
               picking up their speaker, not us speaking. */
            const norm = source.toLowerCase().replace(/\s+/g, ' ');
            const seen = peerLinesRef.current.get(norm);
            if (seen && Date.now() - seen < 20000) return;

            const socket = getSocket();
            if (seg.engine === 'device') {
              addCaption({ source, text: source, srcLang: myLang, lang: myLang, mine: true, provisional: true });
              socket?.emit('call:speech', { to: peerId, callId, text: source, lang: myLang });
            } else {
              const translated = seg.translated || source;
              const reallyTranslated = seg.translatedByProvider !== false
                && translated.trim() !== source.trim();
              const payload = {
                source, text: translated,
                srcLang: seg.srcLang || myLang, lang: theirLang,
                translated: reallyTranslated,
                unavailable: !reallyTranslated && (seg.srcLang || myLang) !== theirLang,
              };
              socket?.emit('call:caption', { to: peerId, callId, ...payload });
              addCaption({ ...payload, mine: true });
            }
          },
        });
        liveRef.current = micEngine;
      } catch (err) {
        console.warn('[call] live captions could not start:', err?.message || err);
        if (!cancelled) setLiveStatus({ state: 'error', engine: null, error: String(err?.message || err) });
      }
    };

    const startRemote = () => {
      if (cancelled || remoteStarted) return;
      const remote = remoteStreamRef.current;
      const audio = (remote?.getAudioTracks?.() || []).filter(t => t.readyState === 'live');
      if (!audio.length) {
        /* `ontrack` often fires after the call is already "active", so the
           track is not there on the first tick. Wait for it rather than
           declaring the feature broken. */
        pollCount += 1;
        if (pollCount > 40) { startMicFallback('no-remote-track'); return; }
        pollTimer = setTimeout(startRemote, 700);
        return;
      }
      remoteStarted = true;
      try {
        engine = startLiveCaption({
          stream: remote,
          /* They speak their language; we read ours. */
          lang: theirLang,
          targetLang: myLang,
          source: 'remote',
          sliceStart: budget?.minGapMs || 0,
          onStatus: st => {
            if (cancelled) return;
            setLiveStatus({ ...st, source: 'remote' });
            /* Only give up on remote capture if it never produced a line. A
               transient provider hiccup must not swap us onto the microphone
               and start captioning ourselves. */
            if (st.state === 'error' && !remoteOkRef.current) startMicFallback(st.error);
          },
          onSegment: seg => {
            if (cancelled || !seg?.final) return;
            const source = String(seg.source || '').trim();
            if (!source) return;
            remoteOkRef.current = true;
            const translated = String(seg.translated || source).trim() || source;
            const reallyTranslated = seg.translatedByProvider !== false
              && translated !== source;
            addCaption({
              source,
              text: translated,
              srcLang: seg.srcLang || theirLang,
              lang: myLang,
              translated: reallyTranslated,
              unavailable: !reallyTranslated && (seg.srcLang || theirLang) !== myLang,
              mine: false,
              engine: seg.engine,
            });
          },
        });
        liveRef.current = engine;
      } catch (err) {
        console.warn('[call] remote captions could not start:', err?.message || err);
        startMicFallback(String(err?.message || err));
      }
    };

    /* One request tells us how much audio the provider can afford, so the very
       first slice is already the right length instead of being rejected. */
    (async () => {
      try { budget = await fetchSpeechBudget(); } catch { budget = null; }
      if (!cancelled) startRemote();
    })();

    return () => {
      cancelled = true;
      stopAll();
      liveRef.current = null;
      remoteOkRef.current = false;
    };
  }, [phase, liveOn, peerId, callId, user.language, call.peer?.language, addCaption]);

  /* ------------------------------- ringing ------------------------------- */
  /* ---------------------------------------------------------------------------
     Keep the call alive off-screen
     ---------------------------------------------------------------------------
     "During a live call, if we close the app window, our audio is no longer
     transmitted to the other person."

     A backgrounded Android WebView is frozen by the OS: timers stop and the
     microphone stream is suspended, so the call stays connected but goes
     silent. The shell can prevent that only if it knows a call is running, so
     it is told here — from the moment media is actually flowing until the call
     ends or the stage unmounts. On the web this is a no-op.
  ------------------------------------------------------------------------- */
  /* The service is started once, when the call reaches connecting, and stopped
     only when the stage unmounts or the call really ends.

     It used to be driven by an effect whose dependencies included `phase`, so
     going connecting -> active ran the cleanup — `setNativeInCall(false)`,
     which STOPS the foreground service and removes the notification — and then
     started it again a moment later. The ongoing-call row flickered out and its
     chronometer reset to zero, which is exactly what "no notification or
     indicator is displayed" looks like. The peer name is pushed separately
     through `refresh()` so a late name no longer restarts anything. */
  const liveCall = phase === 'active' || phase === 'connecting';
  useEffect(() => {
    if (!liveCall) return undefined;
    setNativeInCall(true, { video, peer: call.peer?.displayName || '' });
    return () => setNativeInCall(false);
  }, [liveCall]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Name and media type can resolve after the service is already up. */
  useEffect(() => {
    if (!liveCall) return;
    setNativeInCall(true, { video, peer: call.peer?.displayName || '' });
  }, [liveCall, video, call.peer?.displayName]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Mute and camera state belong on the ongoing-call row too: it is the only
     place to see them while the app is in the background. */
  useEffect(() => {
    if (!liveCall) return;
    setNativeCallState({ mic: !muted, cam: video && camOn });
  }, [liveCall, muted, video, camOn]);

  /* Mobile browsers can refuse the first programmatic play(). A tap anywhere
     on the call screen retries it, so the audio never stays stuck silent. */
  useEffect(() => {
    const retry = () => {
      const el = remoteAudioRef.current;
      if (!el || !remoteStreamRef.current || !el.paused) return;
      el.play?.().catch(() => {});
    };
    window.addEventListener('pointerdown', retry);
    window.addEventListener('touchstart', retry, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', retry);
      window.removeEventListener('touchstart', retry);
    };
  }, []);

  useEffect(() => {
    if (phase === 'ringing') startRing('out');
    else if (phase === 'incoming') startRing('in');
    else stopRing();
  }, [phase]);

  /* Countdown so a caller can see the call is about to time out. */
  useEffect(() => {
    if (phase !== 'ringing' || !ringLeft) return;
    const id = setInterval(() => setRingLeft(n => (n > 0 ? n - 1 : 0)), 1000);
    return () => clearInterval(id);
  }, [phase, ringLeft > 0]); // eslint-disable-line react-hooks/exhaustive-deps

  /* --------------------------- outgoing preview -------------------------- */
  useEffect(() => {
    if (call.incoming) return;
    let disposed = false;
    (async () => {
      const st = await acquire(video);
      if (disposed) return;
      if (st) {
        const stop = meterStream(st, setLevel);
        return () => stop();
      }
    })();
    return () => { disposed = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /* ------------------------------- timer --------------------------------- */
  useEffect(() => {
    if (phase !== 'active') return;
    timerRef.current = setInterval(() => setSeconds(x => x + 1), 1000);
    return () => clearInterval(timerRef.current);
  }, [phase]);

  /* --------------------------- screen sharing ---------------------------- */
  /* Tear a share down completely: the poller, the canvas stream, the native
     projection, and the button state. When `restore` is set the camera track
     that was taken off the wire goes back on, so ending a share returns to the
     normal video call instead of leaving the peer with a frozen last frame.
     Only refs and setState are touched, so this is safe to call from cleanup. */
  const stopShare = useCallback(async (restore = true) => {
    const cur = screenRef.current;
    screenRef.current = null;
    sharingRef.current = false;

    if (cur) {
      if (cur.timer) clearInterval(cur.timer);
      try { if (cur.img) cur.img.onload = null; } catch { /* already gone */ }
      try { cur.track?.stop?.(); } catch { /* already stopped */ }
      try { cur.stream?.getTracks?.().forEach(t => t.stop()); } catch { /* already stopped */ }
    }
    stopNativeScreen();
    setSharing(false);

    const pc = pcRef.current;
    const cam = camTrackRef.current;
    camTrackRef.current = null;
    if (!restore || !pc) return;

    const sender = pc.getSenders?.().find(x => x.track?.kind === 'video');
    if (sender) {
      try { await sender.replaceTrack(cam && cam.readyState === 'live' ? cam : null); }
      catch { /* the connection may already be closing */ }
    }
    /* The camera track never left streamRef, so pointing the preview back at it
       restores the self view in one step. */
    const el = localRef.current;
    const live = streamRef.current;
    if (el && live) {
      try {
        el.srcObject = live;
        const play = el.play?.();
        if (play?.catch) play.catch(() => { /* retried on the next gesture */ });
      } catch { /* element gone */ }
    }
  }, []);

  /* The shell reports the consent outcome by calling this global. It is
     installed once for the life of the stage so a late answer cannot land on
     an unmounted component. */
  useEffect(() => {
    window.__azolveScreenState = (v) => {
      const resolve = screenWaitRef.current;
      if (!resolve) return;
      if (v === 'on') { screenWaitRef.current = null; resolve(true); }
      else if (v === 'denied' || v === 'unsupported') { screenWaitRef.current = null; resolve(false); }
    };
    return () => {
      try { delete window.__azolveScreenState; } catch { window.__azolveScreenState = undefined; }
      screenWaitRef.current = null;
    };
  }, []);

  /* ------------------------------ teardown ------------------------------- */
  const cleanup = useCallback(() => {
    stopRing();
    clearInterval(timerRef.current);
    /* A share that outlives its call keeps mirroring the display. */
    stopShare(false);
    stopStream(streamRef.current);
    streamRef.current = null;
    try { pcRef.current?.close(); } catch {}
    pcRef.current = null;
    pcPromiseRef.current = null;
    remoteStreamRef.current = null;
  }, [stopShare]);

  useEffect(() => () => cleanup(), [cleanup]);

  /* ------------------------------ actions -------------------------------- */
  const accept = async () => {
    stopRing();
    setPhase('connecting');
    getSocket()?.emit('call:accept', { to: peerId, callId });
    const st = await acquire(video);
    if (st) meterStream(st, setLevel);
    await ensurePC(false);
  };

  /* Arriving from an Accept tap on a notification: the person already said yes,
     so join the call instead of showing them a second Accept button. */
  const autoRef = useRef(false);
  useEffect(() => {
    if (!call.autoAccept || !call.incoming || autoRef.current) return;
    autoRef.current = true;
    accept();
  }, [call.autoAccept, call.incoming, accept]);

  const decline = () => {
    stopRing();
    const s = getSocket();
    s?.emit('call:decline', { to: peerId, callId });
    /* The server records the decline. Only write it ourselves if there is no
       socket, otherwise two writers race and the log can end up naming the
       wrong person as the one who ended it. */
    if (!s?.connected) API.updateCall(callId, { status: 'declined', duration: 0, reason: 'declined' }).catch(() => {});
    setEndInfo({ reason: 'declined', by: user?.id, byName: 'You', duration: 0 });
    cleanup();
    setPhase('ended');
  };

  const hangup = () => {
    stopRing();
    const s = getSocket();
    s?.emit('call:end', { to: peerId, callId });
    if (!s?.connected) {
      API.updateCall(callId, {
        status: phase === 'active' ? 'completed' : (phase === 'ringing' ? 'missed' : 'declined'),
        duration: seconds,
        reason: 'hangup',
      }).catch(() => {});
    }
    cleanup();
    blip('end');
    setEndInfo({ reason: 'hangup', by: user?.id, byName: 'You', duration: seconds });
    setPhase('ended');
  };

  const toggleMute = () => {
    const next = !muted;
    streamRef.current?.getAudioTracks().forEach(t => { t.enabled = !next; });
    setMuted(next);
    getSocket()?.emit('call:toggle', { to: peerId, callId, muted: next, camOn });
  };

  const toggleCam = () => {
    const next = !camOn;
    streamRef.current?.getVideoTracks().forEach(t => { t.enabled = next; });
    setCamOn(next);
    getSocket()?.emit('call:toggle', { to: peerId, callId, muted, camOn: next });
  };

  /* Front/back camera switch during a video call.
     Three attempts, cheapest first: ask the live track to change facing, then
     re-acquire with the opposite facingMode, then pick a different physical
     camera by deviceId. Whichever wins is swapped into the existing sender
     with replaceTrack, so the call is not renegotiated and the other person
     never sees a freeze. */
  const flipCamera = async () => {
    if (!video) return;
    const next = facing === 'user' ? 'environment' : 'user';
    const sender = pcRef.current?.getSenders().find(s => s.track?.kind === 'video');
    const old = streamRef.current?.getVideoTracks?.()[0];

    if (old && typeof old.applyConstraints === 'function') {
      try {
        await old.applyConstraints({ facingMode: { exact: next } });
        setFacing(next);
        notify(next === 'user' ? 'Front camera' : 'Back camera');
        return;
      } catch { /* this WebView cannot retarget the track; re-acquire below */ }
    }

    let track = null;
    try {
      const ns = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: next }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      track = ns.getVideoTracks()[0];
    } catch {
      /* Some devices ignore facingMode and hand back the same lens. Choose a
         different physical camera instead. */
      try {
        const cams = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
        const currentId = old?.getSettings?.().deviceId;
        const other = cams.find(c => c.deviceId && c.deviceId !== currentId);
        if (!other) throw new Error('single-camera');
        const ns = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: other.deviceId } }, audio: false,
        });
        track = ns.getVideoTracks()[0];
      } catch {
        notify('This device has a single camera', 'err');
        return;
      }
    }
    if (!track) return;

    try {
      if (sender) await sender.replaceTrack(track);
      const stream = streamRef.current;
      if (stream) {
        stream.getVideoTracks().forEach(t => { if (t !== track) { stream.removeTrack(t); t.stop(); } });
        stream.addTrack(track);
        if (localRef.current) localRef.current.srcObject = stream;
      } else {
        streamRef.current = new MediaStream([track]);
        if (localRef.current) localRef.current.srcObject = streamRef.current;
      }
      track.enabled = camOn;
      setFacing(next);
      notify(next === 'user' ? 'Front camera' : 'Back camera');
    } catch {
      try { track.stop(); } catch { /* already gone */ }
      notify('Could not switch the camera', 'err');
    }
  };

  /* Screen sharing.
     Android WebView does not implement `getDisplayMedia` at all - it is not
     blocked or permission-gated, it simply does not exist - so the old button
     could only ever throw, and the catch turned that into "Screen share
     cancelled". The shell now mirrors the display with MediaProjection and
     keeps the newest frame as a JPEG. We paint those frames onto a canvas and
     publish the canvas as a genuine video track, which is what the peer sees.
     A desktop browser, where getDisplayMedia does exist, still captures the
     screen directly. */

  /* Put a track on the wire. A video call already has a video sender, so the
     swap is instant. A voice call has none, so one is added and the call is
     renegotiated - `onSignal` already handles an inbound offer mid-call. */
  const publishScreenTrack = useCallback(async (track, stream) => {
    const pc = pcRef.current;
    if (!pc) return;
    const sender = pc.getSenders?.().find(s => s.track?.kind === 'video');
    if (sender) {
      await sender.replaceTrack(track);
      return;
    }
    pc.addTransceiver(track, { direction: 'sendrecv', streams: [stream] });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    getSocket()?.emit('call:signal', { to: peerId, callId, signal: offer });
  }, [peerId, callId]);

  /* Wait for the shell to say the projection is live. The consent dialog can
     sit on screen for a while, so the timeout is generous. */
  const waitForScreen = useCallback(() => new Promise((resolve) => {
    screenWaitRef.current = resolve;
    setTimeout(() => {
      if (screenWaitRef.current === resolve) { screenWaitRef.current = null; resolve(false); }
    }, 45000);
  }), []);

  const waitForScreenSize = useCallback(async () => {
    for (let i = 0; i < 40; i += 1) {
      const size = nativeScreenSize();
      if (size && size.w > 0 && size.h > 0) return size;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }, []);

  const startNativeShare = useCallback(async () => {
    const first = startNativeScreen();
    if (first === 'unsupported') {
      notify('Screen sharing is not available on this device', 'err');
      return false;
    }
    if (first !== 'on') {
      const ok = await waitForScreen();
      if (!ok) { notify('Screen sharing was not started', 'err'); return false; }
    }

    const size = await waitForScreenSize();
    if (!size) { notify('Screen sharing could not start', 'err'); stopNativeScreen(); return false; }

    /* Even dimensions keep every encoder happy. */
    const w = size.w - (size.w % 2);
    const h = size.h - (size.h % 2);
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);

    /* One decode at a time: if a frame takes longer than the interval the next
       tick is skipped rather than queueing up behind it. */
    const img = new Image();
    let busy = false;
    img.onload = () => {
      busy = false;
      try { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); } catch { /* frame dropped */ }
    };
    img.onerror = () => { busy = false; };

    const timer = setInterval(() => {
      if (busy) return;
      const frame = nativeScreenFrame();
      if (!frame) return;
      busy = true;
      img.src = frame;
    }, 100);

    const stream = canvas.captureStream(10);
    const track = stream.getVideoTracks()[0];
    if (!track) {
      clearInterval(timer);
      stopNativeScreen();
      notify('Screen sharing could not start', 'err');
      return false;
    }

    /* Remember the camera so it can go back on the wire when sharing ends. */
    camTrackRef.current = streamRef.current?.getVideoTracks?.()[0] || null;

    try {
      await publishScreenTrack(track, stream);
    } catch {
      clearInterval(timer);
      try { track.stop(); } catch { /* already gone */ }
      stopNativeScreen();
      notify('Screen sharing could not start', 'err');
      return false;
    }

    screenRef.current = { canvas, ctx, img, timer, stream, track };
    sharingRef.current = true;
    setSharing(true);
    if (localRef.current) localRef.current.srcObject = stream;
    notify('Sharing your screen');
    return true;
  }, [notify, publishScreenTrack, waitForScreen, waitForScreenSize]);

  const startBrowserShare = useCallback(async () => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      notify('Screen sharing is not available on this device', 'err');
      return false;
    }
    try {
      const ss = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 }, audio: false });
      const track = ss.getVideoTracks()[0];
      if (!track) throw new Error('no track');
      camTrackRef.current = streamRef.current?.getVideoTracks?.()[0] || null;
      await publishScreenTrack(track, ss);
      screenRef.current = { stream: ss, track };
      /* The browser's own "Stop sharing" bar must tear the share down too. */
      track.onended = () => { stopShare(true); notify('Screen sharing stopped'); };
      sharingRef.current = true;
      setSharing(true);
      if (localRef.current) localRef.current.srcObject = ss;
      notify('Sharing your screen');
      return true;
    } catch {
      notify('Screen share cancelled', 'err');
      return false;
    }
  }, [notify, publishScreenTrack, stopShare]);

  const toggleShare = useCallback(async () => {
    if (sharingRef.current) {
      await stopShare(true);
      notify('Screen sharing stopped');
      return;
    }
    if (nativeScreenAvailable()) await startNativeShare();
    else await startBrowserShare();
  }, [notify, startBrowserShare, startNativeShare, stopShare]);

  /* Output routing.
     On Android the route is owned by the device audio mode, not by the media
     element: WebView does not implement `setSinkId` and reports no audio
     outputs, so the old version of this button could only ever fail and the
     call stayed on the loudspeaker. The shell is asked first; a desktop
     browser, where `setSinkId` genuinely works, is the fallback. */
  const toggleSpeaker = async () => {
    const next = !speaker;

    const native = setNativeSpeaker(next);
    if (native !== null) {
      if (native) {
        setSpeaker(next);
        notify(next ? 'Speaker on' : 'Earpiece');
      } else {
        notify('Could not switch the audio output', 'err');
      }
      return;
    }

    const el = remoteAudioRef.current;
    if (!el || typeof el.setSinkId !== 'function') {
      notify('Use your phone\u2019s volume buttons to switch output on this device', 'err');
      return;
    }
    try {
      const outs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audiooutput');
      const target = next ? (outs.find(d => d.deviceId !== 'default') || outs[0]) : outs.find(d => d.deviceId === 'default');
      await el.setSinkId(target?.deviceId || 'default');
      setSpeaker(next);
      notify(next ? 'Speaker on' : 'Earpiece');
    } catch {
      notify('This device does not allow switching the audio output', 'err');
    }
  };

  /* Keep the real route in step with the button. Runs when the call connects
     and on every tap, so a route reset by the OS (backgrounding, an audio
     focus change) is corrected the next time the state changes. */
  useEffect(() => {
    if (phase !== 'active' && phase !== 'connecting') return;
    if (!nativeSpeakerAvailable()) return;
    setNativeCallAudio(true, speaker);
  }, [phase, speaker]);

  const sendCaption = async () => {
    const text = captionDraft.trim();
    if (!text) return;
    getSocket()?.emit('call:caption', { to: peerId, callId, text, lang: user.language });
    setCaptions(c => [...c.slice(-3), { text, lang: user.language, mine: true }]);
    setShowCaptions(true);
    setCaptionDraft('');
    try {
      const r = await API.aiTask({ kind: 'translate', text, targetLang: call.peer?.language || 'en' });
      if (r?.text) setCaptions(c => [...c.slice(-3), { text: r.text, lang: call.peer?.language, translated: true }]);
    } catch {}
  };

  /* ----------------------------- drag the PiP ---------------------------- */
  const onPipDown = (e) => {
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    dragRef.current = { dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, h: r.height };
    el.setPointerCapture?.(e.pointerId);
  };
  const onPipMove = (e) => {
    if (!dragRef.current) return;
    const stage = stageRef.current?.getBoundingClientRect();
    if (!stage) return;
    const { dx, dy, w, h } = dragRef.current;
    const x = Math.min(Math.max(8, e.clientX - stage.left - dx), stage.width - w - 8);
    const y = Math.min(Math.max(8, e.clientY - stage.top - dy), stage.height - h - 8);
    setPipPos({ x, y });
  };
  const onPipUp = (e) => {
    dragRef.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
  };

  const statusText =
    phase === 'incoming' ? 'Incoming call' :
    phase === 'ringing' ? 'Ringing…' :
    phase === 'connecting' ? 'Connecting…' :
    phase === 'active' ? `In call · ${fmtDur(seconds)}` : 'Call ended';

  const qualityLabel = {
    excellent: 'Excellent',
    good: 'Good',
    weak: 'Weak network',
    lost: 'Connection lost',
    connecting: 'Negotiating',
  }[quality] || 'Good';

  /* Plain sentences, written from the point of view of the person reading
     them. This is the whole point of recording ended_by. */
  const peerFirst = (call.peer?.displayName || 'They').split(' ')[0];
  const endReason = endInfo?.reason || null;
  const iEnded = !!(endInfo?.by && user?.id && endInfo.by === user.id);
  const endDuration = endInfo?.duration != null ? endInfo.duration : seconds;
  const endedText = (() => {
    if (endReason === 'busy') return `${peerFirst} is on another call`;
    if (endReason === 'offline') return `${peerFirst} is not online right now`;
    if (endReason === 'no-answer') return 'No answer';
    if (endReason === 'declined') return iEnded ? 'You declined this call' : `${peerFirst} declined the call`;
    if (endReason === 'peer-offline') return iEnded ? 'Your connection dropped' : `${peerFirst} lost connection`;
    if (endDuration > 0) {
      const who = iEnded ? 'You ended the call' : `${peerFirst} ended the call`;
      return `${who} \u00b7 ${fmtDur(endDuration)}`;
    }
    return iEnded ? 'You ended the call' : `${peerFirst} ended the call`;
  })();

  /* ---------------------------------------------------------------------------
     Notification buttons from the Android shade
     ---------------------------------------------------------------------------
     The ongoing-call row carries Mute, Speaker and End. A BroadcastReceiver
     cannot reach the peer connection, so it evaluates
     `window.__azolveCallAction('mute'|'speaker'|'end')` in the page. The
     handlers are recreated every render, so they are held in a ref rather than
     re-registering the global on every keystroke.
  ------------------------------------------------------------------------- */
  const callActionsRef = useRef({});
  callActionsRef.current = { mute: toggleMute, speaker: toggleSpeaker, end: hangup };
  useEffect(() => {
    const handler = (kind) => {
      const fn = callActionsRef.current?.[kind];
      if (typeof fn === 'function') fn();
    };
    window.__azolveCallAction = handler;
    return () => {
      if (window.__azolveCallAction === handler) delete window.__azolveCallAction;
    };
  }, []);

  /* ------------------------------ ended card ----------------------------- */
  if (phase === 'ended') {
    return (
      <div className="ux-call-ended">
        <div className="ux-call-phase ended" role="status" aria-live="polite">
          <span className="dot" aria-hidden />
          Call ended
        </div>
        <Avatar user={call.peer} size={110} ring />
        <b>{call.peer?.displayName || 'Call'}</b>
        <p>{endedText}</p>
        <p className="meta">
          {video ? 'Video' : 'Audio'} call
          {endDuration > 0 ? ` · ${fmtDur(endDuration)}` : ''}
          {endInfo?.byName && !iEnded ? ` · ended by ${endInfo.byName}` : ''}
        </p>
        <div className="acts">
          <button className="g" onClick={onClose}>Close</button>
          <button className="p" onClick={onRedial || onClose}>
            <Icon name={video ? 'video' : 'phone'} size={16} style={{ marginRight: 6, verticalAlign: '-3px' }} /> Call again
          </button>
        </div>
        <p className="note">Live translated captions were available during this call.</p>
      </div>
    );
  }

  /* ------------------------------- incoming ------------------------------ */
  if (phase === 'incoming') {
    return (
      <div className="ux-call-incoming">
        <div className="top">
          <span className="chip"><Icon name="lock" size={12} /> Encrypted in transit</span>
          <span className="chip">{video ? 'Video call' : 'Audio call'}</span>
        </div>

        <div className="core">
          <Avatar user={call.peer} size={132} ring />
          <b>{call.peer?.displayName || 'Unknown'}</b>
          <small>Incoming {video ? 'video' : 'audio'} call</small>
          <span className="chip" style={{ marginTop: 6 }}>
            <Icon name="translate" size={12} /> Speaks {peerLang.native} · you hear {langOf(user.language).native}
          </span>
        </div>

        <div className="acts">
          <button className="ux-call-big decline" onClick={decline} aria-label="Decline">
            <Icon name="phone" size={26} style={{ transform: 'rotate(135deg)' }} />
          </button>
          <button className="ux-call-big accept" onClick={accept} aria-label="Accept">
            <Icon name={video ? 'video' : 'phone'} size={26} />
          </button>
        </div>
        <p style={{ marginTop: 18, fontSize: 11.5, color: 'rgba(255,255,255,.45)' }}>
          Tap to answer — your camera and mic stay off until you do
        </p>
      </div>
    );
  }

  /* --------------------------- ringing / active -------------------------- */
  /* ---------------------------------------------------------------------------
     The other person's video
     ---------------------------------------------------------------------------
     "During a video call, the video is turned on, but the other person's video
     is not visible."

     ontrack fires the instant the peer connection negotiates — often while the
     stage is still on the ringing screen. The remote <video> is only mounted
     once the call is connecting/active, so at that moment remoteRef.current is
     null and the stream is attached to nothing. Audio kept working because the
     <audio> sink is always mounted; video stayed black forever.

     Two fixes: track whether an inbound video track actually exists, and
     re-attach the stream whenever the element mounts or the track appears.
     Both the state and the effect live at the top of the component with the
     other hooks \u2014 see the note there.
  ------------------------------------------------------------------------- */

  const peerAvatar = call.peer?.avatar;
  const lastCap = captions[captions.length - 1];
  /* The caption card is part of live translation, so it disappears with it.
     Before, the last line stayed pinned on screen after the toggle went off,
     which read as "translation is still running". */
  const capLine = liveOn ? (liveLine || (showCaptions ? lastCap : null)) : null;
  const capWho = capLine
    ? (capLine.mine ? 'You' : (call.peer?.displayName || 'They').split(' ')[0])
    : '';
  const capLang = capLine ? langOf(capLine.lang || 'en').code?.toUpperCase() : '';
  const capSrcLang = capLine ? langOf(capLine.srcLang || 'en').code?.toUpperCase() : '';
  /* The pair, not just the destination. "HI" alone never told you whether the
     line had actually been translated or simply passed through. */
  const capPair = capLine && capSrcLang && capLang && capSrcLang !== capLang
    ? `${capSrcLang} \u2192 ${capLang}`
    : capLang;

  /* While live captions are still warming up the badge stays an icon. Only a
     real state — listening, or a failure worth reading — earns a line of text,
     so the call status is the only thing competing for that strip. */
  const showLiveText = liveOn && ['listening', 'throttled', 'error', 'unsupported'].includes(liveStatus.state);
  /* Which engine is actually carrying the captions. The badge used to say
     "Live" no matter what, so a call where nothing was being transcribed looked
     identical to one where everything was. */
  const liveEngineLabel = liveStatus.engine === 'device' ? 'on-device'
    : liveStatus.engine === 'server' ? 'server'
    : liveStatus.engine ? String(liveStatus.engine).split(':')[0] : '';

  return (
    <div className={`ux-call ${minimized ? 'is-min' : ''}`}>
      <audio ref={remoteAudioRef} autoPlay playsInline className="cv-remote-audio" />

      {/* Minimised indicator. The minimise button used to hide the whole stage
          with nothing left behind, so there was no way to tell a call was still
          running — the report "no notification or indicator is displayed to
          show that the call is active". This bar is the in-app half of that
          fix; the Android foreground-service notification is the other half. */}
      {minimized && (
        <button
          type="button"
          className="ux-call-min"
          onClick={() => setMinimized(false)}
          aria-label="Return to call"
        >
          <Avatar user={call.peer} size={30} />
          <span className="ux-call-min-txt">
            <b>{call.peer?.displayName || 'Unknown'}</b>
            <em>{phase === 'active' ? fmtDur(seconds) : statusText}</em>
          </span>
          <span className="ux-call-min-live" aria-hidden>
            <i className={phase === 'active' ? 'on' : ''} />
          </span>
          <span className="ux-call-min-go">Return</span>
        </button>
      )}

      <div className="ux-call-media">
        {showRemoteVideo ? (
          /* muted on purpose: remoteAudioRef already plays this stream. An
             unmuted <video> on the same stream plays the voice twice, which
             sounds like an echo and is loud enough to trigger feedback. */
          <video
            ref={remoteRef}
            autoPlay
            playsInline
            muted
            onLoadedMetadata={(e) => { const p = e.currentTarget.play?.(); if (p?.catch) p.catch(() => {}); }}
          />
        ) : (
          <div className="ux-call-audio">
            <div className="orb" aria-hidden />
            <div className="who">
              <Avatar user={call.peer} size={128} ring />
              <b>{call.peer?.displayName || 'Unknown'}</b>
              {/* The header already states the phase, so this line only adds
                  what the header cannot: an animated "still ringing" cue and
                  the one case where a connected video call has no picture. */}
              {phase === 'ringing' && (
                <span className="cv-dots" aria-hidden><i /><i /><i /></span>
              )}
              {video && phase === 'active' && !remoteHasVideo && (
                <small className="cv-wait-video">their camera is off</small>
              )}
              {phase === 'active' && !video && <Waveform level={level} bars={30} active={!muted} />}
            </div>
          </div>
        )}
        {simulated && showRemoteVideo && (
          <div className="cv-sim-remote">
            {peerAvatar && <div className="cv-sim-photo" style={{ backgroundImage: `url(${peerAvatar})` }} />}
            <div className="cv-sim-veil" />
            <div className="cv-sim-tag">Preview · simulated peer</div>
          </div>
        )}
      </div>
      <div className="ux-call-shade" aria-hidden />

      {/* header */}
      <div className="ux-call-head">
        <button className="ux-call-rnd" onClick={() => setMinimized(true)} aria-label="Minimise call">
          <Icon name="back" size={18} style={{ transform: 'rotate(-90deg)' }} />
        </button>
        <div className="ux-call-id">
          <b>{call.peer?.displayName || 'Unknown'}</b>
          <span>
            {phase === 'active' ? (<><i />{statusText}</>) : statusText}
          </span>
        </div>
        <button className="ux-call-rnd" onClick={() => setPanel(p => p === 'options' ? null : 'options')} aria-label="Call options">
          <Icon name="users" size={18} />
        </button>
      </div>

      {/* The header carries the phase. There used to be a second pill pinned
          here at top:84px, which landed straight on top of the header's own
          status line and made the screen read "Ringing… Ringing…". */}

      {/* live translation badge — one compact toggle. When live is off it is
          just the icon, so it stops competing with the call status for the
          same strip of screen. */}
      <button
        type="button"
        className={`ux-call-live ${liveOn ? '' : 'off'}${showLiveText ? '' : ' icon-only'}`}
        onClick={toggleLive}
        aria-label={liveOn ? 'Turn live translation off' : 'Turn live translation on'}
        aria-pressed={liveOn}
        title={liveStatus.state === 'error'
          ? `Live captions could not start: ${liveReasonText(liveStatus.error, liveStatus.detail)}`
          : 'Toggle live translation'}
      >
        <Icon name="translate" size={14} />
        {showLiveText && (
          <span>
            {liveStatus.state === 'listening'
              ? `Live · ${peerLang.code?.toUpperCase()} → ${langOf(user.language).code?.toUpperCase()}${liveEngineLabel ? ` · ${liveEngineLabel}` : ''}`
              : liveStatus.state === 'throttled'
                ? `Live · pacing ${Math.max(1, Math.round((liveStatus.retryAfterMs || 0) / 1000))}s`
                : liveStatus.state === 'error'
                  ? (liveStatus.error === 'quota' ? 'Live busy · retrying' : 'Live unavailable')
                  : liveStatus.state === 'unsupported' ? 'Live unsupported' : 'Live starting…'}
          </span>
        )}
      </button>

      {/* A failed caption attempt used to be silent apart from the badge
          turning grey. Say what actually went wrong, once, in plain words. */}
      {liveStatus.state === 'error' && liveOn && (
        <div className="ux-call-live-note" role="status">
          {liveReasonText(liveStatus.error, liveStatus.detail)}
        </div>
      )}

      {/* self view. While the call is still ringing an empty "Camera off"
          box is just a grey rectangle parked over the top-right controls, so
          it only appears once there is a real preview to show. */}
      {(video || sharing || phase === 'ringing') && (phase === 'active' || phase === 'connecting') && (
        <div
          className="ux-call-self"
          style={pipPos.x || pipPos.y ? { left: pipPos.x, top: pipPos.y, right: 'auto' } : undefined}
          onPointerDown={onPipDown}
          onPointerMove={onPipMove}
          onPointerUp={onPipUp}
          onPointerCancel={onPipUp}
        >
          <video ref={localRef} autoPlay playsInline muted />
          {!camOn && !sharing && (
            <div className="off">
              <Icon name="camera" size={18} />
              <span>Camera off</span>
            </div>
          )}
        </div>
      )}

      {/* caption card */}
      {phase === 'active' && capLine && (
        <div className="ux-call-caps" onClick={() => setPanel(p => p === 'captions' ? null : 'captions')} role="status" aria-live="polite">
          <div className="lbl">
            <span className={`cap-dot ${liveStatus.state === 'listening' ? 'on' : ''}`} aria-hidden />
            {capWho} · {capPair}
            {capLine.provisional
              ? ' · listening…'
              : capLine.translated === false
                ? (capLine.unavailable ? ' · untranslated' : '')
                : ' · translated'}
          </div>
          <p>{capLine.text}</p>
          {capLine.source && capLine.source !== capLine.text && <div className="src">{capLine.source}</div>}
        </div>
      )}

      {/* reconnecting */}
      {reconnecting && (
        <div className="cv-reconnect" role="status">
          <span className="cv-reconnect-spin" aria-hidden />
          <div>
            <strong>Reconnecting…</strong>
            <span>Switching network route to keep the call alive</span>
          </div>
        </div>
      )}

      {!turnReady && phase !== 'active' && (
        <div className="ux-call-warn">
          <Icon name="warning" size={14} />
          <span>No TURN relay configured. Calls between mobile networks may fail — add <code>TURN_URL</code> on the server.</span>
        </div>
      )}

      {error && <div className="ux-call-err"><Icon name="warning" size={15} /> {error}</div>}

      {/* options / captions sheet */}
      {panel && (
        <div className="ux-call-sheet">
          <div className="hd">
            <Icon name={panel === 'captions' ? 'comment' : 'settings'} size={16} />
            <span style={{ flex: 1 }}>{panel === 'captions' ? 'Live captions' : 'Call options'}</span>
            <button className="ux-call-rnd" style={{ width: 32, height: 32 }} onClick={() => setPanel(null)} aria-label="Close"><Icon name="close" size={15} /></button>
          </div>
          {panel === 'options' ? (
            <div className="bd">
              <div className="ux-call-cap" style={{ cursor: 'default' }}>
                <span className="tx"><b style={{ fontSize: 14 }}>Live translation</b><em>Captions of what they say, translated into your language.</em></span>
                <button className={`ux-tgl ${liveOn ? 'on' : ''}`} onClick={toggleLive} aria-label="Live translation"><i /></button>
              </div>
              <div className="ux-call-cap" style={{ cursor: 'default' }}>
                <span className="tx"><b style={{ fontSize: 14 }}>Speak translations aloud</b><em>Reads the translated line out loud.</em></span>
                <button className={`ux-tgl ${autoSpeak ? 'on' : ''}`} onClick={() => setAutoSpeak(v => !v)} aria-label="Speak translations"><i /></button>
              </div>
              <button className="ux-call-cap" onClick={() => setPanel('captions')}>
                <span className="tx"><b style={{ fontSize: 14 }}>Caption history</b><em>{captions.length} lines this call</em></span>
                <Icon name="arrow" size={16} />
              </button>
              {video && (
                <button className="ux-call-cap" onClick={flipCamera}>
                  <span className="tx"><b style={{ fontSize: 14 }}>Flip camera</b><em>Switch between front and back</em></span>
                  <Icon name="refresh" size={16} />
                </button>
              )}
              <button
                className="ux-call-cap"
                onClick={async () => {
                  const link = `${location.origin}/#/calls`;
                  try {
                    if (navigator.share) await navigator.share({ title: 'AZOLVE CHAT call', text: `Call ${call.peer?.displayName || ''} on AZOLVE CHAT`, url: link });
                    else { await navigator.clipboard.writeText(link); }
                  } catch { /* user dismissed */ }
                }}
              >
                <span className="tx"><b style={{ fontSize: 14 }}>Share call link</b><em>Invite someone else to AZOLVE CHAT</em></span>
                <Icon name="share" size={16} />
              </button>
            </div>
          ) : (
            <>
              <div className="bd">
                {captions.length === 0 && <p className="cv-cap-empty" style={{ padding: 8 }}>Speak normally — every sentence appears here in the other person's language, and theirs in yours.</p>}
                {captions.map((c, i) => {
                  const cid = `cap-${i}-${c.lang}`;
                  const live = sp.isPlaying(cid);
                  return (
                    <button key={i} className="ux-call-cap" onClick={() => sp.toggle({ text: c.text, lang: c.lang || 'en', id: cid })}>
                      <span className="lc">{langOf(c.lang || 'en').code?.toUpperCase()}</span>
                      <span className="tx">
                        {c.text}
                        {c.source && c.source !== c.text && <em>{c.source}</em>}
                      </span>
                      <span style={{ flex: 'none', color: live ? 'var(--ux-amber)' : 'rgba(255,255,255,.45)' }}>
                        {live ? <SpeakingBars small /> : <Icon name="volume" size={13} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <form className="ux-call-capform" onSubmit={e => { e.preventDefault(); sendCaption(); }}>
                <input value={captionDraft} onChange={e => setCaptionDraft(e.target.value)} placeholder="Type a caption — auto-translated…" />
                <button type="submit" aria-label="Send caption"><Icon name="send" size={15} /></button>
              </form>
            </>
          )}
        </div>
      )}

      {/* dock */}
      <div className={`ux-call-dock${video ? ' many' : ''}`}>
        <button className={`ux-call-btn ${muted ? 'on' : ''}`} onClick={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'} aria-pressed={muted}>
          <Icon name={muted ? 'mute' : 'mic'} size={22} />
        </button>
        <button className={`ux-call-btn ${!camOn ? 'on' : ''}`} onClick={toggleCam} aria-label={camOn ? 'Turn camera off' : 'Turn camera on'} aria-pressed={!camOn}>
          <Icon name="video" size={22} />
        </button>
        {video && (
          <button className="ux-call-btn" onClick={flipCamera} aria-label="Switch camera">
            <Icon name="refresh" size={22} />
          </button>
        )}
        <button className={`ux-call-btn ${sharing ? 'on' : ''}`} onClick={toggleShare} aria-label={sharing ? 'Stop sharing screen' : 'Share screen'} aria-pressed={sharing}>
          <Icon name="screen" size={22} />
        </button>
        <button className={`ux-call-btn ${speaker ? 'on' : ''}`} onClick={toggleSpeaker} aria-label={speaker ? 'Speaker on' : 'Earpiece'} aria-pressed={speaker}>
          <Icon name="volume" size={22} />
        </button>
        <button className="ux-call-btn end" onClick={hangup} aria-label="End call">
          <Icon name="phone" size={22} style={{ transform: 'rotate(135deg)' }} />
        </button>
      </div>

      {/* Connection detail for a live call only. The ringing countdown that
          used to live here duplicated the header and the pill. */}
      {phase === 'active' && (
        <p className="ux-call-note">
          {`${fmtDur(seconds)} · ${turnReady ? 'peer-to-peer media' : 'direct connection'}${peerMuted ? ' · they are muted' : ''}`}
        </p>
      )}
    </div>
  );
}

/* Mount the call surface at the document root so no ancestor transform,
   filter or overflow can trap the full-screen overlay. */
export default function CallStage(props) {
  if (typeof document === 'undefined') return null;
  return createPortal(<CallStageInner {...props} />, document.body);
}
