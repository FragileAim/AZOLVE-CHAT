/**
 * Release 1.1.33 — proof that live translation now captions the OTHER person,
 * and that an active call is indicated in every layer.
 *
 *  1. Live translation
 *     - The engine records the REMOTE audio track, not the microphone. That is
 *       the whole defect: every caption used to be your own voice.
 *     - The remote path never falls back to the microphone (that would caption
 *       ourselves and label it as the peer).
 *     - The recorded stream is rebuilt from audio tracks only, so a remote
 *       stream that also carries video is not encoded twice.
 *     - The client asks the server for its pacing budget and seeds the first
 *       slice from `minGapMs` instead of discovering it through a 429.
 *     - Captions keep running while muted.
 *     - Relayed peer captions are suppressed once local remote captions work,
 *       so a line never appears twice.
 *
 *  2. Call indicator
 *     - The foreground service is started once and stopped only on unmount: a
 *       phase change must not stop it (that flicker was the report).
 *     - The ongoing-call row carries Mute / Speaker / End actions.
 *     - The row reports microphone and camera state.
 *     - The page exposes window.__azolveCallAction for the receiver.
 *
 * Usage:  BASE=http://127.0.0.1:3000 node scripts/verify-caption-indicator.mjs
 */
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../server/db.js';

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

let pass = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('PASS:', name); }
  else { failures.push(name); console.log('FAIL:', name, detail === undefined ? '' : '— ' + detail); }
}

const read = (rel) => {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return ''; }
};

const runRetry = (sql, ...args) => {
  for (let i = 0; i < 60; i++) {
    try { return run(sql, ...args); }
    catch (e) {
      if (!/locked|busy/i.test(String(e.message))) throw e;
      const until = Date.now() + 60;
      while (Date.now() < until) { /* brief spin */ }
    }
  }
  throw new Error('database stayed locked');
};

const SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me';
const now = Date.now();
const U = 'u_ci_' + now;

const SID = 's_ci_' + now;

function seed() {
  runRetry(
    `INSERT INTO users (id, display_name, email, username, language, created_at)
     VALUES (?,?,?,?,?,?)`,
    U, 'Caption Probe', 'ci' + now + '@example.test', 'ci' + now, 'en', now,
  );
  runRetry(
    `INSERT INTO sessions (id, user_id, token_hash, device, ip, created_at, last_active)
     VALUES (?,?,?,?,?,?,?)`,
    SID, U, 'ci-probe-' + now, 'verify script', '127.0.0.1', now, now,
  );
}
function cleanup() {
  try { runRetry('DELETE FROM sessions WHERE id = ?', SID); } catch { /* gone */ }
  try { runRetry('DELETE FROM users WHERE id = ?', U); } catch { /* gone */ }
}

const token = jwt.sign({ sub: U, sid: SID, role: 'user' }, SECRET, { expiresIn: '10m' });

async function getJson(p, tok) {
  const r = await fetch(BASE + p, {
    headers: token ? { Authorization: 'Bearer ' + tok } : {},
  });
  let body = null;
  try { body = await r.json(); } catch { /* not json */ }
  return { status: r.status, body };
}

/* ---------------------------------------------------------------------------
   Live translation — source of the audio
--------------------------------------------------------------------------- */
const lib = read('web/src/lib/livecaption.js');
const stage = read('web/src/components/CallStage.jsx');

check('the caption engine accepts a `source` of remote or mic',
  /source\s*=\s*'mic'/.test(lib) && /source === 'remote'/.test(lib));

check('the remote path always uses the server engine',
  /if \(source === 'remote'\)[\s\S]{0,120}startServer\('remote-audio'\)/.test(lib));

check('the remote path never re-acquires the microphone',
  /if \(!tracks\.length && source === 'mic'\)/.test(lib));

check('the remote path never falls back to on-device recognition',
  /canDevice && source === 'mic'/.test(lib));

check('the recorded stream is rebuilt from audio tracks only',
  /s = new MediaStream\(tracks\);/.test(lib)
  && !/tracks\.length !== \(s\.getAudioTracks\?\.\(\) \|\| \[\]\)\.length\) s = new MediaStream\(tracks\)/.test(lib));

check('the client asks the server for its pacing budget',
  /export async function fetchSpeechBudget/.test(lib)
  && /\/calls\/live\/status/.test(lib));

check('the first slice is seeded from the provider budget',
  /sliceStart/.test(lib) && /sliceMs = Math\.max\(SLICE_MIN, Math\.min\(SLICE_MAX/.test(lib));

check('CallStage records the remote stream, not the microphone',
  /stream: remote,/.test(stage)
  && /const audio = \(remote\?\.getAudioTracks\?\.\(\) \|\| \[\]\)/.test(stage));

check('CallStage speaks their language and reads ours',
  /lang: theirLang,\s*\n\s*targetLang: myLang,/.test(stage));

check('captions are no longer gated on the mute state',
  !/if \(phase !== 'active' \|\| !liveOn \|\| muted\)/.test(stage)
  && /\}, \[phase, liveOn, peerId, callId, user\.language, call\.peer\?\.language, addCaption\]\);/.test(stage));

