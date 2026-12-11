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

   2. Server transcription. The call audio is cut at natural pauses, decoded to
      16 kHz mono WAV in the page, and posted to /api/calls/live/listen where
      Whisper transcribes it and the translation chain renders it in the
      listener's language. This is the path that works inside the app shells.

   `onStatus` always reports which engine is actually carrying the captions, so
   the UI never claims to be listening when it is not.

   Nothing here invents a transcript: if neither engine works the status says
   `unsupported`, and the caption bar stays empty.

   ---------------------------------------------------------------------------
   WHY THIS FILE CHANGED (v1.1.35)

   Reported: "live translation is delayed too much and accuracy is not good."

   The old slicer cut on a fixed 3-second timer. That is wrong in three
   directions at once, and all three were audible:

     * **It cut mid-word.** Every slice began and ended in the middle of a
       syllable, so Whisper had to guess at both edges. Cutting on silence
       instead means the recorder restart lands in a gap, where nothing is lost.
     * **It uploaded silence.** Dead air went to the provider exactly like
       speech did, and Whisper's response to silence is to invent a sentence.
       A slice now has to contain actual speech before it is sent.
     * **It threw audio away.** When the provider was still inside its rate
       limit the slice was dropped with `return`, so those words never existed.
       Now the recorder simply keeps running until the provider is ready.

   Two smaller ones: the resampler picked every 1.38th sample with no anti-alias
   filter, which folds noise back into the speech band, and it asked for 32 kbps
   opus. It now resamples through an OfflineAudioContext (proper filtering) and
   records at 64 kbps.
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

const TARGET_RATE = 16000;

/**
 * Decode whatever MediaRecorder produced and re-encode as 16 kHz mono WAV.
 *
 * The resample goes through an OfflineAudioContext, which applies a proper
 * anti-alias filter. The old version picked every `sampleRate/16000`-th sample
 * with no filtering, so everything above 8 kHz folded back down into the speech
 * band as aliasing — audible to a human as a slight harshness, and measurable
 * as a worse transcript.
 */
async function toWav16k(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const arrayBuf = await blob.arrayBuffer();

  /* Preferred path: render the decoded buffer into a 16 kHz mono context. */
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (Offline) {
    let probe = null;
    try {
      probe = new Ctx();
      const decoded = await probe.decodeAudioData(arrayBuf.slice(0));
      const frames = Math.max(1, Math.ceil(decoded.duration * TARGET_RATE));
      const off = new Offline(1, frames, TARGET_RATE);
      const src = off.createBufferSource();
      src.buffer = decoded;
      src.connect(off.destination);
      src.start();
      const rendered = await off.startRendering();
      return encodeWav(rendered.getChannelData(0), TARGET_RATE);
    } catch (e) {
      log('offline resample failed, falling back', e?.message || e);
    } finally {
      try { probe?.close(); } catch { /* already closed */ }
    }
  }

  /* Fallback: decode and band-limit by hand. Still better than raw decimation,
     because the moving average acts as a crude low-pass before the pick. */
  const ctx = new Ctx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
    const src = decoded.getChannelData(0);
    const ratio = decoded.sampleRate / TARGET_RATE;
    const len = Math.max(1, Math.floor(src.length / ratio));
    const out = new Float32Array(len);
    const win = Math.max(1, Math.floor(ratio));
    for (let i = 0; i < len; i++) {
      const start = Math.floor(i * ratio);
      let sum = 0;
      let n = 0;
      for (let k = 0; k < win && start + k < src.length; k++) { sum += src[start + k]; n += 1; }
      out[i] = n ? sum / n : 0;
    }
    return encodeWav(out, TARGET_RATE);
  } finally {
    try { ctx.close(); } catch { /* already closed */ }
  }
}

/** Extension for a recorded blob, so the server sees the real type. */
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

/* --------------------------- voice activity ------------------------------- */
/* A tiny energy detector. It is deliberately not a neural VAD: this has to run
   on a phone, inside a call, alongside the encoder, and a rolling RMS is
   accurate enough to answer the only question that matters — is anyone talking
   right now? The noise floor is measured at start and then tracked, so a fan or
   a car engine raises the bar instead of holding it open. */
