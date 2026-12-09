/* ============================================================================
   AZOLVE LIVE CAPTIONS — speech in, translated text out, during a call.
   ----------------------------------------------------------------------------
   Two real engines, and the choice is made at runtime *and re-made if it fails*:

   1. On-device recognition (Web Speech API). Zero latency, no upload — but it
      is only genuinely usable where a speech service exists. Chrome on desktop
      has one; Android WebView, in-app browsers and many mobile builds expose
      the constructor and then fail silently with `network` / `not-allowed`, or
      never fire a single result. Choosing it and hoping is what made captions
      look broken.

   2. Server transcription. The mic stream is sliced every couple of seconds,
      decoded to 16 kHz mono WAV in the page, and posted to
      /api/calls/live/listen where Gemini (or Whisper) transcribes it and the
      translation chain renders it in the listener's language. This is the path
      that works inside the Android/iOS app shells.

   So the engine is now a supervisor: it starts on-device, and if that engine
   errors *or stays silent for a few seconds while the mic is open*, it tears it
   down and switches to the server engine mid-call without dropping the call.
   `onStatus` always reports which engine is actually carrying the captions, so
   the UI never claims to be listening when it is not.

   Nothing here invents a transcript: if neither engine works the status says
   `unsupported`, and the caption bar stays empty.
   ========================================================================== */
import { api } from './api.js';

const LANG_TAG = {
  en: 'en-US', hi: 'hi-IN', ar: 'ar-SA', gu: 'gu-IN', es: 'es-ES', fr: 'fr-FR',
  de: 'de-DE', zh: 'zh-CN', ja: 'ja-JP', ko: 'ko-KR', pt: 'pt-BR', ru: 'ru-RU',
  it: 'it-IT', tr: 'tr-TR', id: 'id-ID', bn: 'bn-IN', mr: 'mr-IN', ta: 'ta-IN',
  te: 'te-IN', ur: 'ur-PK', nl: 'nl-NL', pl: 'pl-PL', vi: 'vi-VN', th: 'th-TH',
  he: 'he-IL', fa: 'fa-IR', sw: 'sw-KE',
};

export const tagFor = lang => LANG_TAG[lang] || lang || 'en-US';

const log = (...a) => { try { console.debug('[live-caption]', ...a); } catch { /* no console */ } };

const Recognition = () =>
  (typeof window !== 'undefined' && (window.SpeechRecognition || window.webkitSpeechRecognition)) || null;

export const deviceRecognitionSupported = () => !!Recognition();
export const recorderSupported = () =>
  typeof window !== 'undefined' && !!(window.MediaRecorder && (window.AudioContext || window.webkitAudioContext));

/* --------------------------- WAV encoding -------------------------------- */
function encodeWav(samples, rate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);          // PCM
  view.setUint16(22, 1, true);          // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);   // byte rate
  view.setUint16(32, 2, true);          // block align
  view.setUint16(34, 16, true);         // bits per sample
  str(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++, off += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** Decode whatever MediaRecorder produced and re-encode as 16 kHz mono WAV. */
async function toWav16k(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const src = decoded.getChannelData(0);
    const targetRate = 16000;
    const ratio = decoded.sampleRate / targetRate;
    const len = Math.max(1, Math.floor(src.length / ratio));
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) out[i] = src[Math.floor(i * ratio)] || 0;
    return encodeWav(out, targetRate);
  } finally {
    try { ctx.close(); } catch { /* already closed */ }
  }
}

/** Extension for a recorded blob, so the server and Gemini see the real type. */
function extFor(type = '') {
  if (type.includes('webm')) return 'webm';
  if (type.includes('ogg')) return 'ogg';
  if (type.includes('mp4') || type.includes('m4a')) return 'm4a';
  if (type.includes('mpeg')) return 'mp3';
  return 'wav';
}

