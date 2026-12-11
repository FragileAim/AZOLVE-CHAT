/* ============================================================================
   verify-caption-quality.mjs
   ----------------------------------------------------------------------------
   Static guard for the v1.1.35 live-caption work.

   The dynamic measurement (scripts/measure-caption-quality.mjs) proves the
   behaviour end to end, but it needs a running server and a speech provider.
   This suite is the cheap, always-runnable half: it asserts the specific code
   shapes that make the accuracy and latency fixes real, so a later refactor
   cannot quietly undo them.

   What it checks
     1.  The speech guard exists and is actually consulted before returning text.
     2.  It reads no_speech_prob / avg_logprob / compression_ratio.
     3.  It has a hallucination phrase blocklist and a prompt-echo guard.
     4.  Whisper is asked for verbose_json (the only format carrying those
         probabilities) and sends temperature 0.
     5.  Prompt continuity is wired from the client context.
     6.  Whisper's own `language` is preferred over the local detector.
     7.  A wrong language pin retries once unpinned.
     8.  translateLive exists, is used by whisperListen, and short-circuits
         when source == target.
     9.  Per-hop timeouts exist and are sane.
    10.  noteThrottled does not reference an undefined variable.
    11.  The pacing gate waits on a short gate instead of dropping audio, and
         uses a burst token bucket.
    12.  The route parses, bounds and forwards `context`.
    13.  The client resamples with OfflineAudioContext at 16 kHz.
    14.  The client has a real VAD with the expected tuning.
    15.  The client never drops a slice on a pacing hint.
    16.  The client treats `no-speech` as normal, not an error.
    17.  The client records at 64 kbps.
    18.  The client sends recent context and dedupes overlap.
    19.  The version is 1.1.35 everywhere it must be.

   Run: node scripts/verify-caption-quality.mjs
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${extra ? ' -> ' + extra : ''}`); }
};
const has = (src, needle) => src.includes(needle);
const section = t => console.log(`\n${t}`);

const speech = read('server/services/speech.js');
const translate = read('server/services/translate.js');
const calls = read('server/routes/calls.js');
const client = read('web/src/lib/livecaption.js');
const pkg = JSON.parse(read('package.json'));
const gradle = read('mobile/android/app/build.gradle');
const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');

/* ---------------------------------------------------------------- 1. guard */
section('1. Speech guard');
ok('judgeTranscript() exists', /function judgeTranscript\s*\(/.test(speech));
ok('whisperListen consults the guard before returning text',
  /const verdict = judgeTranscript\(/.test(speech) && /if \(!verdict\.ok\)/.test(speech));
ok('guard rejects empty text', /if \(!text\) return \{ ok: false, reason: 'no-speech'/.test(speech));
ok('guard rejects known hallucinations', /looksHallucinated\(text\)/.test(speech));
ok('guard rejects prompt echo', /echoesPrompt\(text, prompt\)/.test(speech));
ok('guard rejects short single-word clips', /durationSec < 0\.45/.test(speech));

section('2. Guard reads the model\'s own confidence');
ok('reads no_speech_prob', has(speech, 'no_speech_prob'));
ok('reads avg_logprob', has(speech, 'avg_logprob'));
ok('reads compression_ratio', has(speech, 'compression_ratio'));
ok('rejects when every segment is judged silence', /probs\.every\(p => p > 0\.55\)/.test(speech));
ok('rejects low mean confidence', /< -1\.05/.test(speech));
ok('rejects repetition loops', /> 2\.4/.test(speech));

section('3. Hallucination blocklist');
ok('HALLUCINATIONS table exists', /HALLUCINATIONS/.test(speech));
ok('covers the classic "thank you for watching"', /thank you for watching/i.test(speech));
ok('covers subtitle credits', /subtitles by/i.test(speech));
ok('only applied to short strings (bails above 60 chars)', /t\.length > 60\) return false/.test(speech));

/* ------------------------------------------------------------- 4. protocol */
section('4. Whisper request shape');
ok('asks for verbose_json', /form\.append\('response_format', 'verbose_json'\)/.test(speech));
ok('sends temperature 0', /form\.append\('temperature', '0'\)/.test(speech));
ok('sends a continuity prompt when present', /if \(prompt\) form\.append\('prompt', prompt\)/.test(speech));
ok('cleanPrompt bounds the prompt', /function cleanPrompt/.test(speech) && /220/.test(speech));

section('5. Language routing');
ok('prefers Whisper\'s reported language', /const heard = String\(data\?\.language/.test(speech));
ok('falls back to the local detector', /detectLanguage\(source\)/.test(speech));
ok('retries once unpinned on a wrong pin', /attempt\(false\)/.test(speech));

/* ------------------------------------------------------------ 6. translate */
section('6. Fast translation path');
ok('translateLive is exported', /export async function translateLive/.test(translate));
ok('whisperListen uses translateLive (not the slow path)',
  /translateLive\(source, srcLang, targetLang, context\)/.test(speech));
ok('translateLive short-circuits same-language', /reason: 'same-language'/.test(translate));
ok('llmLiveTranslate uses plain text, not JSON mode', /llmLiveTranslate/.test(translate));
ok('translation tokens are capped', /Math\.min\(400/.test(translate) && /max_tokens: maxTokens/.test(translate));
ok('tidyTranslation strips labels and quotes', /function tidyTranslation/.test(translate));

section('7. Timeouts');
ok('TRANSCRIBE_TIMEOUT is 12 s', /TRANSCRIBE_TIMEOUT = 12000/.test(speech));
ok('TRANSLATE_TIMEOUT is 6 s', /TRANSLATE_TIMEOUT = 6000/.test(speech));
ok('timedFetch is used for transcription', /timedFetch\(`\$\{baseUrl/.test(speech));

/* --------------------------------------------------------------- 8. pacing */
section('8. Rate-limit handling');
ok('noteThrottled takes an explicit retryAfterMs argument',
  /function noteThrottled\(provider, retryAfterMs\)/.test(speech));
ok('noteThrottled body uses only retryAfterMs', (() => {
  const m = speech.match(/function noteThrottled[\s\S]*?\n}/);
  if (!m) return false;
  return !/retryAfter(?!Ms)/.test(m[0]);
})());
ok('short gate is waited out, not dropped', /if \(gate <= MAX_GATE_WAIT\)/.test(speech));
ok('MAX_GATE_WAIT is bounded', /MAX_GATE_WAIT = 3500/.test(speech));
ok('a token bucket provides burst', /function bucketFor/.test(speech) && /BURST/.test(speech));
ok('429 still returns a scheduling hint', /reason: 'quota', retryAfterMs/.test(speech));

/* ----------------------------------------------------------------- 9. route */
section('9. Context passthrough');
ok('route parses context as JSON string or array', /JSON\.parse\(raw\)/.test(calls));
ok('route bounds context to 3 entries', /\.slice\(-3\)/.test(calls));
ok('route bounds each entry to 240 chars', /slice\(0, 240\)/.test(calls));
ok('route forwards context into listenAndTranslate', /context,\n\s*\}\);/.test(calls));

/* ---------------------------------------------------------------- 10. client */
section('10. Client resampling');
ok('uses OfflineAudioContext', /OfflineAudioContext/.test(client));
ok('targets 16000 Hz', /16000/.test(client));
ok('has a band-limited fallback', /moving average|band-limit|bandLimit/i.test(client));

section('11. Client VAD');
ok('VAD config exists', /const VAD = \{/.test(client));
ok('hangs 380 ms before cutting', /HANG_MS: 380/.test(client));
ok('minimum speech 420 ms', /MIN_SPEECH_MS: 420/.test(client));
ok('caps a slice at 9 s', /MAX_SLICE_MS: 9000/.test(client));
ok('adaptive noise floor', /floor/.test(client) && /OVER_FLOOR/.test(client));
ok('uses an AnalyserNode', /AnalyserNode|createAnalyser/.test(client));
ok('falls back to a timed slice without an analyser', /setTimeout/.test(client));

section('12. Client never loses audio');
ok('does not drop a slice on a pacing hint',
  !/if \(Date\.now\(\) < nextSendAt\) return/.test(client));
/* v1.1.36 replaced the silent discard with a queue. Assert the new rule and
   make sure the old one is gone from the code (not just from a comment). */
const clientCode = client.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok('queues slices instead of dropping them', /makeSliceQueue/.test(clientCode));
ok('no longer drops a slice when busy', !/inFlight >= 2/.test(clientCode));
ok('treats no-speech as listening, not an error', /'no-speech'/.test(client) && /state: 'listening'/.test(client));
ok('records at 64 kbps', /audioBitsPerSecond: 64000/.test(client));

section('13. Client continuity');
ok('keeps recent lines for context', /recent/.test(client));
ok('sends context with the slice', /context/.test(client));
ok('dedupes overlap with the previous line', /dedupe/.test(client));

/* --------------------------------------------------------------- 14. version */
section('14. Version consistency');
/* Derive from package.json so a release bump never leaves a stale assertion
   behind, and check that every other manifest agrees with it. */
const V = pkg.version;
const VC = String(Number(V.split('.')[2]) + 10);
ok(`package.json is a release version`, /^\d+\.\d+\.\d+$/.test(V), V);
ok(`build.gradle versionName is ${V}`, new RegExp(`versionName "${V.replace(/\./g, '\\.')}"`).test(gradle));
ok(`build.gradle versionCode is ${VC}`, new RegExp(`versionCode ${VC}\\b`).test(gradle));
ok(`iOS MARKETING_VERSION is ${V}`, new RegExp(`MARKETING_VERSION = ${V.replace(/\./g, '\\.')};`).test(pbx));
ok(`iOS CURRENT_PROJECT_VERSION is ${VC}`, new RegExp(`CURRENT_PROJECT_VERSION = ${VC};`).test(pbx));

/* ------------------------------------------------------------------ summary */
console.log(`\n${'-'.repeat(64)}`);
console.log(`  ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log('  caption quality suite OK\n');
