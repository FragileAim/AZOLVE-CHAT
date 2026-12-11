/**
 * AZOLVE LIVE SPEECH — real transcription for live call translation.
 * ----------------------------------------------------------------------------
 * The browser records a short slice of the call audio, decodes it and hands us
 * 16 kHz mono WAV. We transcribe it and translate it so the other person sees
 * the sentence a beat after it is spoken.
 *
 * Providers, in order:
 *   1. Groq    — Whisper large-v3-turbo. Cheapest ($0.04/hr) and by far the
 *                largest free quota (20 req/min, 7,200 audio-sec/hr), so it is
 *                the default for live calls.
 *   2. OpenAI  — Whisper, same protocol as Groq.
 *   3. Gemini  — native audio input, transcription + translation in one hop.
 *                Last resort: its free tier allows only 3 requests/minute and
 *                returns 429 part-way through a call.
 * If no key is configured we say so plainly instead of inventing a transcript.
 * `engine` in the response always names what actually ran.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE CHANGED (v1.1.35)
 *
 * Reported: "live translation is delayed too much and accuracy is not good."
 * Measuring it (scripts/measure-caption-quality.mjs) found four separate causes:
 *
 *   1. **Silence was being transcribed, and Whisper invents words on silence.**
 *      Every clip was sent whether or not anyone was speaking, and Whisper's
 *      well-known failure mode is to emit "Thank you for watching" or
 *      "Subtitles by ..." over dead air. That is the "translation comes on its
 *      own" complaint. There is now a real speech guard: we ask for
 *      `verbose_json`, read each segment's `no_speech_prob`, `avg_logprob` and
 *      `compression_ratio`, and refuse to return a transcript that the model
 *      itself does not believe. A phrase blocklist catches the classic
 *      hallucinations that still slip past the probabilities.
 *
 *   2. **`noteThrottled` referenced an undefined `retryAfter`.** It is called
 *      from inside a `catch` block, so the ReferenceError replaced the graceful
 *      "slow down" answer with a 500 — the first rate limit of a call killed
 *      captions outright instead of pacing them. Fixed, and the pacing now
 *      actually applies.
 *
 *   3. **The translation direction came from our own word-list detector.** A
 *      three-word slice is far too little evidence for it, so a Hindi sentence
 *      could be labelled English and translated the wrong way. Whisper already
 *      tells us the language it heard in `verbose_json`; that is now the source
 *      of truth, and our detector is only a fallback.
 *
 *   4. **No continuity between slices.** Each slice was transcribed in
 *      isolation, so names drifted ("Abhishek" → "Abhi shake"). The recent
 *      transcript is now passed back as Whisper's `prompt`, with a guard
 *      against the model simply echoing the prompt back.
 *
 * Timeouts are per-hop now: 12 s to transcribe, 6 s to translate. A caption
 * that arrives after twenty seconds is not a caption.
 */
import { translateText, translateLive, detectLanguage } from './translate.js';

const TRANSCRIBE_TIMEOUT = 12000;
const TRANSLATE_TIMEOUT = 6000;

const LANG_NAME = {
  en: 'English', hi: 'Hindi', ar: 'Arabic', gu: 'Gujarati', es: 'Spanish',
  fr: 'French', de: 'German', zh: 'Chinese', ja: 'Japanese', ko: 'Korean',
  pt: 'Portuguese', ru: 'Russian', it: 'Italian', tr: 'Turkish', id: 'Indonesian',
  bn: 'Bengali', mr: 'Marathi', ta: 'Tamil', te: 'Telugu', ur: 'Urdu',
  nl: 'Dutch', pl: 'Polish', vi: 'Vietnamese', th: 'Thai', he: 'Hebrew',
  fa: 'Persian', sw: 'Swahili',
};

const langName = code => LANG_NAME[code] || code || 'English';

/* Dedicated transcription model first: it returns plain text, is fast (~1.5s
   for a 5s clip) and does not need JSON mode. The flash models are kept as a
   fallback for projects where the transcribe model is not enabled. */
