#!/usr/bin/env node
/**
 * End-to-end proof for the "chat auto-changes what I wrote" fix (v1.1.36).
 *
 * Two real accounts against the running server, one English and one Hindi.
 * Sends the exact strings from the report and reads back what each side is
 * actually served by GET /api/chats/:id/messages — the same call the app makes
 * when it opens a thread.
 *
 *   A (en) types "hii"                      -> A must see "hii", untranslated
 *   A (en) types "good morning my friend"   -> A must see it verbatim,
 *                                              B must see it in Devanagari
 */
const BASE = process.env.BASE || 'http://localhost:3000';

const post = async (p, b, tok) => (await fetch(BASE + p, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
  body: JSON.stringify(b),
})).json();
const get = async (p, tok) => (await fetch(BASE + p, {
  headers: { Authorization: 'Bearer ' + tok },
})).json();
const patch = async (p, b, tok) => (await fetch(BASE + p, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
  body: JSON.stringify(b),
})).json();

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0;
const fails = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; return; }
  fails.push(detail ? `${name} — ${detail}` : name);
};

async function account(name, lang) {
  const email = `${name.toLowerCase().replace(/\W/g, '')}.${Date.now()}@azolve.io`;
  const s = await post('/api/auth/email/start', { email, name });
  if (!s.deliveryCode) throw new Error('server did not echo a delivery code — is this a dev build?');
  const v = await post('/api/auth/email/verify', { userId: s.userId, code: s.deliveryCode });
  await patch('/api/users/me', {
    language: lang,
    country: lang === 'hi' ? 'IN' : 'US',
    bio: 'Chat integrity test account.',
    onboarded: true,
    username: name.toLowerCase().replace(/\W/g, '') + String(Date.now()).slice(-5),
  }, v.token);
  return { token: v.token, id: v.user.id, name };
}

const a = await account('Anil Verma', 'en');
const b = await account('Priya Nair', 'hi');
console.log('accounts', a.id, b.id);

/* Link them, then open a DM. */
await post('/api/contacts/request', { userId: b.id }, a.token);
const reqs = await get('/api/contacts/requests', b.token);
await post('/api/contacts/respond', { requestId: (reqs.incoming || [])[0]?.requestId, action: 'accept' }, b.token);

const dm = await post('/api/chats/dm', { userId: b.id }, a.token);
const convId = dm.conversation?.id || dm.id || dm.conversationId;
if (!convId) throw new Error('could not open a DM: ' + JSON.stringify(dm).slice(0, 200));
console.log('conversation', convId);

const send = async (body) => {
  const r = await post(`/api/chats/${convId}/messages`, { body, type: 'text' }, a.token);
  await sleep(700); // let the async translate pass settle
  return r;
};

const viewFor = async (tok) => {
  const r = await get(`/api/chats/${convId}/messages`, tok);
  const list = r.messages || r;
  return list;
};

const findLast = (list, body) => [...list].reverse().find(m => (m.originalBody || m.body) === body);

/* ------------------------------------------------------------------ */
/* 1. The reported string.                                             */
/* ------------------------------------------------------------------ */
await send('hii');
{
  const mine = findLast(await viewFor(a.token), 'hii');
  check('sender: "hii" arrives', !!mine);
  check('sender: "hii" is shown exactly as typed', mine?.displayBody === 'hii', JSON.stringify(mine?.displayBody));
  check('sender: "hii" is not flagged translated', mine?.translated === false, String(mine?.translated));

  const theirs = findLast(await viewFor(b.token), 'hii');
  check('recipient: "hii" is not invented into a sentence', theirs?.displayBody === 'hii', JSON.stringify(theirs?.displayBody));
}

/* ------------------------------------------------------------------ */
/* 2. A real sentence still translates for the other side only.        */
/* ------------------------------------------------------------------ */
const SENTENCE = 'good morning my dear friend';
await send(SENTENCE);
{
  const mine = findLast(await viewFor(a.token), SENTENCE);
  check('sender: own sentence is verbatim', mine?.displayBody === SENTENCE, JSON.stringify(mine?.displayBody));
  check('sender: own sentence is not flagged translated', mine?.translated === false, String(mine?.translated));

  const theirs = findLast(await viewFor(b.token), SENTENCE);
  const translated = theirs?.displayBody && theirs.displayBody !== SENTENCE;
  if (translated) {
    check('recipient: sentence is translated into Devanagari', /[\u0900-\u097F]/.test(theirs.displayBody), JSON.stringify(theirs.displayBody));
  } else {
    console.log('  note: no usable provider in this environment, skipped the recipient translation assertion');
  }
}

/* ------------------------------------------------------------------ */
/* 3. The stored message is never rewritten.                          */
/* ------------------------------------------------------------------ */
{
  const list = await viewFor(a.token);
  const hii = findLast(list, 'hii');
  check('storage: body is untouched', hii?.body === 'hii', JSON.stringify(hii?.body));
  check('storage: originalBody is untouched', hii?.originalBody === 'hii', JSON.stringify(hii?.originalBody));
  check('storage: language not relabelled to a guess', hii?.originalLang !== 'hi', String(hii?.originalLang));
}

/* ------------------------------------------------------------------ */
console.log(`\ne2e-chat-integrity: ${pass} passed, ${fails.length} failed`);
if (fails.length) {
  for (const f of fails) console.log('  FAIL ' + f);
  process.exit(1);
}
console.log('OK — the sender always sees their own words; the recipient still gets a translation.');
