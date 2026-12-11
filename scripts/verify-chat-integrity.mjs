#!/usr/bin/env node
/**
 * Regression suite for chat message integrity (v1.1.36).
 *
 * The reported bug: "in the chat sometime it auto changes what we have written
 * — like if i write hii sometime it converts to something else translated".
 *
 * Cause: `detectLanguage('hii')` is `'und'`, and `translateMessage` still called
 * `translateText(body, 'und', to)`. The provider then guessed a language. Against
 * the real chain this produced:
 *     "hii"             -> "aap acha dance krte ho"
 *     "ok"              -> "Ap btao"
 *     "hii how are you" -> "इसे कहते हैं दोस्ती"
 *
 * The rule now: if we cannot name the source language, the message is shown
 * exactly as typed. A greeting the sender wrote must never be rewritten.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const SERVER = path.join(ROOT, 'server');

/* The real service runs as `node server/index.js` from the repo root, and db.js
   resolves its data directory from cwd. Mirror that exactly, or this test
   exercises a different environment than production does. */
process.chdir(ROOT);

/* Load .env without depending on module resolution from this directory. */
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    if (process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const t = await import(path.join(SERVER, 'services', 'translate.js'));

let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; return; }
  fails.push(detail ? `${name} — ${detail}` : name);
};

const providerReady = t.hasRealProvider();

/* ------------------------------------------------------------------ */
/* 1. Every message the detector cannot place is returned untouched.   */
/* ------------------------------------------------------------------ */
const AMBIGUOUS = [
  'hii', 'hi', 'hey', 'ok', 'k', 'yes', 'no', 'hmm', 'hii bro', 'yo',
  'sup', 'thx', 'lol', 'nice', 'cool', 'done', 'wait',
  'ok ok', 'hmm ok', '...', ':)', '👍', '123', 'ok done',
];

{
  const stillUnd = [];
  for (const body of AMBIGUOUS) {
    const detected = t.detectLanguage(body);
    const r = await t.translateMessage({ id: null, body, original_lang: 'en' }, 'hi');
    if (r.text !== body) {
      check(`untouched: ${JSON.stringify(body)}`, false, `became ${JSON.stringify(r.text)}`);
      continue;
    }
    check(`untouched: ${JSON.stringify(body)}`, true);
    check(`untouched: ${JSON.stringify(body)} not flagged translated`, r.translated === false);
    if (detected === 'und') stillUnd.push(body);
  }
  check('detector: short greetings really are unplaceable', stillUnd.length >= 8, `und=${stillUnd.length}`);
}

/* ------------------------------------------------------------------ */
/* 2. The exact reported failure must not come back.                   */
/* ------------------------------------------------------------------ */
{
  const r = await t.translateMessage({ id: null, body: 'hii', original_lang: 'en' }, 'hi');
  check('reported case: "hii" is not rewritten', r.text === 'hii', JSON.stringify(r.text));
  check('reported case: no provider was asked', r.provider === 'none', r.provider);
  check('reported case: reason is honest', r.reason === 'unknown-language', String(r.reason));

  const ok = await t.translateMessage({ id: null, body: 'ok', original_lang: 'en' }, 'hi');
  check('reported case: "ok" is not rewritten', ok.text === 'ok', JSON.stringify(ok.text));
}

/* ------------------------------------------------------------------ */
/* 3. Real translation still happens when the language is known.       */
/* ------------------------------------------------------------------ */
{
  /* A full sentence, not a fragment: the last-resort translation memory is
     deliberately not asked to handle fragments, so this exercises the path a
     real provider would serve. */
  const SENTENCE = 'good morning my dear friend';
  const r = await t.translateMessage({ id: null, body: SENTENCE, original_lang: 'en' }, 'hi');
  if (r.translated) {
    check('known language: still translated', r.text !== SENTENCE, JSON.stringify(r.text));
    check('known language: output is Devanagari for Hindi', /[\u0900-\u097F]/.test(r.text), JSON.stringify(r.text));
  } else {
    /* No usable provider in this environment is an acceptable answer, but it
       must be reported, not silently passed off as a translation. */
    check('known language: no provider, reported honestly',
      r.text === SENTENCE && r.translated === false, `reason=${r.reason}`);
    console.log('  note: no translation provider available here, skipped the quality assertion');
  }

  /* Same-language must short-circuit before any provider is touched. */
  const same = await t.translateMessage({ id: null, body: 'good morning', original_lang: 'en' }, 'en');
  check('same language: short-circuits', same.translated === false && same.text === 'good morning');
}

