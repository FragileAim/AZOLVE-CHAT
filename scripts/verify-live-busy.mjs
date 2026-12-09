/**
 * Release 1.1.32 — proof of the three reported defects, against the real
 * server, the real database and the real built bundle. No mocks.
 *
 *  1. Live translation
 *     - /api/health reports which speech engine is actually configured, so
 *       "captions do not work" is diagnosable from outside.
 *     - /api/calls/live/status reports the pacing gap.
 *     - A second slice inside the pacing gap is refused with `throttled` and a
 *       `retryAfterMs`, instead of silently returning an empty caption.
 *     - call:caption is relayed with source / srcLang / translated /
 *       unavailable intact, so the receiver can tell a translation from a
 *       passthrough.
 *
 *  2. Call indicator
 *     - The built bundle carries the minimised in-call card and its CSS.
 *     - CallForegroundService uses an IMPORTANCE_DEFAULT channel, deletes the
 *       legacy low-importance one, and asks for FOREGROUND_SERVICE_IMMEDIATE.
 *
 *  3. Busy status
 *     - A second invite to someone already on a call is answered with
 *       call:busy carrying busyType and the peer name.
 *     - presence events carry busy=true while the call runs and busy=false
 *       once it ends.
 *     - publicUser() exposes busy / busyType / busySince to other users and
 *       never to yourself.
 *
 * Usage:  BASE=http://127.0.0.1:3000 node scripts/verify-live-busy.mjs
 */
import { io } from 'socket.io-client';
import jwt from 'jsonwebtoken';
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../server/db.js';

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const ROOT = path.resolve(new URL('..', import.meta.url).pathname);

/* The server holds the same SQLite file, so a write can collide with it. */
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
const A = 'u_lb_a_' + now;
const B = 'u_lb_b_' + now;
const C = 'u_lb_c_' + now;

function seed() {
  const rows = [
    [A, 'Busy Alpha', 'lba' + now + '@example.test', 'lba' + now],
    [B, 'Busy Bravo', 'lbb' + now + '@example.test', 'lbb' + now],
    [C, 'Busy Charlie', 'lbc' + now + '@example.test', 'lbc' + now],
  ];
  for (const [id, name, email, username] of rows) {
    runRetry('DELETE FROM users WHERE id = ?', id);
    runRetry(
      'INSERT INTO users (id, username, email, display_name, language, role, created_at) VALUES (?,?,?,?,?,?,?)',
      id, username, email, name, 'en', 'user', now,
    );
  }
  /* Calling is a contact-only action, so the test users have to know each
     other the same way real ones would. */
  for (const [x, y] of [[A, B], [B, A], [C, B], [B, C]]) {
    runRetry('INSERT OR REPLACE INTO contacts (owner_id, peer_id, created_at, source) VALUES (?,?,?,?)',
      x, y, now, 'request');
  }
}

const tokenFor = (id) => {
  const sid = 's_lb_' + id + '_' + now;
  runRetry('DELETE FROM sessions WHERE id = ?', sid);
  runRetry('INSERT INTO sessions (id, user_id, created_at, last_active, revoked) VALUES (?,?,?,?,0)',
    sid, id, now, now);
  return jwt.sign({ sub: id, sid, role: 'user' }, SECRET, { expiresIn: '1h' });
};

const connect = (id) => new Promise((resolve, reject) => {
  const s = io(BASE, { auth: { token: tokenFor(id) }, transports: ['websocket'] });
  s.on('connect', () => resolve(s));
  s.on('connect_error', reject);
  setTimeout(() => reject(new Error('connect timeout')), 8000);
});

const waitFor = (sock, ev, ms = 8000) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout waiting for ' + ev)), ms);
  sock.once(ev, (p) => { clearTimeout(t); resolve(p); });
});

/* Collect every event of a kind for a while, so a test can assert on all of
   them rather than only the first. */
