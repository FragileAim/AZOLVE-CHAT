/**
 * AZOLVE LIVE SPEECH — real transcription for live call translation.
 * ----------------------------------------------------------------------------
 * The browser records a short slice of the speaker's microphone, decodes it and
 * hands us 16 kHz mono WAV. We transcribe it and translate it in one hop so the
 * other person sees (and can hear) the sentence a beat after it is spoken.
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
 */
import { translateText, detectLanguage } from './translate.js';

const TIMEOUT = 20000;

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

async function timedFetch(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT);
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

   This is the fix for "live translation is not functioning properly".

   A live call posts one audio slice every few seconds. Groq's free tier allows
   20 requests a minute, so a 3 s slice is right on the limit; Gemini's free tier
   allows **three** requests a minute, so the second slice of the first sentence
   already came back 429 and the caption bar died. Nothing on the client knew
   that, so it kept hammering the provider, kept getting 429, and the feature
   looked broken for the rest of the call.

   So the server now owns the budget. It knows the minimum gap between requests
   for whichever provider is actually configured, refuses to make a call it knows
   will be rejected, and tells the client how long to wait instead of returning a
   bare failure. The client then widens its slice length to match, which is the
   difference between "one caption every three seconds that never arrives" and
   "one caption every twenty seconds that does".
--------------------------------------------------------------------------- */
const PACING = {
  groq: 3200,     // 20 req/min free tier, with headroom
  openai: 3200,
  gemini: 21000,  // 3 req/min free tier
};

const lastCallAt = new Map();   // provider -> epoch ms of the last request
const backoffUntil = new Map(); // provider -> epoch ms before which we must not ask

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
  const gap = PACING[provider] || 3200;
  const last = lastCallAt.get(provider) || 0;
  const ready = last + gap;
  return ready > now ? ready - now : 0;
}

function noteAttempt(provider) {
  lastCallAt.set(provider, Date.now());
}

function noteThrottled(provider, retryAfterMs) {
  const wait = Math.max(1000, Number(retryAfterMs) || PACING[provider] || 3200);
  backoffUntil.set(provider, Date.now() + retryAfter);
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
      return {
        source: String(parsed.source || '').trim(),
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
  } = opts;
  if (!key) throw new Error(`no ${label} key`);

  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: mime || 'audio/wav' }), 'clip.wav');
  form.append('model', model);
  form.append('response_format', 'json');
  form.append('temperature', '0');
  /* Whisper auto-detects, but a hint sharply improves short clips, which is
     all a live call ever sends us. Only pass it when we actually know it. */
  if (sourceHint) form.append('language', sourceHint);

  const r = await timedFetch(`${baseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || `whisper HTTP ${r.status}`;
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  const source = String(data.text || '').trim();
  if (!source) return { source: '', srcLang: sourceHint || 'en', translated: '', engine: `${label}:${model}` };

  const srcLang = detectLanguage(source);
  const resolved = srcLang === 'und' ? (sourceHint || 'en') : srcLang;
  const tr = await translateText(source, srcLang, targetLang);
  return {
    source, srcLang: resolved, translated: tr.text || source,
    translatedByProvider: !!tr.translated, engine: `${label}:${model}`,
  };
}

/* Groq, with its two Whisper sizes. `turbo` is the cheap default; `large-v3`
   is the accuracy fallback when turbo returns nothing usable. */
async function groqListen(wavBuffer, mime, targetLang, sourceHint) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('no groq key');
  const chain = [...new Set([groqModel(), ...GROQ_MODELS])];
  let lastErr = null;
  for (const model of chain) {
    try {
      return await whisperListen(wavBuffer, mime, targetLang, sourceHint, {
        baseUrl: GROQ_BASE(), key, model, label: 'groq',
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
 * @returns {Promise<{ok:boolean, source?:string, translated?:string, srcLang?:string,
 *                    targetLang?:string, engine?:string, reason?:string}>}
 */
export async function listenAndTranslate(buffer, { mime, targetLang = 'en', sourceHint } = {}) {
  if (!buffer || !buffer.length) return { ok: false, reason: 'empty-audio' };
  const errors = [];
  const key = process.env.GEMINI_API_KEY;

  /* Refuse to spend a request the provider is going to reject anyway, and say
     how long to wait. The client uses `retryAfterMs` to pace its next slice, so
     this is a scheduling hint, not an error. */
  const gate = gateFor(providerFor());
  if (gate > 0) {
    return {
      ok: false, reason: 'throttled', retryAfterMs: gate,
      detail: 'Waiting for the speech provider\u2019s rate limit.',
      engine: speechEngine(),
    };
  }

  /* 1. Groq Whisper — first choice: highest free quota, lowest cost, and it
        does not need the translate hop to be a separate provider. */
  if (process.env.GROQ_API_KEY) {
    noteAttempt('groq');
    try {
      const out = await groqListen(buffer, mime, targetLang, sourceHint);
      return { ok: true, ...out, targetLang };
    } catch (e) {
      errors.push(`groq: ${e.message}`);
      if (e.status === 429) {
        noteThrottled('groq', 20000);
        return {
          ok: false, reason: 'quota', retryAfterMs: 20000,
          detail: 'Groq rate limit reached. Wait a moment, or raise the limit in the Groq console.',
          engine: speechEngine(),
        };
      }
    }
  }

  /* 2. OpenAI Whisper. */
  if (process.env.OPENAI_API_KEY) {
    noteAttempt('openai');
    try {
      const out = await whisperListen(buffer, mime, targetLang, sourceHint);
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
        const source = await geminiTranscribe(buffer, mime, model, key);
        transcribeModel = model;
        const srcLang = detectLanguage(source) || sourceHint || 'en';
        const tr = await translateText(source, srcLang, targetLang);
        return {
          ok: true, source, srcLang, targetLang,
          translated: tr.text || source,
          engine: `gemini:${model}+${tr.provider || 'none'}`,
        };
      } catch (e) {
        errors.push(`${model}: ${e.message}`);
        /* A 429 on the transcription model means every model in the chain will
           fail the same way. Stop, and back off for the full free-tier window. */
        if (/429|quota|rate limit/i.test(String(e.message))) {
          noteThrottled('gemini', 21000);
          return {
            ok: false, reason: 'quota', retryAfterMs: 21000,
            detail: 'The Gemini free tier allows three requests a minute. Captions will resume shortly.',
            engine: speechEngine(),
          };
        }
      }
    }
    /* flash model that does both in one hop */
    try {
      const out = await geminiListen(buffer, mime, targetLang, sourceHint);
      return { ok: true, ...out, targetLang };
    } catch (e) {
      errors.push(`flash: ${e.message}`);
      if (/429|quota|rate limit/i.test(String(e.message))) {
        noteThrottled('gemini', 21000);
        return { ok: false, reason: 'quota', retryAfterMs: 21000, engine: speechEngine() };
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
  const out = await translateText(clean, guess, to);
  return {
    ok: true, source: clean, translated: out.text || clean,
    srcLang: out.detectedLang || src, targetLang: to,
    engine: out.provider || 'none', translatedByProvider: !!out.translated,
  };
}