/* --------------------------- engine 1: device ----------------------------- */
function deviceEngine({ lang, onSegment, onStatus }) {
  const Rec = Recognition();
  let rec = null;
  let stopped = false;
  let restartTimer = null;
  let paused = false;

  const build = () => {
    const r = new Rec();
    r.lang = tagFor(lang);
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;

    r.onstart = () => onStatus?.({ state: 'listening', engine: 'device' });

    r.onresult = (ev) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const text = (res[0]?.transcript || '').trim();
        if (!text) continue;
        onSegment?.({ source: text, final: res.isFinal, engine: 'device' });
      }
    };

    r.onerror = (e) => {
      /* 'no-speech' / 'aborted' are routine in a call. Everything else — and
         especially 'network' and 'not-allowed', which is what a WebView without
         a speech service returns — means this engine cannot carry the call. */
      if (!['no-speech', 'aborted', 'interrupted'].includes(e.error)) {
        log('device engine failed:', e.error);
        onStatus?.({ state: 'error', engine: 'device', error: e.error });
      }
    };

    r.onend = () => {
      if (stopped || paused) return;
      // Chrome ends the stream on silence; keep listening for the whole call.
      restartTimer = setTimeout(() => {
        if (stopped || paused) return;
        try { r.start(); } catch { /* already starting */ }
      }, 350);
    };
    return r;
  };

  try {
    rec = build();
    rec.start();
  } catch (e) {
    onStatus?.({ state: 'error', engine: 'device', error: String(e?.message || e) });
  }

  return {
    kind: 'device',
    pause() { paused = true; try { rec?.stop(); } catch { /* not running */ } },
    resume() {
      if (stopped) return;
      paused = false;
      clearTimeout(restartTimer);
      try { rec = build(); rec.start(); } catch { /* engine refuses; stays paused */ }
    },
    stop() {
      stopped = true;
      clearTimeout(restartTimer);
      try { rec?.stop(); } catch { /* not running */ }
      rec = null;
    },
  };
}