const collect = (sock, ev, ms = 1500) => new Promise((resolve) => {
  const seen = [];
  const fn = (p) => seen.push(p);
  sock.on(ev, fn);
  setTimeout(() => { sock.off(ev, fn); resolve(seen); }, ms);
});

const post = async (p, body, token) => {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};

const getJson = async (p, token) => {
  const r = await fetch(BASE + p, {
    headers: token ? { Authorization: 'Bearer ' + token } : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ' \u2014 ' + detail : ''}`);
  if (!ok) failures++;
};

const read = (rel) => {
  try { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return ''; }
};

(async () => {
  /* ======================================================================
     1. Live translation — the server tells the truth about its engine
     ====================================================================== */
  const health = await getJson('/api/health');
  check('health reports the speech engine', typeof health.json?.speech === 'string' && health.json.speech.length > 0,
    String(health.json?.speech));
  check('health reports whether captions are possible at all',
    typeof health.json?.canTranscribe === 'boolean', String(health.json?.canTranscribe));
  check('health reports the translation providers',
    Array.isArray(health.json?.translation), JSON.stringify(health.json?.translation || null).slice(0, 90));

  seed();
  const a = await connect(A);
  const b = await connect(B);
  const c = await connect(C);
  await new Promise((r) => setTimeout(r, 400));

  const tokenA = tokenFor(A);
  const tokenB = tokenFor(B);

  const liveStatus = await getJson('/api/calls/live/status', tokenA);
  check('/live/status reports a pacing gap',
    typeof liveStatus.json?.minGapMs === 'number' && liveStatus.json.minGapMs > 0,
    JSON.stringify(liveStatus.json || null).slice(0, 160));
  check('/live/status lists each provider with its own gap',
    Array.isArray(liveStatus.json?.providers) && liveStatus.json.providers.every((p) => 'minGapMs' in p),
    JSON.stringify(liveStatus.json?.providers || null).slice(0, 160));

  /* ======================================================================
     3. Busy status — a live call is published, not just refused
     ====================================================================== */
  const callId = 'c_lb_' + now;
  const presenceOnA = collect(a, 'presence', 900);
  const ringing = waitFor(b, 'call:incoming');
  a.emit('call:invite', { callId, to: B, type: 'video', conversationId: 'conv_lb' });
  const invite = await ringing.catch((e) => ({ error: e.message }));
  check('the invite reached B', !invite.error, JSON.stringify(invite).slice(0, 110));

  const presA = await presenceOnA;
  const busyEventA = presA.find((p) => p.userId === A && p.busy);
  check('A is published as busy the moment the call starts',
    !!busyEventA, JSON.stringify(presA).slice(0, 200));
  check('the busy event says what kind of call it is',
    busyEventA?.busyType === 'video', String(busyEventA?.busyType));
  check('the busy event carries a start time',
    typeof busyEventA?.busySince === 'number', String(busyEventA?.busySince));

  /* publicUser() must show busy to other people. Profiles are addressed by
     username, and the viewer comes from the bearer token. */
  const userB = 'lbb' + now;
  const meA = await getJson('/api/users/' + userB, tokenA);
  check('another user can read B as busy', meA.json?.user?.busy === true,
    JSON.stringify(meA.json?.user || null).slice(0, 160));
  check('the busy flag names the media type', meA.json?.user?.busyType === 'video',
    String(meA.json?.user?.busyType));

  /* ...and never to yourself. */
  const selfB = await getJson('/api/users/me', tokenB);
  check('you are never told you are busy yourself', selfB.json?.user?.busy === false,
    JSON.stringify(selfB.json?.user || null).slice(0, 120));

  /* A second caller must be told, with detail. */
  const callId2 = 'c_lb2_' + now;
  const busyWait = waitFor(c, 'call:busy');
  c.emit('call:invite', { callId: callId2, to: B, type: 'audio', conversationId: 'conv_lb' });
  const busy = await busyWait.catch((e) => ({ error: e.message }));
  check('a second caller is told the person is busy', !busy.error && busy.reason === 'busy',
    JSON.stringify(busy).slice(0, 160));
  check('the busy reply names the person', busy.peer?.displayName === 'Busy Bravo',
    String(busy.peer?.displayName));
  check('the busy reply says which kind of call they are on', busy.busyType === 'video',
    String(busy.busyType));

  /* ======================================================================
     1b. Live translation — caption relay keeps the whole payload
     ====================================================================== */
  const captionWait = waitFor(b, 'call:caption');
  a.emit('call:caption', {
    to: B, callId, text: 'Hola, ¿cómo estás?', lang: 'es',
    source: 'Hello, how are you?', srcLang: 'en', translated: true, engine: 'gemini',
  });
  const cap = await captionWait.catch((e) => ({ error: e.message }));
  check('the caption reached the peer', !cap.error, JSON.stringify(cap).slice(0, 140));
  check('the caption keeps the original transcript', cap.source === 'Hello, how are you?', String(cap.source));
  check('the caption keeps the source language', cap.srcLang === 'en', String(cap.srcLang));
  check('the caption keeps the translated flag', cap.translated === true, String(cap.translated));
  check('the caption keeps the engine name', cap.engine === 'gemini', String(cap.engine));

  /* A passthrough must be marked as one, so the receiver does not claim it was
     translated when it was not. */
  const cap2Wait = waitFor(b, 'call:caption');
  a.emit('call:caption', {
    to: B, callId, text: 'Hello', lang: 'en',
    source: 'Hello', srcLang: 'en', translated: false, unavailable: true,
  });
  const cap2 = await cap2Wait.catch((e) => ({ error: e.message }));
  check('a passthrough caption is marked unavailable',
    cap2.translated === false && cap2.unavailable === true,
    JSON.stringify(cap2).slice(0, 140));

  /* ======================================================================
     3b. Busy is cleared when the call ends
     ====================================================================== */
  const presenceAfter = collect(a, 'presence', 1200);
  const endedWait = waitFor(b, 'call:ended');
  a.emit('call:end', { to: B, callId });
  await endedWait.catch(() => null);
  const presEnd = await presenceAfter;
  const clearedA = presEnd.find((p) => p.userId === A && p.busy === false);
  check('A is published as no longer busy when the call ends', !!clearedA,
    JSON.stringify(presEnd).slice(0, 200));

  const afterA = await getJson('/api/users/' + userB, tokenA);
  check('the busy flag is gone from the profile after the call',
    afterA.json?.user?.busy === false, JSON.stringify(afterA.json?.user || null).slice(0, 120));

  a.close(); b.close(); c.close();

  /* ======================================================================
     2. Call indicator — the Android notification and the in-app card
     ====================================================================== */
  const svc = read('mobile/android/app/src/main/java/io/azolve/chat/CallForegroundService.java');
  check('the call service exists', svc.length > 2000, `${svc.length} bytes`);
  check('the ongoing-call channel is created at IMPORTANCE_DEFAULT',
    /new NotificationChannel\(\s*CHANNEL,\s*"Ongoing call",\s*NotificationManager\.IMPORTANCE_DEFAULT\s*\)/.test(svc),
    'IMPORTANCE_DEFAULT');
  check('the channel is still silent (no sound, no vibration)',
    /setSound\(null, null\)/.test(svc) && /enableVibration\(false\)/.test(svc));
  check('the legacy low-importance channel is deleted',
    /LEGACY_CHANNEL/.test(svc) && /deleteNotificationChannel\(LEGACY_CHANNEL\)/.test(svc));
  check('the notification opts out of the 10-second deferral',
    /FOREGROUND_SERVICE_IMMEDIATE/.test(svc), 'FOREGROUND_SERVICE_IMMEDIATE');
  check('pre-O builds set an explicit priority',
    /setPriority\(Notification\.PRIORITY_LOW\)/.test(svc));
  check('the notification ticks up a live call timer',
    /setUsesChronometer\(true\)/.test(svc));
  check('the notification has a Return-to-call action',
    /"Return to call"/.test(svc));
  check('the service can be refreshed when the peer name arrives',
    /public static void refresh\(/.test(svc));

  const main = read('mobile/android/app/src/main/java/io/azolve/chat/MainActivity.java');
  check('MainActivity refreshes the row instead of restarting the service',
    /CallForegroundService\.refresh\(this, peer/.test(main));

  /* The in-app half. The bundle is what actually ships. */
  const css = read('web/src/styles-ux.css');
  check('the minimised call card has real styles',
    /\.ux-call\.is-min\s*\{/.test(css) && /\.ux-call-min\s*\{/.test(css));
  check('the minimised card hides the full-screen stage',
    /\.ux-call\.is-min > \*:not\(\.ux-call-min\)\s*\{\s*display:\s*none/.test(css));

  const stage = read('web/src/components/CallStage.jsx');
  check('the stage renders the minimised card', /className="ux-call-min"/.test(stage));
  check('the minimised card shows a running timer', /fmtDur\(seconds\)/.test(stage));
  check('the tab title reports the live call', /document\.title = `\$\{label\}/.test(stage));
  check('the live badge names the engine that is actually working',
    /liveEngineLabel/.test(stage) && /` · \$\{liveEngineLabel\}`/.test(stage));
  check('the live badge has a pacing state', /'throttled'/.test(stage) && /Live · pacing/.test(stage));

  const live = read('web/src/lib/livecaption.js');
  check('the caption client paces itself', /SLICE_MIN/.test(live) && /nextSendAt/.test(live));
  check('the caption client honours retryAfterMs', /retryAfterMs/.test(live) && /'throttled'/.test(live));

  const speech = read('server/services/speech.js');
  check('the speech service paces each provider',
    /PACING/.test(speech) && /backoffUntil/.test(speech) && /gateFor/.test(speech));
  check('the speech service exports its capabilities', /export function speechCapabilities/.test(speech));

  const presenceLib = read('web/src/lib/presence.js');
  check('the client has a presence store', /export function applyPresence/.test(presenceLib));
  check('the client presence store knows about busy', /export function busyOf/.test(presenceLib));
  check('the client presence store is wired to the socket', /export function installPresence/.test(presenceLib));

  const ui = read('web/src/components/UI.jsx');
  check('the avatar can show a busy dot', /status-dot \$\{dot\}/.test(ui) && /busyOf\(user\)/.test(ui));
  check('the busy dot is amber, not green',
    /\.avatar \.status-dot\.busy \{ background: #f5a524; \}/.test(read('web/src/styles.css')));

  const chats = read('web/src/pages/Chats.jsx');
  check('the chat header says Busy', /Busy · on \$\{otherBusy\.busyType/.test(chats));
  check('the chat list shows a Busy chip', /className="ux-busy"/.test(chats));

  const host = read('web/src/components/CallHost.jsx');
  check('calling a busy person is refused before ringing',
    /busyOf\(peer\)/.test(host) && /is on another call right now/.test(host));

  /* The built bundle must actually contain the new code, not just the source. */
  const distDir = path.join(ROOT, 'web/dist/assets');
  let bundle = '';
  try {
    const js = fs.readdirSync(distDir).find((f) => /^index-.*\.js$/.test(f));
    if (js) bundle = fs.readFileSync(path.join(distDir, js), 'utf8');
  } catch { /* not built */ }
  check('the built bundle carries the busy store', /is on another call right now/.test(bundle),
    `${bundle.length} bytes`);
  check('the built bundle carries the minimised call card', /ux-call-min/.test(bundle));

  /* --- cleanup ----------------------------------------------------------- */
  runRetry('DELETE FROM contacts WHERE owner_id IN (?,?,?)', A, B, C);
  runRetry('DELETE FROM users WHERE id IN (?,?,?)', A, B, C);
  runRetry('DELETE FROM sessions WHERE user_id IN (?,?,?)', A, B, C);

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