const VAD = {
  POLL_MS: 100,
  /* Absolute floor. Below this, nothing is speech no matter how quiet the room. */
  MIN_RMS: 0.0045,
  /* How far above the tracked noise floor counts as speech. */
  OVER_FLOOR: 2.6,
  /* Silence that ends an utterance. Long enough to survive a natural pause
     between clauses, short enough to feel live. */
  HANG_MS: 380,
  /* Speech needed before a slice is worth sending. */
  MIN_SPEECH_MS: 420,
  /* Hard cap so a monologue still produces captions. */
  MAX_SLICE_MS: 9000,
  /* Dead air that is trimmed rather than uploaded. This is a memory bound, not
     a caption trigger: a slice with no speech is never sent either way. It was
     1.4 s, which restarted the recorder every 1.4 s for as long as the line was
     quiet — over 400 times in a ten-minute call, and it risked clipping the
     first word of anyone who started speaking right on the boundary. Three
     seconds bounds the waste without the churn. */
  IDLE_TRIM_MS: 3000,
};

function makeVad(stream, ctx) {
  const tracks = (stream?.getAudioTracks?.() || []).filter(t => t.readyState === 'live');
  if (!tracks.length) return null;
  let source = null;
  let analyser = null;
  try {
    source = ctx.createMediaStreamSource(new MediaStream(tracks));
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.15;
    source.connect(analyser);
  } catch (e) {
    log('vad could not attach', e?.message || e);
    return null;
  }
  const buf = new Float32Array(analyser.fftSize);
  let floor = 0.002;
  let calibrated = 0;

  return {
    /** Current RMS level, 0..1. */
    level() {
      try {
        analyser.getFloatTimeDomainData(buf);
      } catch { return 0; }
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      return Math.sqrt(sum / buf.length);
    },
    /** True when the current level counts as speech. */
    speaking(level) {
      /* Calibrate the floor from the first second, then track it slowly upward
         and quickly downward so it follows the room without eating speech. */
      if (calibrated < 10) {
        floor = Math.max(0.0015, Math.min(floor === 0.002 ? level : floor, level) * 0.5 + floor * 0.5);
        calibrated += 1;
      } else if (level < floor) {
        floor = floor * 0.85 + level * 0.15;
      } else {
        floor = floor * 0.995 + level * 0.005;
      }
      const threshold = Math.max(VAD.MIN_RMS, floor * VAD.OVER_FLOOR);
      return level >= threshold;
    },
    get floor() { return floor; },
    close() {
      try { source?.disconnect(); } catch { /* already gone */ }
      try { analyser?.disconnect(); } catch { /* already gone */ }
    },
  };
}

/* --------------------------- engine 2: server ----------------------------- */
/**
 * A FIFO of captured audio slices with a single ordered worker.
 *
 * Exported so the "no spoken sentence is ever discarded" rule can be tested
 * directly, with a fake slow upload, instead of only by reading the source.
 * The bound exists for memory: if the provider falls more than `maxPending`
 * slices behind, the oldest audio is dropped so captions stay near the speaker
 * rather than replaying a minute-old conversation. Everything below the bound
 * is delivered, in order, no matter how slow `upload` is.
 */
export function makeSliceQueue({ upload, isStopped = () => false, maxPending = 8, onOverflow } = {}) {
  const pending = [];
  let draining = false;

  const drain = async () => {
    if (draining || isStopped()) return;
    draining = true;
    try {
      while (!isStopped() && pending.length) {
        const item = pending.shift();
        try { await upload(item); } catch { /* upload reports its own errors */ }
      }
    } finally {
      draining = false;
    }
  };

  return {
    push(item) {
      if (isStopped() || !item) return;
      if (typeof item.size === 'number' && !item.size) return;
      pending.push(item);
      while (pending.length > maxPending) {
        pending.shift();
        onOverflow?.(maxPending);
      }
      drain();
    },
    clear() { pending.length = 0; },
    get size() { return pending.length; },
    get busy() { return draining; },
  };
}

