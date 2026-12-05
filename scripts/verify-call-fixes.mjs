/**
 * End-to-end proof of the Request 14 call fixes, against the real server and
 * the real database. No mocks.
 *
 *  1. A ringing call reports state "ringing" to /api/push/call-state.
 *  2. Declining with {callId, deviceToken} (no decline token) actually ends the
 *     call server-side, and the caller is told.
 *  3. A device token that does not belong to the callee cannot decline.
 *  4. A call hung up by the caller reports a terminal state, so the callee's
 *     screen closes instead of ringing for 45 seconds.
 */
import { io } from 'socket.io-client';
import { run } from '../server/db.js';
import jwt from 'jsonwebtoken';


const BASE = process.env.BASE || 'http://127.0.0.1:3999';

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
const callerId = 'u_test_caller';
const calleeId = 'u_test_callee';
const calleeDevice = 'test-device-token-' + now;

function seed() {
  for (const [id, name, email] of [
    [callerId, 'Test Caller', 'caller' + now + '@example.test'],
    [calleeId, 'Test Callee', 'callee' + now + '@example.test'],
  ]) {
    runRetry('DELETE FROM users WHERE id = ?', id);
    runRetry(
      'INSERT INTO users (id, username, email, display_name, language, role, created_at) VALUES (?,?,?,?,?,?,?)',
      id, 'u' + id.slice(-6), email, name, 'en', 'user', now,
    );
  }
  runRetry('DELETE FROM contacts WHERE owner_id IN (?,?)', callerId, calleeId);
  runRetry('INSERT OR REPLACE INTO contacts (owner_id, peer_id, created_at, source) VALUES (?,?,?,?)',
    callerId, calleeId, now, 'request');
  runRetry('INSERT OR REPLACE INTO contacts (owner_id, peer_id, created_at, source) VALUES (?,?,?,?)',
    calleeId, callerId, now, 'request');
  runRetry('DELETE FROM device_tokens WHERE token = ?', calleeDevice);
  runRetry('INSERT INTO device_tokens (token, user_id, platform, ua, created_at) VALUES (?,?,?,?,?)',
    calleeDevice, calleeId, 'android', 'test', now);
}

const tokenFor = (id) => {
  const sid = 's_test_' + id + '_' + now;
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

const post = async (path, body) => {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};

const getJson = async (path) => {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json().catch(() => null) };
};

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${detail ? ' \u2014 ' + detail : ''}`);
  if (!ok) failures++;
};

(async () => {
  seed();
  const caller = await connect(callerId);
  const callee = await connect(calleeId);
  await new Promise((r) => setTimeout(r, 400));

  /* --- 1. invite, and the state the native screen polls ------------------ */
  const callId = 'c_test_' + now;
  const ringing = waitFor(callee, 'call:incoming');
  caller.emit('call:invite', { callId, to: calleeId, type: 'audio', conversationId: 'conv_test' });
  const invite = await ringing.catch((e) => ({ error: e.message }));
  check('call:incoming reached the callee', !invite.error, JSON.stringify(invite).slice(0, 120));

  const s1 = await getJson('/api/push/call-state?callId=' + callId);
  check('call-state says ringing while the call rings', s1.json?.state === 'ringing', JSON.stringify(s1.json));

  /* --- 2. decline with only the device token (issue 6) ------------------- */
  const declined = waitFor(caller, 'call:declined');
  const d = await post('/api/push/decline', { callId, deviceToken: calleeDevice });
  check('decline by device token is accepted', d.status === 200 && d.json?.ok === true, JSON.stringify(d.json));

  const dc = await declined.catch((e) => ({ error: e.message }));
  check('caller was told the call was declined', !dc.error, JSON.stringify(dc).slice(0, 140));

  const s2 = await getJson('/api/push/call-state?callId=' + callId);
  check('call-state is no longer ringing after decline', s2.json?.state !== 'ringing', JSON.stringify(s2.json));

  /* --- 3. a device token may not decline a call that is not its own ------ */
  const bad = await post('/api/push/decline', { callId: 'c_other_' + now, deviceToken: calleeDevice });
  check('decline of an unknown call is refused', bad.status === 401, JSON.stringify(bad.json));

  /* --- 4. caller hangs up: the callee must learn the call is over -------- */
  const callId2 = 'c_test2_' + now;
  const ringing2 = waitFor(callee, 'call:incoming');
  caller.emit('call:invite', { callId: callId2, to: calleeId, type: 'video', conversationId: 'conv_test' });
  await ringing2.catch(() => null);
  await new Promise((r) => setTimeout(r, 300));

  const ended = waitFor(callee, 'call:ended');
  caller.emit('call:end', { to: calleeId, callId: callId2 });
  const st = await ended.catch((e) => ({ error: e.message }));
  check('callee was told the call ended', !st.error && st.callId === callId2, JSON.stringify(st).slice(0, 140));

  const s3 = await getJson('/api/push/call-state?callId=' + callId2);
  check('call-state is terminal after hangup', s3.json?.state !== 'ringing', JSON.stringify(s3.json));

  caller.close();
  callee.close();

  /* --- cleanup ----------------------------------------------------------- */
  runRetry('DELETE FROM device_tokens WHERE token = ?', calleeDevice);
  runRetry('DELETE FROM contacts WHERE owner_id IN (?,?)', callerId, calleeId);
  runRetry('DELETE FROM users WHERE id IN (?,?)', callerId, calleeId);

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