/* --------------------------- engine 2: server ----------------------------- */
function serverEngine({ stream, lang, targetLang, onSegment, onStatus, sliceStart, source = 'mic' }) {
  let stopped = false;
  let paused = false;
  let recorder = null;
  let recStream = stream;
  let micFallback = null;
  let queue = Promise.resolve();
  let inFlight = 0;
  let sliceTimer = null;

  /* How much audio one request carries, and the earliest time the next request
     may leave. Both adapt: a deployment with only the Gemini free tier can
     afford three requests a minute, so three-second slices meant the second
     sentence of the call was already rejected and the caption bar never
     recovered. Widening the slice to the provider's real budget turns "nothing
     ever arrives" into "a caption every twenty seconds". */
  let sliceMs = 3000;
  let nextSendAt = 0;
  const SLICE_MIN = 3000;
  const SLICE_MAX = 12000;

  /* Start at the provider's real budget instead of discovering it by being
     rejected. `/calls/live/status` publishes `minGapMs`; without it the first
     slice was always 3 s even on a deployment that can only afford one request
     every 21 s, so the opening sentence of every call was thrown away. */
  if (Number(sliceStart) > 0) {
    sliceMs = Math.max(SLICE_MIN, Math.min(SLICE_MAX, Math.round(Number(sliceStart))));
  }

  const mime = (() => {
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    for (const m of candidates) {
      try { if (window.MediaRecorder.isTypeSupported?.(m)) return m; } catch { /* keep trying */ }
    }
    return '';
  })();

  const send = async (blob) => {
    if (inFlight > 2) return; // never let a slow provider build a backlog
    /* The server told us when it can afford another request. Sending early just
       burns a 429 and makes the provider's backoff longer, so the slice is
       dropped instead — the next one already covers the audio. */
    if (Date.now() < nextSendAt) return;
    inFlight++;
    try {
      /* Decoding is the fragile step on mobile WebViews. If it fails we still
         upload the original recording — the server accepts any audio type and
         Gemini reads webm/opus directly, so a decode failure must not silently
         eat the sentence. */
      let file;
      try {
        file = await toWav16k(blob);
        if (file.size < 3000) return; // ~0.1s of audio: nothing to transcribe
      } catch (e) {
        log('wav decode failed, uploading raw slice', e?.message || e);
        file = blob;
        if (!file.size) return;
      }
      const fd = new FormData();
      fd.append('audio', file, `slice.${extFor(file.type || blob.type)}`);
      fd.append('targetLang', targetLang);
      fd.append('sourceLang', lang);
      const out = await api('/calls/live/listen', { method: 'POST', body: fd });
      if (out?.ok && (out.source || out.translated)) {
        /* A success resets the budget: the next slice may leave as soon as this
           one is done, so captions stay as live as the provider allows. */
        nextSendAt = Date.now() + sliceMs;
        onSegment?.({
          source: out.source || '',
          translated: out.translated || out.source || '',
          srcLang: out.srcLang || lang,
          final: true,
          engine: out.engine,
        });
      } else if (out && !out.ok) {
        const wait = Number(out.retryAfterMs) || 0;
        if (out.reason === 'throttled' || out.reason === 'quota') {
          /* Not a failure — a scheduling answer. Slow down to the provider's
             real budget and keep the call's captions alive. */
          if (wait > 0) {
            nextSendAt = Date.now() + wait;
            sliceMs = Math.max(SLICE_MIN, Math.min(SLICE_MAX, Math.round(wait * 0.6)));
          }
          onStatus?.({ state: 'throttled', engine: 'server', retryAfterMs: wait || sliceMs, error: out.reason });
        } else if (out.reason && out.reason !== 'empty-audio' && out.reason !== 'no-speech') {
          onStatus?.({ state: 'error', engine: 'server', error: out.reason, detail: out.detail });
        }
      }
    } catch (e) {
      onStatus?.({ state: 'error', engine: 'server', error: String(e?.message || e) });
    } finally {
      inFlight--;
    }
  };

  /* The call's mic stream is not always recordable as-is: a track can be
     ended (device switch, retry after a failed getUserMedia, a previous
     teardown) and MediaRecorder.start() then throws "There was an error
     starting the MediaRecorder." with no other detail. So: keep only live
     tracks, fall back to a freshly acquired mic, and try progressively
     simpler recorder options before giving up. */
  const liveAudio = (s) => (s?.getAudioTracks?.() || []).filter(t => t.readyState === 'live');

  const tryStart = (s, opts) => {
    let r;
    try { r = opts ? new MediaRecorder(s, opts) : new MediaRecorder(s); }
    catch (e) { return { err: 'ctor:' + (e?.message || e) }; }
    try { r.start(); return { rec: r }; }
    catch (e) { try { r.stop(); } catch { /* never started */ } return { err: 'start:' + (e?.message || e) }; }
  };

  const openRecorder = async () => {
    const attempts = [];
    let s = recStream;
    let tracks = liveAudio(s);
    if (!tracks.length && source === 'mic') {
      /* Only the microphone path may re-acquire the microphone. Doing it for
         the remote path would silently caption our own voice and label it as
         the other person — the exact confusion this release removes. */
      log('call stream has no live audio track — re-acquiring the microphone');
      try {
        micFallback = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
        s = micFallback;
        tracks = liveAudio(s);
      } catch (e) { attempts.push('getUserMedia:' + (e?.name || e?.message || e)); }
    }
    if (tracks.length) {
      /* Always rebuild from the audio tracks alone. A remote WebRTC stream also
         carries video, and handing it to MediaRecorder whole makes it encode
         the video too — a silent CPU and bandwidth tax on every slice, and on
         some devices the recorder refuses the stream outright. */
      s = new MediaStream(tracks);
      const optsList = [
        mime ? { mimeType: mime, audioBitsPerSecond: 32000 } : { audioBitsPerSecond: 32000 },
        mime ? { mimeType: mime } : null,
        null,
      ];
      for (const opts of optsList) {
        const r = tryStart(s, opts);
        if (r.rec) { log('recorder started', opts ? JSON.stringify(opts) : 'defaults', 'liveTracks=' + tracks.length); return r.rec; }
        attempts.push(r.err);
      }
    }
    log('could not start MediaRecorder:', attempts.join(' | ') || 'no audio track');
    onStatus?.({ state: 'error', engine: 'server', error: attempts.join(' | ') || 'no-audio-track' });
    return null;
  };

  const startSlice = async () => {
    if (stopped || paused) return;
    const rec = await openRecorder();
    if (!rec || stopped || paused) { try { rec?.stop(); } catch { /* not running */ } return; }
    recorder = rec;
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    recorder.onstop = () => {
      clearTimeout(sliceTimer);
      if (chunks.length) {
        const blob = new Blob(chunks, { type: mime || 'audio/webm' });
        queue = queue.then(() => send(blob)).catch(() => {});
      }
      startSlice();
    };
    onStatus?.({ state: 'listening', engine: 'server' });
    /* Slice length follows the provider's budget: 3 s where a fast Whisper
       endpoint is configured, up to 12 s when the deployment can only afford a
       handful of requests a minute. */
    sliceTimer = setTimeout(() => {
      try { if (recorder?.state === 'recording') recorder.stop(); } catch { /* already stopped */ }
    }, sliceMs);
  };

  startSlice();

  return {
    kind: 'server',
    pause() {
      paused = true;
      clearTimeout(sliceTimer);
      try { if (recorder?.state === 'recording') recorder.stop(); } catch { /* already stopped */ }
    },
    resume() { if (!stopped) { paused = false; startSlice(); } },
    stop() {
      stopped = true;
      clearTimeout(sliceTimer);
      try { if (recorder?.state === 'recording') recorder.stop(); } catch { /* already stopped */ }
      recorder = null;
      try { micFallback?.getTracks().forEach(t => t.stop()); } catch { /* already gone */ }
      micFallback = null;
    },
  };
}