function serverEngine({ stream, lang, targetLang, onSegment, onStatus, sliceStart, source = 'mic' }) {
  let stopped = false;
  let paused = false;
  let recorder = null;
  let recStream = stream;
  let micFallback = null;
  let sliceTimer = null;
  let vadTimer = null;
  let audioCtx = null;
  let vad = null;

  /* Recent source lines. Sent with each slice so Whisper keeps spelling and
     terminology consistent and the translator keeps pronouns straight. */
  const recent = [];
  let lastSource = '';

  /* How much audio one request carries, and the earliest time the next request
     may leave. A deployment with only the Gemini free tier can afford three
     requests a minute, so the client has to widen to match or it just collects
     429s. */
  let sliceMs = 3000;
  let nextSendAt = 0;
  const SLICE_MIN = 3000;
  const SLICE_MAX = 12000;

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

  /* Strip a leading overlap with the previous line. Whisper sometimes restarts
     mid-sentence when slices touch, and the same words must not appear twice. */
  const dedupe = (text) => {
    const t = String(text || '').trim();
    const prev = String(lastSource || '').trim();
    if (!t || !prev) return t;
    const tw = t.split(/\s+/);
    const pw = prev.split(/\s+/);
    for (let n = Math.min(6, tw.length, pw.length); n >= 3; n -= 1) {
      if (tw.slice(0, n).join(' ').toLowerCase() === pw.slice(-n).join(' ').toLowerCase()) {
        return tw.slice(n).join(' ').trim();
      }
    }
    return t;
  };

  const upload = async (blob) => {
    try {
      /* Decoding is the fragile step on mobile WebViews. If it fails we still
         upload the original recording — the server accepts any audio type — so
         a decode failure must not silently eat the sentence. */
      let file;
      try {
        file = await toWav16k(blob);
        if (file.size < 3000) return; // ~0.1 s of audio: nothing to transcribe
      } catch (e) {
        log('wav decode failed, uploading raw slice', e?.message || e);
        file = blob;
        if (!file.size) return;
      }
      const fd = new FormData();
      fd.append('audio', file, `slice.${extFor(file.type || blob.type)}`);
      fd.append('targetLang', targetLang);
      fd.append('sourceLang', lang);
      if (recent.length) fd.append('context', JSON.stringify(recent.slice(-3)));

      const out = await api('/calls/live/listen', { method: 'POST', body: fd });

      if (out?.ok && (out.source || out.translated)) {
        const cleaned = dedupe(out.source || '');
        const translated = String(out.translated || '').trim();
        if (cleaned || translated) {
          lastSource = cleaned || out.source || '';
          recent.push(lastSource);
          if (recent.length > 3) recent.shift();
          nextSendAt = Date.now() + Math.min(sliceMs, 1500);
          onSegment?.({
            source: cleaned || out.source || '',
            translated: translated || cleaned || out.source || '',
            srcLang: out.srcLang || lang,
            translatedByProvider: out.translatedByProvider,
            final: true,
            engine: out.engine,
          });
        }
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
        } else if (out.reason === 'no-speech') {
          /* The server heard nothing worth captioning. That is a normal outcome
             on a quiet call, not an error, and it must not raise a banner. */
          onStatus?.({ state: 'listening', engine: 'server' });
        } else if (out.reason && out.reason !== 'empty-audio') {
          onStatus?.({ state: 'error', engine: 'server', error: out.reason, detail: out.detail });
        }
      }
    } catch (e) {
      onStatus?.({ state: 'error', engine: 'server', error: String(e?.message || e) });
    }
  };

  /* Captured audio is never thrown away. v1.1.35 opened the send path with
     `if (inFlight >= 2) return;`, which silently deleted a slice whenever two
     requests were already out. The VAD cuts a slice roughly every one to two
     seconds of speech while a round trip takes 0.7-2 s, so the third sentence of
     any burst vanished without a trace — exactly the "not every sentence gets
     translated" report. Slices now join a FIFO and drain in order. */
  const queue = makeSliceQueue({
    upload,
    isStopped: () => stopped,
    onOverflow: (n) => {
      log('caption backlog over ' + n + ' slices — dropped the oldest');
      onStatus?.({ state: 'throttled', engine: 'server', retryAfterMs: sliceMs, error: 'backlog' });
    },
  });
  const send = (blob) => queue.push(blob);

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
        mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : { audioBitsPerSecond: 64000 },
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

  /* Attach the analyser once, to whichever stream we ended up recording. */
  const ensureVad = (s) => {
    if (vad) return vad;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') { try { audioCtx.resume(); } catch { /* noop */ } }
      vad = makeVad(s, audioCtx);
    } catch (e) {
      log('no vad, falling back to timed slices', e?.message || e);
      vad = null;
    }
    return vad;
  };

  /* One recording pass. It ends when the VAD hears a pause, when the hard cap
     is reached, or when the provider is ready again — never because a timer
     happened to expire mid-word. */
  const startSlice = async () => {
    if (stopped || paused) return;
    const rec = await openRecorder();
    if (!rec || stopped || paused) { try { rec?.stop(); } catch { /* not running */ } return; }
    recorder = rec;

    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    rec.onstop = () => {
      clearTimeout(sliceTimer);
      clearInterval(vadTimer);
      const hadSpeech = stats.speechMs >= VAD.MIN_SPEECH_MS;
      if (chunks.length && hadSpeech) {
        const blob = new Blob(chunks, { type: mime || 'audio/webm' });
        send(blob);
      } else if (chunks.length) {
        log('dropped a silent slice', Math.round(stats.elapsedMs) + 'ms');
      }
      startSlice();
    };

    onStatus?.({ state: 'listening', engine: 'server' });

    const startedAt = Date.now();
    const stats = { speechMs: 0, silenceMs: 0, elapsedMs: 0, hadSpeech: false };
    const v = ensureVad(recStream);
    const cut = () => {
      try { if (recorder?.state === 'recording') recorder.stop(); } catch { /* already stopped */ }
    };

    if (v) {
      vadTimer = setInterval(() => {
        if (stopped || paused) return;
        stats.elapsedMs = Date.now() - startedAt;
        const level = v.level();
        const talking = v.speaking(level);
        if (talking) {
          stats.speechMs += VAD.POLL_MS;
          stats.silenceMs = 0;
          stats.hadSpeech = true;
        } else {
          stats.silenceMs += VAD.POLL_MS;
        }

        const providerReady = Date.now() >= nextSendAt;

        /* End of an utterance: enough speech, then a real pause. Cutting here
           means the recorder restart lands in silence, so no word is clipped. */
        if (stats.hadSpeech && stats.silenceMs >= VAD.HANG_MS && providerReady) return cut();

        /* Dead air with nothing to send: restart to trim it rather than upload
           two seconds of room tone for Whisper to hallucinate over. */
        if (!stats.hadSpeech && stats.elapsedMs >= VAD.IDLE_TRIM_MS) return cut();

        /* Monologue: cap the slice so captions keep flowing. */
        if (stats.elapsedMs >= Math.max(VAD.MAX_SLICE_MS, sliceMs)) return cut();
        return undefined;
      }, VAD.POLL_MS);
    } else {
      /* No analyser available (rare). Fall back to the old timed behaviour, but
         keep the provider pacing so we do not burn the budget. */
      sliceTimer = setTimeout(cut, sliceMs);
    }
  };

  startSlice();

  return {
    kind: 'server',
    pause() {
      paused = true;
      clearTimeout(sliceTimer);
      clearInterval(vadTimer);
      try { if (recorder?.state === 'recording') recorder.stop(); } catch { /* already stopped */ }
    },
    resume() { if (!stopped) { paused = false; startSlice(); } },
    stop() {
      stopped = true;
      /* A hung-up call has nowhere to put its backlog. */
      queue.clear();
      clearTimeout(sliceTimer);
      clearInterval(vadTimer);
      try { if (recorder?.state === 'recording') recorder.stop(); } catch { /* already stopped */ }
      recorder = null;
      try { vad?.close(); } catch { /* already gone */ }
      vad = null;
      try { audioCtx?.close(); } catch { /* already gone */ }
      audioCtx = null;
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