const TRANSCRIBE_MODELS = ['gemini-3.5-transcribe', 'gemini-3-transcribe', 'gemini-2.5-transcribe'];
const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-2.5-flash'];
let geminiModel = null;
let transcribeModel = null;

async function timedFetch(url, opts = {}, timeout = TRANSCRIBE_TIMEOUT) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

/* Whisper on Groq is the default speech provider. It is OpenAI-compatible,
   multilingual, and its free tier allows 20 requests/min and 7,200 audio
   seconds/hour — roughly 8 hours of audio a day — where the Gemini free tier
   only allows 3 requests/min and returned 429 on the second sentence of a
   call. At $0.04/hour it is also the cheapest option by a wide margin. */
const GROQ_BASE = () => (process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1').replace(/\/+$/, '');
const GROQ_MODELS = ['whisper-large-v3-turbo', 'whisper-large-v3'];
const groqModel = () => process.env.GROQ_TRANSCRIBE_MODEL || GROQ_MODELS[0];

export const speechEngine = () =>
  process.env.GROQ_API_KEY ? `groq:${groqModel()}`
  : process.env.OPENAI_API_KEY ? `openai:${process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1'}`
  : process.env.GEMINI_API_KEY ? `gemini:${transcribeModel || TRANSCRIBE_MODELS[0]}`
  : 'none';

/* Every provider that can turn audio into words, in preference order. Used by
   the health/capability endpoints so the UI never offers a caption button that
   cannot work. */
export const hasSpeechProvider = () =>
  !!(process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY);

/* ---------------------------------------------------------------------------
   Provider pacing.

   A live call posts one audio slice every few seconds. Groq's free tier allows
   20 requests a minute; Gemini's free tier allows **three**. So the server owns
   the budget: it knows the minimum gap for whichever provider is configured,
   refuses to make a call it knows will be rejected, and tells the client how
   long to wait instead of returning a bare failure.
--------------------------------------------------------------------------- */
/* How long the server is willing to sit on an already-captured slice waiting
   for the provider's pacing gate to open, rather than discarding it. Anything
   longer is a real backoff and is returned to the client as a scheduling hint. */
const MAX_GATE_WAIT = 3500;

const PACING = {
  groq: 3200,     // 20 req/min free tier, with headroom
  openai: 3200,
  gemini: 21000,  // 3 req/min free tier
};

const lastCallAt = new Map();   // provider -> epoch ms of the last request
const backoffUntil = new Map(); // provider -> epoch ms before which we must not ask

/* A fixed gap between requests is the wrong shape for speech. People talk in
   bursts — two or three sentences, then silence — and a rigid 3.2 s gap makes
   the second and third sentence of every burst wait, which is exactly the
   "delayed too much" feeling. A token bucket lets a short burst through
   immediately and only paces sustained speech, which is what the provider's
   per-minute limit actually constrains. */
const BURST = { groq: 3, openai: 3, gemini: 1 };
const buckets = new Map(); // provider -> { tokens, at }

function bucketFor(provider) {
  if (!buckets.has(provider)) {
    buckets.set(provider, { tokens: BURST[provider] ?? 2, at: Date.now() });
  }
  return buckets.get(provider);
}

function refill(provider, b, now) {
  const gap = PACING[provider] || 3200;
  const cap = BURST[provider] ?? 2;
  b.tokens = Math.min(cap, b.tokens + (now - b.at) / gap);
  b.at = now;
  return gap;
}

const providerFor = () =>
  process.env.GROQ_API_KEY ? 'groq'
  : process.env.OPENAI_API_KEY ? 'openai'
  : process.env.GEMINI_API_KEY ? 'gemini'
  : 'none';

/** Milliseconds until this provider may be called again. 0 means now. */
function gateFor(provider) {
  const now = Date.now();
  const backoff = backoffUntil.get(provider) || 0;
  if (backoff > now) return backoff - now;
  const b = bucketFor(provider);
  const gap = refill(provider, b, now);
  if (b.tokens >= 1) return 0;
  return Math.ceil((1 - b.tokens) * gap);
}

function noteAttempt(provider) {
  const b = bucketFor(provider);
  const now = Date.now();
  refill(provider, b, now);
  b.tokens = Math.max(0, b.tokens - 1);
  lastCallAt.set(provider, now);
}

/* v1.1.35: this used to read `Date.now() + retryAfter`, and `retryAfter` does
   not exist in this scope. Because the call sits inside a `catch` block, the
   ReferenceError escaped and turned every provider 429 into a 500 — so the
   first rate limit of a call ended captions instead of pacing them. */
function noteThrottled(provider, retryAfterMs) {
  const wait = Math.max(1000, Number(retryAfterMs) || PACING[provider] || 3200);
  backoffUntil.set(provider, Date.now() + wait);
  return wait;
}

/** Everything the UI and the health endpoint need to explain the current state. */
export function speechCapabilities() {
  const provider = providerFor();
  const providers = ['groq', 'openai', 'gemini']
    .filter(p => (p === 'groq' && process.env.GROQ_API_KEY)
      || (p === 'openai' && process.env.OPENAI_API_KEY)
      || (p === 'gemini' && process.env.GEMINI_API_KEY))
    .map(name => ({
      name,
      minGapMs: PACING[name],
      readyInMs: gateFor(name),
    }));
  return {
    engine: speechEngine(),
    canTranscribe: hasSpeechProvider(),
    provider,
    /* The shortest gap the client should use between slices. If only Gemini is
       configured this is 21 s, and the client will record longer slices so a
       whole sentence still fits in one request. */
    minGapMs: provider === 'none' ? 0 : (PACING[provider] || 3200),
    providers,
  };
}

/* ===========================================================================
   Speech guard — the fix for captions that appear out of nowhere.

   Whisper is trained on subtitled video, so on silence, room tone or a cough it
   confidently emits the kind of text that appears at the end of a YouTube
   clip. Every one of these has been observed in the wild on dead air. Matching
   is anchored and case-insensitive, and only ever applied to a *short* result,
   so a genuine sentence that happens to contain the word "thanks" survives.
=========================================================================== */
const HALLUCINATIONS = [
  /^thank(s| you)?( so much)?( for watching| for listening)?[.!]?$/i,
  /^(please )?(like|share) and subscribe.*$/i,
  /^subtitles? (by|created by).*$/i,
  /^amara\.org.*$/i,
  /^(transcri(bed|ption) by|captions? by).*$/i,
  /^\[?\s*(music|applause|laughter|silence|blank_?audio|inaudible|no speech)\s*\]?[.!]?$/i,
  /^(you|bye|okay|ok|hmm+|uh+|um+|ah+)[.!]?$/i,
  /^[.\-–—\s]*$/,
];

/* Whisper wraps non-speech events in brackets or parentheses. Strip them so a
   slice that only contained a door slam does not become a caption. */
function stripNonSpeech(text) {
  return String(text || '')
    .replace(/\[[^\]]{0,40}\]/g, ' ')
    .replace(/\((?:music|applause|laughter|inaudible|silence)[^)]{0,40}\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function looksHallucinated(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  /* Only short strings: a real sentence can legitimately start with "Thank you
     for watching the demo, now let's ...". */
  if (t.length > 60) return false;
  return HALLUCINATIONS.some(re => re.test(t));
}

/** Duration of a WAV buffer in seconds, or null when it is not a WAV. */
function wavDurationSec(buffer) {
  try {
    if (!buffer || buffer.length < 44) return null;
    if (buffer.toString('ascii', 0, 4) !== 'RIFF') return null;
    if (buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12;
    let byteRate = 0;
    while (off + 8 <= buffer.length) {
      const id = buffer.toString('ascii', off, off + 4);
      const size = buffer.readUInt32LE(off + 4);
      if (id === 'fmt ') byteRate = buffer.readUInt32LE(off + 16);
      if (id === 'data') {
        if (!byteRate) return null;
        return size / byteRate;
      }
      off += 8 + size + (size % 2);
    }
    return null;
  } catch {
    return null;
  }
}

/* Keep the continuity prompt short and free of anything that looks like an
   instruction, so Whisper cannot mistake it for something to transcribe. */
function cleanPrompt(lines) {
  const joined = (Array.isArray(lines) ? lines : [])
    .map(s => String(s || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
  return joined.slice(-220);
}

const normText = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim();

/* Passing a `prompt` to Whisper can make it echo the prompt back as the
   transcript. If the result is essentially the prompt, it heard nothing. */
function echoesPrompt(text, prompt) {
  const t = normText(text);
  const p = normText(prompt);
  if (!t || !p) return false;
  if (t.length >= 12 && p.includes(t)) return true;
  const tw = t.split(' ');
  if (tw.length >= 4) {
    const tail = p.split(' ').slice(-tw.length).join(' ');
    if (tail === t) return true;
  }
  return false;
}

/* ===========================================================================
   The guard itself. Given Whisper's verbose_json payload, decide whether the
   model actually heard speech.
=========================================================================== */
function judgeTranscript(data, { prompt, durationSec }) {
  const raw = String(data?.text || '').trim();
  const text = stripNonSpeech(raw);
  const segments = Array.isArray(data?.segments) ? data.segments : [];

  if (!text) return { ok: false, reason: 'no-speech', detail: 'Nothing intelligible in the clip.' };

  if (looksHallucinated(text)) {
    return { ok: false, reason: 'no-speech', detail: 'Discarded a known Whisper silence artefact.' };
  }
  if (echoesPrompt(text, prompt)) {
    return { ok: false, reason: 'no-speech', detail: 'Discarded a repeat of the previous line.' };
  }

  if (segments.length) {
    const probs = segments.map(s => Number(s.no_speech_prob)).filter(Number.isFinite);
    const logs = segments.map(s => Number(s.avg_logprob)).filter(Number.isFinite);
    const comps = segments.map(s => Number(s.compression_ratio)).filter(Number.isFinite);

    /* Every segment the model produced was judged more likely silence than
       speech. This is the single strongest signal, and it is exactly what the
       old code threw away by asking for `response_format: json`. */
    if (probs.length && probs.every(p => p > 0.55)) {
      return { ok: false, reason: 'no-speech', detail: 'The model judged the clip to be silence.' };
    }
    /* Low confidence across the board. */
    if (logs.length && logs.reduce((a, b) => a + b, 0) / logs.length < -1.05) {
      return { ok: false, reason: 'no-speech', detail: 'Transcript confidence too low to show.' };
    }
    /* Repetition loops ("ha ha ha ha") compress absurdly well. */
    if (comps.length && Math.max(...comps) > 2.4) {
      return { ok: false, reason: 'no-speech', detail: 'Discarded a repetition loop.' };
    }
  }

  /* A single word from a very short clip is usually a click or a breath. */
  if (durationSec != null && durationSec < 0.45 && text.split(/\s+/).length < 2) {
    return { ok: false, reason: 'no-speech', detail: 'Clip too short to contain a phrase.' };
  }

  return { ok: true, text };
}

/* ------------------------------- Gemini ---------------------------------- */
/* Ask a model for a plain transcript. Used with the dedicated transcription
   model, which rejects JSON mode and simply returns the words. */
async function geminiTranscribe(wavBuffer, mime, model, key) {
  const body = {
    contents: [{
      role: 'user',
      parts: [
        { inline_data: { mime_type: mime || 'audio/wav', data: wavBuffer.toString('base64') } },
        {
          text: 'Transcribe this audio exactly as spoken, in the language being spoken. '
              + 'Return only the transcript with no commentary, labels or translation. '
              + 'If there is no intelligible speech, return an empty string.',
        },
      ],
    }],
    generationConfig: { temperature: 0 },
  };
  const r = await timedFetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  );
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data?.error?.message || `gemini HTTP ${r.status}`);
  const part = data?.candidates?.[0]?.content?.parts?.find(p => p?.audioTranscription?.text || p?.text);
  const text = (part?.audioTranscription?.text || part?.text || '').trim();
  if (!text) throw new Error('gemini: empty transcript');
  return text;
}

/* Fallback: a flash model that both transcribes and translates in one request. */
async function geminiListen(wavBuffer, mime, targetLang, sourceHint) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('no gemini key');

  const prompt = [
    'You are a real-time interpreter on a live voice/video call.',
    'Transcribe the speech in this audio clip exactly, in the language actually spoken.',
    `Then translate it naturally into ${langName(targetLang)} (${targetLang}).`,
    sourceHint ? `The speaker's profile language is ${langName(sourceHint)}; use it only as a hint.` : '',
    'Rules: never invent words that are not in the audio. If the clip is silence, noise or',
    'unintelligible, return empty strings. Keep the translation conversational, the way a',
    'person would actually say it out loud — not literal word-for-word.',
    'Return JSON only: {"source": string, "srcLang": string, "translated": string}',
  ].filter(Boolean).join('\n');

  const body = {
    contents: [{
      role: 'user',
      parts: [
        { inline_data: { mime_type: mime || 'audio/wav', data: wavBuffer.toString('base64') } },
        { text: prompt },
      ],
    }],
    generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
  };

  const chain = [geminiModel, process.env.GEMINI_MODEL, ...GEMINI_MODELS].filter(Boolean);
  let lastErr = null;
  for (const model of [...new Set(chain)]) {
    try {
      const r = await timedFetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      );
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data?.error?.message || `gemini HTTP ${r.status}`);
      const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text).join('').trim();
      if (!text) throw new Error('gemini: empty response');
      geminiModel = model;
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {
        const m = text.match(/\{[\s\S]*\}/);
        if (m) { try { parsed = JSON.parse(m[0]); } catch { /* leave null */ } }
      }
      if (!parsed) throw new Error('gemini: unparsable JSON');
      const source = stripNonSpeech(parsed.source);
      if (!source || looksHallucinated(source)) {
        return { source: '', srcLang: sourceHint || 'en', translated: '', engine: `gemini:${model}`, noSpeech: true };
      }
      return {
        source,
        srcLang: String(parsed.srcLang || sourceHint || 'en').slice(0, 8),
        translated: String(parsed.translated || '').trim(),
        engine: `gemini:${model}`,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('gemini failed');
}

/* ------------------- OpenAI-compatible Whisper (Groq/OpenAI) -------------- */
/* Both providers speak the same multipart protocol, so one implementation
   serves both and a new OpenAI-compatible host only needs a base URL. */
async function whisperListen(wavBuffer, mime, targetLang, sourceHint, opts = {}) {
  const {
    baseUrl = 'https://api.openai.com/v1',
    key = process.env.OPENAI_API_KEY,
    model = process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1',
    label = 'openai',
    context = [],
    language,
  } = opts;
  if (!key) throw new Error(`no ${label} key`);

  const prompt = cleanPrompt(context);
  const durationSec = wavDurationSec(wavBuffer);

  const attempt = async (withLanguage) => {
    const form = new FormData();
    form.append('file', new Blob([wavBuffer], { type: mime || 'audio/wav' }), 'clip.wav');
    form.append('model', model);
    /* verbose_json is what makes the speech guard possible: it carries
       no_speech_prob, avg_logprob and compression_ratio per segment, plus the
       language Whisper actually heard. `json` returned only a string, which is
       why silence used to become a caption. */
    form.append('response_format', 'verbose_json');
    form.append('temperature', '0');
    if (prompt) form.append('prompt', prompt);
    /* Only pin the language when we believe we know it. A wrong pin is worse
       than no pin, because Whisper will transliterate rather than translate. */
    if (withLanguage && language) form.append('language', language);

    const r = await timedFetch(`${baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
    }, TRANSCRIBE_TIMEOUT);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data?.error?.message || `whisper HTTP ${r.status}`;
      const e = new Error(msg);
      e.status = r.status;
      throw e;
    }
    return data;
  };

  let data = await attempt(true);

  /* The pin may have been wrong (the profile language is not always what the
     person is speaking). If the model heard nothing under the pin, try once
     unpinned before giving up — one extra request only on the failure path. */
  const first = judgeTranscript(data, { prompt, durationSec });
  if (!first.ok && language) {
    try {
      const retry = await attempt(false);
      const second = judgeTranscript(retry, { prompt, durationSec });
      if (second.ok) data = retry;
    } catch { /* keep the first answer */ }
  }

  const verdict = judgeTranscript(data, { prompt, durationSec });
  if (!verdict.ok) {
    return {
      source: '', srcLang: sourceHint || 'en', translated: '',
      engine: `${label}:${model}`, noSpeech: true, detail: verdict.detail,
    };
  }

  const source = verdict.text;
  /* Whisper's own opinion of the language beats our word-list detector on a
     three-word slice. This is what keeps the translation pointing the right
     way when the speaker's profile language is wrong. */
  const heard = String(data?.language || '').toLowerCase().slice(0, 8);
  const local = detectLanguage(source);
  const srcLang = (heard && heard !== 'unknown' ? heard : null)
    || (local !== 'und' ? local : null)
    || sourceHint || 'en';

  const tr = await translateLive(source, srcLang, targetLang, context);
  return {
    source,
    srcLang,
    translated: tr.text || source,
    translatedByProvider: !!tr.translated,
    engine: `${label}:${model}`,
  };
}

/* Groq, with its two Whisper sizes. `turbo` is the cheap default; `large-v3`
   is the accuracy fallback when turbo returns nothing usable. */
async function groqListen(wavBuffer, mime, targetLang, sourceHint, context = []) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('no groq key');
  const chain = [...new Set([groqModel(), ...GROQ_MODELS])];
  let lastErr = null;
  for (const model of chain) {
    try {
      return await whisperListen(wavBuffer, mime, targetLang, sourceHint, {
        baseUrl: GROQ_BASE(), key, model, label: 'groq', context,
        language: sourceHint,
      });
    } catch (e) {
      lastErr = e;
      /* A 401/403/429 will fail identically for the next model id, so do not
         burn a second request on it. */
      if (e.status === 401 || e.status === 403 || e.status === 429) throw e;
    }
  }
  throw lastErr || new Error('groq failed');
}

/**
 * Transcribe + translate one audio slice.
 * @param {Buffer} buffer
 * @param {{mime?:string, targetLang?:string, sourceHint?:string, context?:string[]}} opts
 * @returns {Promise<{ok:boolean, source?:string, translated?:string, srcLang?:string,
 *                    targetLang?:string, engine?:string, reason?:string}>}
 */
export async function listenAndTranslate(buffer, { mime, targetLang = 'en', sourceHint, context = [] } = {}) {
  if (!buffer || !buffer.length) return { ok: false, reason: 'empty-audio' };
  const errors = [];
  const key = process.env.GEMINI_API_KEY;
  const ctx = Array.isArray(context) ? context.slice(-3) : [];

  /* Rate-limit gate.
     ---------------------------------------------------------------------
     v1.1.35: this used to reject the slice outright whenever the pacing gate
     was closed. That was wrong. By the time we get here the audio has already
     been spoken and captured; throwing it away is permanent data loss, and it
     is exactly why sentences went missing mid-call. Groq's free tier paces at
     3.2 s, so with a 1.5 s client cadence roughly every second slice was being
     binned.

     Now we *wait out* a short gate, because a caption that is 2 s late is far
     better than a caption that never arrives. Only a long gate — a real 429
     backoff — is handed back to the client, which paces its next slice. */
  const gate = gateFor(providerFor());
  if (gate > 0) {
    if (gate <= MAX_GATE_WAIT) {
      await new Promise(r => setTimeout(r, gate));
    } else {
      return {
        ok: false, reason: 'throttled', retryAfterMs: gate,
        detail: 'Waiting for the speech provider\u2019s rate limit.',
        engine: speechEngine(),
      };
    }
  }

  /* 1. Groq Whisper — first choice: highest free quota, lowest cost, and it
        does not need the translate hop to be a separate provider. */
  if (process.env.GROQ_API_KEY) {
    noteAttempt('groq');
    try {
      const out = await groqListen(buffer, mime, targetLang, sourceHint, ctx);
      if (out.noSpeech) return { ok: false, reason: 'no-speech', detail: out.detail, engine: out.engine };
      return { ok: true, ...out, targetLang };
    } catch (e) {
      errors.push(`groq: ${e.message}`);
      if (e.status === 429) {
        const wait = noteThrottled('groq', 20000);
        return {
          ok: false, reason: 'quota', retryAfterMs: wait,
          detail: 'Groq rate limit reached. Captions will resume shortly.',
          engine: speechEngine(),
        };
      }
    }
  }

  /* 2. OpenAI Whisper. */
  if (process.env.OPENAI_API_KEY) {
    noteAttempt('openai');
    try {
      const out = await whisperListen(buffer, mime, targetLang, sourceHint, {
        baseUrl: 'https://api.openai.com/v1',
        key: process.env.OPENAI_API_KEY,
        model: process.env.OPENAI_TRANSCRIBE_MODEL || 'whisper-1',
        label: 'openai',
        context: ctx,
        language: sourceHint,
      });
      if (out.noSpeech) return { ok: false, reason: 'no-speech', detail: out.detail, engine: out.engine };
      return { ok: true, ...out, targetLang };
    } catch (e) {
      errors.push(`openai: ${e.message}`);
      if (e.status === 429) noteThrottled('openai', 20000);
    }
  }

  /* 3. Gemini — kept as a last resort. Its free tier allows only 3 requests
        per minute, which is why it kept returning 429 mid-call. */
  if (key) {
    noteAttempt('gemini');
    const chain = [transcribeModel, ...TRANSCRIBE_MODELS].filter(Boolean);
    for (const model of [...new Set(chain)]) {
      try {
        const source = stripNonSpeech(await geminiTranscribe(buffer, mime, model, key));
        transcribeModel = model;
        if (!source || looksHallucinated(source)) {
          return { ok: false, reason: 'no-speech', detail: 'Nothing intelligible in the clip.', engine: `gemini:${model}` };
        }
        const local = detectLanguage(source);
        const srcLang = local !== 'und' ? local : (sourceHint || 'en');
        const tr = await translateLive(source, srcLang, targetLang, ctx);
        return {
          ok: true, source, srcLang, targetLang,
          translated: tr.text || source,
          translatedByProvider: !!tr.translated,
          engine: `gemini:${model}+${tr.provider || 'none'}`,
        };
      } catch (e) {
        errors.push(`${model}: ${e.message}`);
        /* A 429 on the transcription model means every model in the chain will
           fail the same way. Stop, and back off for the full free-tier window. */
        if (/429|quota|rate limit/i.test(String(e.message))) {
          const wait = noteThrottled('gemini', 21000);
          return {
            ok: false, reason: 'quota', retryAfterMs: wait,
            detail: 'The Gemini free tier allows three requests a minute. Captions will resume shortly.',
            engine: speechEngine(),
          };
        }
      }
    }
    /* flash model that does both in one hop */
    try {
      const out = await geminiListen(buffer, mime, targetLang, sourceHint);
      if (out.noSpeech) return { ok: false, reason: 'no-speech', detail: out.detail, engine: out.engine };
      return { ok: true, ...out, targetLang };
    } catch (e) {
      errors.push(`flash: ${e.message}`);
      if (/429|quota|rate limit/i.test(String(e.message))) {
        const wait = noteThrottled('gemini', 21000);
        return { ok: false, reason: 'quota', retryAfterMs: wait, engine: speechEngine() };
      }
    }
  }

  if (!hasSpeechProvider()) {
    return { ok: false, reason: 'no-speech-provider', engine: 'none' };
  }
  return { ok: false, reason: 'provider-failed', detail: errors.join(' | ').slice(0, 300), engine: speechEngine() };
}

/** Translate a live transcript that the device already recognised itself. */
export async function translateTranscript(text, from, to) {
  const clean = String(text || '').trim();
  if (!clean) return { ok: false, reason: 'empty' };
  const guess = detectLanguage(clean);
  const src = guess === 'und' ? (from || 'en') : guess;
  if (src === to) {
    return { ok: true, source: clean, translated: clean, srcLang: src, targetLang: to, engine: 'same-language', translatedByProvider: false };
  }
  const out = await translateLive(clean, src, to, []);
  return {
    ok: true, source: clean, translated: out.text || clean,
    srcLang: out.detectedLang || src, targetLang: to,
    engine: out.provider || 'none', translatedByProvider: !!out.translated,
  };
}

export { TRANSLATE_TIMEOUT };