/**
 * Start live captions, with automatic device → server failover.
 *
 * @param {object} o
 * @param {MediaStream} [o.stream]  mic stream (needed for the server engine)
 * @param {string} o.lang           speaker's own language
 * @param {string} o.targetLang     listener's language
 * @param {function} o.onSegment    ({source, translated, final, engine})
 * @param {function} [o.onStatus]   ({state, engine, error})
 * @param {boolean} [o.preferServer] skip on-device recognition entirely
 * @param {number} [o.silenceMs]    how long on-device may stay silent before failover
 */
export function startLiveCaption({
  stream, lang = 'en', targetLang = 'en', onSegment, onStatus, preferServer = false, silenceMs = 4000,
  source = 'mic', sliceStart = 0,
}) {
  const canServer = !!stream && recorderSupported();
  /* The on-device engine is tried first everywhere, including inside the
     Android shell. It costs nothing and needs no server, and the server path
     depends on a paid speech provider whose quota can run out — which is
     exactly what happened. If the device engine cannot run (a WebView with no
     speech service reports 'not-allowed' or 'network'), the watchdog below
     switches to the server. */
  const canDevice = deviceRecognitionSupported() && !preferServer;

  let current = null;
  let stopped = false;
  let paused = false;
  let heard = false;          // did the on-device engine ever produce a word?
  let watchdog = null;
  let serverFailures = 0;
  let backoffUntil = 0;

  const clearWatchdog = () => { clearTimeout(watchdog); watchdog = null; };

  const armWatchdog = () => {
    clearWatchdog();
    if (stopped || paused || !canServer || current?.kind === 'server') return;
    watchdog = setTimeout(() => {
      if (stopped || paused || heard) return;
      log('on-device recognition stayed silent — switching to server transcription');
      startServer('device-silent');
    }, silenceMs);
  };

  function startServer(reason) {
    if (stopped || !canServer || current?.kind === 'server') return;
    /* After repeated provider failures, stop hammering it every four seconds.
       A quota error is not going to clear because we asked again; backing off
       keeps the call usable and the battery intact. */
    if (Date.now() < backoffUntil) return;
    clearWatchdog();
    try { current?.stop?.(); } catch { /* already gone */ }
    log('server transcription engine starting:', reason, 'source=' + source);
    current = serverEngine({
      stream, lang, targetLang, source, sliceStart,
      onSegment: seg => { heard = true; serverFailures = 0; onSegment?.(seg); },
      onStatus: st => {
        onStatus?.({ ...st, reason, source });
        if (st.state !== 'error') return;
        serverFailures += 1;
        backoffUntil = Date.now() + Math.min(60000, 4000 * 2 ** Math.min(serverFailures, 4));
        /* The server cannot transcribe right now. If this device can, go back
           to it rather than leaving the user with a dead feature. Never for the
           remote path: the device engine can only hear the microphone. */
        if (canDevice && source === 'mic') {
          log('server transcription failed, falling back to the device engine:', st.error);
          try { current?.stop?.(); } catch { /* noop */ }
          current = deviceEngine({
            lang,
            onSegment: seg => { heard = true; onSegment?.(seg); },
            onStatus: s2 => onStatus?.({ ...s2, fallback: true }),
          });
          armWatchdog();
        }
      },
    });
  }

  /* The remote path always uses the server: the Web Speech API has no way to
     accept a MediaStream, it only ever listens to the default microphone. */
  if (source === 'remote') {
    if (canServer) startServer('remote-audio');
    else onStatus?.({ state: 'unsupported', engine: 'none', source });
  } else if (canDevice) {
    log('on-device recognition available; starting there first');
    current = deviceEngine({
      lang,
      onSegment: seg => { heard = true; clearWatchdog(); onSegment?.(seg); },
      onStatus: st => {
        onStatus?.(st);
        /* A device engine that reports an error is not coming back. Switch. */
        if (st.state === 'error' && canServer) startServer(st.error || 'device-error');
      },
    });
    armWatchdog();
  } else if (canServer) {
    startServer('no-device-engine');
  } else {
    log('no caption engine available');
    onStatus?.({ state: 'unsupported', engine: 'none', source });
  }

  return {
    kind: 'auto',
    source,
    get engine() { return current?.kind || 'none'; },
    pause() { paused = true; clearWatchdog(); try { current?.pause?.(); } catch { /* noop */ } },
    resume() {
      if (stopped) return;
      paused = false;
      try { current?.resume?.(); } catch { /* noop */ }
      armWatchdog();
    },
    stop() {
      stopped = true;
      clearWatchdog();
      try { current?.stop?.(); } catch { /* noop */ }
      current = null;
    },
  };
}

/* ---------------------------------------------------------------------------
   How much audio the provider can afford per request.
   ---------------------------------------------------------------------------
   The server knows its own rate limit; the client used to have no way to ask.
   One call at the start of a conversation is enough, and it means the very
   first slice is already the right length instead of being rejected.
--------------------------------------------------------------------------- */
let budgetCache = { at: 0, value: null };

export async function fetchSpeechBudget({ maxAgeMs = 60000 } = {}) {
  if (budgetCache.value && Date.now() - budgetCache.at < maxAgeMs) return budgetCache.value;
  try {
    const out = await api('/calls/live/status');
    const value = {
      engine: out?.speechEngine || null,
      canTranscribe: !!out?.canTranscribe,
      minGapMs: Number(out?.minGapMs) || 0,
      providers: Array.isArray(out?.providers) ? out.providers : [],
    };
    budgetCache = { at: Date.now(), value };
    return value;
  } catch {
    return { engine: null, canTranscribe: false, minGapMs: 0, providers: [] };
  }
}

/** Translate a transcript that the device already recognised. */
export async function translateSegment(text, from, to) {
  return api('/calls/live/translate', { method: 'POST', body: { text, from, to } });
}
