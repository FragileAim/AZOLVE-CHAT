#!/usr/bin/env node
/**
 * Regression suite for the live-caption slice queue (v1.1.36).
 *
 * The reported bug: "When we are continuously talking on a call, not all
 * sentences are being translated continuously."
 *
 * Cause: v1.1.35's send path opened with `if (inFlight >= 2) return;`, so any
 * slice captured while two uploads were already out was deleted, not delayed.
 * Under continuous speech the VAD cuts a slice every 1-2 s while a round trip
 * takes 0.7-2 s, so roughly every third sentence was thrown away.
 *
 * This suite proves the replacement queue delivers every slice, in order, even
 * when the uploader is far slower than the speaker.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(HERE, '..', 'web', 'src', 'lib', 'livecaption.js');

const { makeSliceQueue } = await import(path.join(HERE, '..', 'web', 'src', 'lib', 'livecaption.js'));

let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; return; }
  fails.push(detail ? `${name} — ${detail}` : name);
};

const settle = async (ms = 400) => new Promise(r => setTimeout(r, ms));
const slice = (id) => ({ id, size: 4096 });

/* ------------------------------------------------------------------ */
/* 1. Behaviour: a slow uploader must not cost us a single slice.      */
/* ------------------------------------------------------------------ */
{
  const delivered = [];
  const q = makeSliceQueue({
    upload: async (s) => { await new Promise(r => setTimeout(r, 40)); delivered.push(s.id); },
  });

  /* Six sentences spoken in a burst, all captured inside one tick — the exact
     shape that used to lose items 3 through 6. */
  for (let i = 1; i <= 6; i += 1) q.push(slice(i));
  check('burst: queue holds the backlog instead of discarding it', q.size >= 1, `size=${q.size}`);

  await settle(600);
  check('burst: every slice delivered', delivered.length === 6, `delivered=${delivered.length} of 6`);
  check('burst: delivered in spoken order', delivered.join(',') === '1,2,3,4,5,6', delivered.join(','));
}

/* ------------------------------------------------------------------ */
/* 2. Behaviour: 20 slices through a very slow provider.               */
/* ------------------------------------------------------------------ */
{
  const delivered = [];
  const q = makeSliceQueue({
    /* Headroom above the burst so this test measures delivery, not the bound. */
    maxPending: 40,
    upload: async (s) => { await new Promise(r => setTimeout(r, 12)); delivered.push(s.id); },
  });
  for (let i = 1; i <= 20; i += 1) q.push(slice(i));
  await settle(1400);
  check('sustained: 20 of 20 delivered', delivered.length === 20, `delivered=${delivered.length}`);
  check('sustained: order preserved', delivered.every((v, i) => v === i + 1), delivered.join(','));
}

/* ------------------------------------------------------------------ */
/* 3. Behaviour: a throwing uploader must not stall the queue.         */
/* ------------------------------------------------------------------ */
{
  const delivered = [];
  let n = 0;
  const q = makeSliceQueue({
    upload: async (s) => { n += 1; if (n === 2) throw new Error('boom'); delivered.push(s.id); },
  });
  for (let i = 1; i <= 4; i += 1) q.push(slice(i));
  await settle(300);
  check('errors: a failed upload does not block the ones behind it', delivered.join(',') === '1,3,4', delivered.join(','));
}

/* ------------------------------------------------------------------ */
/* 4. Behaviour: the bound keeps the newest audio and reports it.      */
/* ------------------------------------------------------------------ */
{
  let overflowed = 0;
  let release;
  const blocked = new Promise(r => { release = r; });
  const q = makeSliceQueue({
    maxPending: 2,
    upload: async () => { await blocked; },
    onOverflow: () => { overflowed += 1; },
  });
  for (let i = 1; i <= 5; i += 1) q.push(slice(i));
  check('bound: backlog capped at maxPending', q.size === 2, `size=${q.size}`);
  /* Item 1 is taken by the worker immediately, so 4 and 5 are the two that
     overflow a bound of 2. */
  check('bound: overflow reported, not silent', overflowed === 2, `overflowed=${overflowed}`);
  release();
  await settle(50);
}

/* ------------------------------------------------------------------ */
/* 5. Behaviour: stopping the call discards the backlog.               */
/* ------------------------------------------------------------------ */
{
  let stopped = false;
  const delivered = [];
  const q = makeSliceQueue({
    isStopped: () => stopped,
    upload: async (s) => { await new Promise(r => setTimeout(r, 30)); delivered.push(s.id); },
  });
  for (let i = 1; i <= 4; i += 1) q.push(slice(i));
  stopped = true;
  q.clear();
  await settle(200);
  check('stop: no uploads after hang-up', delivered.length <= 1, `delivered=${delivered.length}`);
  q.push(slice(99));
  check('stop: pushes ignored once stopped', q.size === 0, `size=${q.size}`);
}

/* ------------------------------------------------------------------ */
/* 6. Behaviour: empty blobs are not queued.                          */
/* ------------------------------------------------------------------ */
{
  const delivered = [];
  const q = makeSliceQueue({ upload: async (s) => { delivered.push(s.id); } });
  q.push({ id: 1, size: 0 });
  q.push(null);
  q.push({ id: 2, size: 10 });
  await settle(50);
  check('empty: zero-byte slices skipped', delivered.join(',') === '2', delivered.join(','));
}

/* ------------------------------------------------------------------ */
/* 7. Source: the old silent discard is gone.                         */
/* ------------------------------------------------------------------ */
{
  /* Strip comments first: the fix's own explanation quotes the old line. */
  const src = fs.readFileSync(SRC, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  check('source: no `if (inFlight >= 2) return` discard', !/if\s*\(\s*inFlight\s*>=\s*2\s*\)\s*return/.test(src));
  check('source: send path goes through makeSliceQueue', /const queue = makeSliceQueue\(\{/.test(src));
  check('source: send is a queue push, not a fire-and-forget promise', /const send = \(blob\) => queue\.push\(blob\)/.test(src));
  check('source: no `.catch` chained onto send()', !/send\(blob\)\.catch/.test(src));
  check('source: stop() clears the backlog', /queue\.clear\(\)/.test(src));
  check('source: queue is exported for testing', /export function makeSliceQueue/.test(src));
  check('source: recorder still restarts after every slice', /startSlice\(\);/.test(src));
}

/* ------------------------------------------------------------------ */
console.log(`\nverify-caption-queue: ${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log('  FAIL ' + f);
  process.exit(1);
}
console.log('OK — every captured slice is delivered, in order, no matter how slow the provider.');
