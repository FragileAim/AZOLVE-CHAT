#!/usr/bin/env node
/**
 * Measure live-caption accuracy and latency against a running server.
 *
 * This is the honest counterpart to the static checks: it posts real spoken
 * audio to /api/calls/live/listen and reports what actually came back, how long
 * it took, and whether the negative cases (silence, room noise) produced an
 * invented transcript.
 *
 *   node scripts/measure-caption-quality.mjs [baseUrl]
 *
 * Exits non-zero if any hard requirement fails, so it can gate a release.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, 'fixtures');
const BASE = (process.argv[2] || process.env.BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');

const manifest = JSON.parse(fs.readFileSync(path.join(FIX, 'manifest.json'), 'utf8'));

async function api(p, body, token) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${p} -> ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}

async function login() {
  const email = `cap.${Date.now()}@azolve.test`;
  const start = await api('/api/auth/email/start', { email, displayName: 'Caption Probe' });
  const code = start.deliveryCode;
  if (!code) throw new Error('server did not echo a delivery code (is ECHO_OTP on?)');
  const out = await api('/api/auth/email/verify', { userId: start.userId, code });
  const token = out.token || out.accessToken;
  if (!token) throw new Error('no token in verify response: ' + JSON.stringify(out).slice(0, 200));
  return token;
}

async function listen(token, file, { targetLang, sourceLang, context }) {
  const buf = fs.readFileSync(path.join(FIX, file));
  const fd = new FormData();
  fd.append('audio', new Blob([buf], { type: 'audio/wav' }), file);
  fd.append('targetLang', targetLang);
  if (sourceLang) fd.append('sourceLang', sourceLang);
  if (context) fd.append('context', JSON.stringify(context));

  const t0 = performance.now();
  const r = await fetch(BASE + '/api/calls/live/listen', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  });
  const ms = performance.now() - t0;
  const j = await r.json().catch(() => ({}));
  return { ms, out: j };
}

/* The real client paces itself off `retryAfterMs` instead of giving up on a
   slice. Do the same here, so a rate-limit hint is measured as latency rather
   than counted as a missing sentence. */
async function listenPaced(token, file, opts, attempts = 4) {
  let total = 0;
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    const { ms, out } = await listen(token, file, opts);
    total += ms;
    last = out;
    if (out?.reason !== 'throttled') return { ms: Math.round(total), out };
    const wait = Math.min(6000, Number(out.retryAfterMs) || 1000);
    await new Promise(r => setTimeout(r, wait));
  }
  return { ms: Math.round(total), out: last };
}

/* Loose word recall: how many of the expected keywords appear in the transcript,
   in either the original script or a Latin transliteration. */
function recall(text, keywords) {
  const t = String(text || '').toLowerCase();
  let hit = 0;
  for (const k of keywords) if (t.includes(String(k).toLowerCase())) hit += 1;
  return keywords.length ? hit / keywords.length : 1;
}

const rows = [];
let failures = 0;

const token = await login();
console.log(`\nLive caption measurement against ${BASE}\n`);

const status = await fetch(BASE + '/api/calls/live/status', {
  headers: { Authorization: `Bearer ${token}` },
}).then(r => r.json());
console.log(`engine: ${status.speechEngine}   canTranscribe: ${status.canTranscribe}\n`);

console.log('  clip            target   latency   source                              translated');
console.log('  ' + '-'.repeat(100));

for (const m of manifest) {
  const isNeg = m.expect === 'no-speech';
  const targetLang = m.id.startsWith('hi_') ? 'en' : 'hi';
  const { ms, out } = await listenPaced(token, `${m.id}.wav`, {
    targetLang,
    sourceLang: m.id.startsWith('hi_') ? 'hi' : 'en',
  });

  const source = String(out.source || '');
  const translated = String(out.translated || '');
  const shown = source.length > 36 ? source.slice(0, 35) + '…' : source;

  console.log(
    `  ${m.id.padEnd(14)} ${String(targetLang).padEnd(7)} ${String(Math.round(ms) + 'ms').padEnd(9)} `
    + `${(shown || (out.reason ? `[${out.reason}]` : '[empty]')).padEnd(36)} ${translated.slice(0, 34)}`,
  );

  if (isNeg) {
    /* The whole point: silence must not become words. */
    if (source.trim()) {
      console.log(`      FAIL  invented a transcript on ${m.id}: "${source.slice(0, 80)}"`);
      failures += 1;
    } else {
      console.log(`      ok    no speech invented (reason: ${out.reason || 'empty'})`);
    }
  } else {
    const r = recall(source, m.keywords);
    const ok = r >= 0.6 && translated.trim() && out.ok;
    if (!ok) failures += 1;
    console.log(
      `      ${ok ? 'ok  ' : 'FAIL'}  keyword recall ${(r * 100).toFixed(0)}%`
      + `${translated.trim() ? '' : '  (no translation)'}`
      + `${out.ok ? '' : '  reason=' + out.reason}`,
    );
  }

  rows.push({ id: m.id, ms: Math.round(ms), source, translated, reason: out.reason, engine: out.engine });
}

const spoken = rows.filter(r => !r.id.includes('silence') && !r.id.includes('noise'));
const lat = spoken.map(r => r.ms).sort((a, b) => a - b);
const p50 = lat.length ? lat[Math.floor(lat.length / 2)] : 0;
const worst = lat.length ? lat[lat.length - 1] : 0;

console.log(`\n  server-side latency  p50 ${p50}ms   worst ${worst}ms`);
console.log(`  (add the client's slice wait to get what the user perceives)\n`);

fs.writeFileSync(
  path.join(HERE, 'fixtures', 'last-run.json'),
  JSON.stringify({ at: new Date().toISOString(), base: BASE, status, rows }, null, 2),
);

if (failures) {
  console.log(`  ${failures} requirement(s) failed\n`);
  process.exit(1);
}
console.log('  all caption requirements passed\n');