check('a remote track that arrives late is waited for, then the mic is used',
  /pollCount > 40/.test(stage) && /startMicFallback\('no-remote-track'\)/.test(stage));

check('relayed peer captions are suppressed once remote captions work',
  /if \(source && remoteOkRef\.current\) return;/.test(stage));

check('the caption card shows the language pair',
  /const capPair/.test(stage) && /capWho} · \{capPair}/.test(stage));

check('the live badge reads their language to ours',
  /Live · \$\{peerLang\.code\?\.toUpperCase\(\)\} → \$\{langOf\(user\.language\)\.code\?\.toUpperCase\(\)\}/.test(stage));

check('the options panel describes the new direction',
  /Captions of what they say, translated into your language/.test(stage));

/* ---------------------------------------------------------------------------
   Call indicator — the service must not be stopped by a phase change
--------------------------------------------------------------------------- */
const svc = read('mobile/android/app/src/main/java/io/azolve/chat/CallForegroundService.java');
const receiver = read('mobile/android/app/src/main/java/io/azolve/chat/CallActionReceiver.java');
const activity = read('mobile/android/app/src/main/java/io/azolve/chat/MainActivity.java');
const bridge = read('mobile/android/app/src/main/java/io/azolve/chat/PushBridge.java');

check('the in-call service is keyed on a boolean, not on the phase',
  /const liveCall = phase === 'active' \|\| phase === 'connecting';/.test(stage)
  && /\}, \[liveCall\]\);/.test(stage));

check('no effect stops the service when only the phase changes',
  !/return \(\) => setNativeInCall\(false\); \}, \[phase, video/.test(stage));

check('the ongoing-call row carries a Mute action',
  /ACTION_CALL_MUTE/.test(svc) && /"Mute"/.test(svc));

check('the ongoing-call row carries a Speaker action',
  /ACTION_CALL_SPEAKER/.test(svc) && /"Speaker"/.test(svc));

check('the ongoing-call row carries an End action',
  /ACTION_CALL_END/.test(svc) && /"End call"/.test(svc));

check('the row reports microphone and camera state',
  /Microphone muted/.test(svc) && /Camera off/.test(svc));

check('the row re-posts when the state changes',
  /public static void refreshState\(/.test(svc));

check('the receiver forwards in-call actions to the activity',
  /MainActivity\.deliverCallAction\("mute"\)/.test(receiver)
  && /MainActivity\.deliverCallAction\("end"\)/.test(receiver));

check('the activity evaluates the action in the page',
  /window\.__azolveCallAction/.test(activity));

check('the page exposes window.__azolveCallAction',
  /window\.__azolveCallAction = handler;/.test(stage));

check('the bridge exposes setCallState',
  /public String setCallState\(boolean mic, boolean cam\)/.test(bridge));

check('the client pushes mute and camera state to the shell',
  /export function setNativeCallState/.test(read('web/src/lib/fcm.js'))
  && /setNativeCallState\(\{ mic: !muted, cam: video && camOn \}\)/.test(stage));

/* ---------------------------------------------------------------------------
   The server really publishes the pacing budget
--------------------------------------------------------------------------- */
seed();
try {
  const st = await getJson('/api/calls/live/status', token);
  check('live/status answers', st.status === 200, 'HTTP ' + st.status);
  check('live/status reports a pacing gap',
    typeof st.body?.minGapMs === 'number' && st.body.minGapMs > 0,
    JSON.stringify(st.body?.minGapMs));
  check('live/status reports the engine',
    typeof st.body?.speechEngine === 'string' && st.body.speechEngine.length > 0,
    String(st.body?.speechEngine));
  check('live/status reports whether it can transcribe',
    typeof st.body?.canTranscribe === 'boolean');

  const health = await getJson('/api/health');
  check('health reports the speech engine too',
    typeof health.body?.speech === 'string' && health.body.speech.length > 0,
    String(health.body?.speech));
} finally {
  cleanup();
}

/* ---------------------------------------------------------------------------
   The built bundle carries all of it
--------------------------------------------------------------------------- */
const dist = path.join(ROOT, 'web/dist');
let bundle = '';
try {
  const assets = fs.readdirSync(path.join(dist, 'assets'));
  const js = assets.filter(f => f.endsWith('.js'));
  bundle = js.map(f => fs.readFileSync(path.join(dist, 'assets', f), 'utf8')).join('\n');
  const css = assets.filter(f => f.endsWith('.css'))
    .map(f => fs.readFileSync(path.join(dist, 'assets', f), 'utf8')).join('\n');
  check('the built bundle carries the remote caption path',
    /getAudioTracks/.test(bundle) && /remote-audio/.test(bundle));
  check('the built bundle carries the call-action bridge',
    /__azolveCallAction/.test(bundle));
  check('the built bundle carries the caption pulse dot',
    /cap-dot/.test(css));
} catch (e) {
  check('the built bundle is present', false, String(e?.message || e));
}

console.log('');
if (failures.length) {
  console.log(`${failures.length} CHECK(S) FAILED`);
  process.exitCode = 1;
} else {
  console.log(`ALL CHECKS PASSED (${pass})`);
}