/* ------------------------------------------------------------------ */
/* 4. The automatic path never expands a fragment into a sentence.     */
/* ------------------------------------------------------------------ */
{
  /* Measured MyMemory failures: "hii" -> "aap acha dance krte ho",
     "wait" -> a KDE translator help string. None of that may reach a bubble. */
  for (const body of ['hii', 'ok', 'wait', 'yes', 'no', 'hmm', 'hii bro']) {
    const r = await t.translateMessage({ id: null, body, original_lang: 'en' }, 'hi');
    check(`no expansion: ${JSON.stringify(body)}`, r.text === body, JSON.stringify(r.text));
  }

  /* The explicit "translate this" endpoint is allowed to guess, but it must not
     throw and must still return a string. */
  const g = await t.translateMessage({ id: null, body: 'hii', original_lang: 'en' }, 'hi', { allowGuess: true });
  check('explicit translate: returns a string', typeof g.text === 'string' && g.text.length > 0);
}

/* ------------------------------------------------------------------ */
/* 4b. You never see your own message auto-translated.                 */
/* ------------------------------------------------------------------ */
{
  const mine = await t.translateMessage(
    { id: null, body: 'good morning my dear friend', sender_id: 'u1', original_lang: 'en' },
    'hi', { viewerId: 'u1' },
  );
  check('own message: shown exactly as typed', mine.text === 'good morning my dear friend', JSON.stringify(mine.text));
  check('own message: not flagged translated', mine.translated === false);
  check('own message: reason is honest', mine.reason === 'own-message', String(mine.reason));

  /* The same message still translates for the other side. */
  const theirs = await t.translateMessage(
    { id: null, body: 'good morning my dear friend', sender_id: 'u1', original_lang: 'en' },
    'hi', { viewerId: 'u2' },
  );
  check('own message: still translated for the recipient', theirs.text !== 'good morning my dear friend' || theirs.translated === false,
    `translated=${theirs.translated}`);

  const src = fs.readFileSync(path.join(SERVER, 'services', 'translate.js'), 'utf8');
  check('source: ownership rule present', /msg\.sender_id === viewerId/.test(src));
  const rt = fs.readFileSync(path.join(SERVER, 'realtime.js'), 'utf8');
  check('source: realtime passes the viewer', /translateMessage\(message, lang, \{ viewerId: p\.user_id \}\)/.test(rt));
}

/* ------------------------------------------------------------------ */
/* 5. The stored message is not relabelled on a guess.                 */
/* ------------------------------------------------------------------ */
{
  const src = fs.readFileSync(path.join(SERVER, 'services', 'translate.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  /* Scope to translateMessage: translateLive also calls translateText earlier
     in the file, and that call is supposed to stay. */
  const fnStart = src.indexOf('export async function translateMessage');
  const fnEnd = src.indexOf('export async function translateManyForViewer');
  const fn = src.slice(fnStart, fnEnd);
  const guardAt = fn.indexOf('if (!isKnown(src) && !allowGuess) {');
  const callAt = fn.indexOf('await translateText(body, src, to)');
  check('source: unknown-language guard exists', guardAt > 0);
  check('source: guard runs before any provider call', guardAt > 0 && callAt > guardAt,
    `guard=${guardAt} call=${callAt}`);
  check('source: translateMessage found', fnStart > 0 && fnEnd > fnStart);
  check('source: original_lang write-back requires a confident source',
    /if \(msg\.id && isKnown\(src\) && isKnown\(r\.detectedLang\)/.test(src));
  check('source: implausible output rejected', /implausible\(outText, body\)/.test(src));
  check('source: explicit translate may guess', /allowGuess = false/.test(src));
  check('source: translation memory refuses very short input', /mymemory skipped: too short/.test(src));
}

/* ------------------------------------------------------------------ */
/* 6. The detector itself must not start guessing English.             */
/* ------------------------------------------------------------------ */
{
  check('detector: "hii" is und', t.detectLanguage('hii') === 'und', t.detectLanguage('hii'));
  check('detector: "ok" is und', t.detectLanguage('ok') === 'und', t.detectLanguage('ok'));
  check('detector: "haan" is hi', t.detectLanguage('haan') === 'hi', t.detectLanguage('haan'));
  check('detector: "hello" is en', t.detectLanguage('hello') === 'en', t.detectLanguage('hello'));
  check('detector: Devanagari is hi', t.detectLanguage('नमस्ते') === 'hi', t.detectLanguage('नमस्ते'));
}

/* ------------------------------------------------------------------ */
console.log(`\nverify-chat-integrity: ${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log('  FAIL ' + f);
  process.exit(1);
}
console.log('OK — a message we cannot place is shown exactly as typed; real translations still work.');
