/* Reproduces a real two-party WebRTC call in two headless pages, each with a
   fake camera and microphone so getUserMedia() actually succeeds - the one
   condition the earlier single-page probe could not create. Captures every
   console message, every uncaught exception and a screenshot of the call
   stage, so a black screen shows up as a real finding instead of a guess. */
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import fs from 'node:fs';

const CHROME = '/root/.cache/ms-playwright/chromium_headless_shell-1217/chrome-headless-shell-linux64/chrome-headless-shell';
const PORT = 9351;
const OUT = '/workspace/.screenshots';
const BASE = process.env.BASE || 'http://localhost:3000';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

const post = async (p, b, tok) => (await fetch(BASE + p, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
  body: JSON.stringify(b),
})).json();
const get = async (p, tok) => (await fetch(BASE + p, {
  headers: { Authorization: 'Bearer ' + tok },
})).json();

async function account(name, lang) {
  const email = `${name.toLowerCase().replace(/\W/g, '')}.${Date.now()}@azolve.io`;
  const s = await post('/api/auth/email/start', { email, name });
  const v = await post('/api/auth/email/verify', { userId: s.userId, code: s.deliveryCode });
  await fetch(BASE + '/api/users/me', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + v.token },
    body: JSON.stringify({
      language: lang,
      country: lang === 'hi' ? 'IN' : 'US',
      bio: 'Call diagnostic account.',
      onboarded: true,
      username: name.toLowerCase().replace(/\W/g, '') + String(Date.now()).slice(-5),
    }),
  });
  return { token: v.token, id: v.user.id, name };
}

const caller = await account('Rahul Mehta', 'en');
const callee = await account('Meera Kapoor', 'hi');
console.log('accounts', caller.id, callee.id);

await post('/api/contacts/request', { userId: callee.id }, caller.token);
const reqs = await get('/api/contacts/requests', callee.token);
const incoming = (reqs.incoming || [])[0];
await post('/api/contacts/respond', { requestId: incoming?.requestId, action: 'accept' }, callee.token);
const contacts = await get('/api/contacts', caller.token);
console.log('contacts ok:', (contacts.contacts || contacts || []).length);

/* ------------------------------- browser -------------------------------- */
const chrome = spawn(CHROME, [
  '--headless=new', `--remote-debugging-port=${PORT}`, '--no-sandbox', '--disable-gpu',
  '--hide-scrollbars', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
  '--autoplay-policy=no-user-gesture-required', '--user-data-dir=/tmp/cdp-black', 'about:blank',
], { stdio: 'ignore' });

let version;
for (let i = 0; i < 60 && !version; i++) {
  try { version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); } catch { }
  if (!version) await sleep(250);
}

async function newPage() {
  const r = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
  return r.json();
}

function attach(target) {
  const state = { errors: [], console: [], pageErrors: [], ws: null };
  return new Promise((resolve) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl, { maxRedirects: 0, perMessageDeflate: false });
    state.ws = ws;
    let id = 0; const waiting = new Map();
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') {
        state.errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
      }
      if (m.method === 'Runtime.consoleAPICalled') {
        const txt = (m.params.args || []).map(a => a.value ?? a.description ?? a.type).join(' ');
        state.console.push(`${m.params.type}: ${txt}`);
        if (m.params.type === 'error') state.pageErrors.push(txt);
      }
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        state.pageErrors.push(m.params.entry.text);
      }
    });
    ws.on('open', () => {
      const send = (method, params = {}) => new Promise((res, rej) => {
        const mid = ++id;
        waiting.set(mid, m => (m.error ? rej(new Error(m.error.message)) : res(m.result)));
        ws.send(JSON.stringify({ id: mid, method, params }));
      });
      state.send = send;
      resolve(state);
    });
  });
}

async function boot2(token, lang, hash) {
  const target = await newPage();
  const p = await attach(target);
  await p.send('Page.enable');
  await p.send('Runtime.enable');
  await p.send('Log.enable');
  await p.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try{localStorage.setItem('azolve.token', ${JSON.stringify(token)});localStorage.setItem('azolve.lang','${lang}');}catch(e){}`,
  });
  await p.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await p.send('Page.navigate', { url: `${BASE}/?splash=0${hash}` });
  await sleep(4500);
  return p;
}

const ev = async (p, e) => {
  const r = await p.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) return { __err: r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || '') };
  return r.result?.value;
};

const shot = async (p, name) => {
  const { data } = await p.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(`${OUT}/${name}`, Buffer.from(data, 'base64'));
  console.log('shot', name);
};

const dumpStage = async (p, label) => {
  const s = await ev(p, `(() => {
    const el = document.querySelector('.ux-call');
    if (!el) return { stage: false, body: document.body.innerText.slice(0, 200) };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      stage: true,
      cls: el.className,
      rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
      bg: cs.backgroundColor,
      z: cs.zIndex,
      text: (el.innerText || '').split(String.fromCharCode(10)).join(' | ').slice(0, 300),
      visibleKids: [...document.querySelectorAll('.ux-call > *')].map(k => ({
        cls: k.className, disp: getComputedStyle(k).display,
        r: (() => { const b = k.getBoundingClientRect(); return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)]; })(),
      })),
      videos: [...document.querySelectorAll('video')].map(v => ({
        cls: v.className, w: v.videoWidth, h: v.videoHeight, paused: v.paused,
        rs: v.readyState, src: !!v.srcObject,
      })),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      rootChildren: document.getElementById('root')?.children.length,
    };
  })()`);
  console.log(`STAGE[${label}]`, JSON.stringify(s, null, 1));
  return s;
};

/* ------------------------------- run ------------------------------------ */
const calleePage = await boot2(callee.token, 'hi', '#/home');
const callerPage = await boot2(caller.token, 'en', '#/home');

console.log('callee hash', await ev(calleePage, 'location.hash'));
console.log('caller hash', await ev(callerPage, 'location.hash'));

/* Give the two accounts a conversation so the Calls page lists the peer. */
const dm = await post('/api/chats/dm', { userId: callee.id }, caller.token);
console.log('dm', JSON.stringify(dm).slice(0, 200));

await ev(callerPage, "location.hash = '#/calls'");
await sleep(2500);
await shot(callerPage, 'black-01-caller-calls.png');

const started = await ev(callerPage, `(async () => {
  const hero = [...document.querySelectorAll('.ux-calls-hero button')];
  const audio = hero.find(b => /audio/i.test(b.innerText || ''));
  if (!audio) return { ok: false, step: 'hero', html: document.querySelector('.ux-calls-hero')?.innerText };
  audio.click();
  await new Promise(r => setTimeout(r, 1200));
  const people = [...document.querySelectorAll('.ux-person')];
  if (!people.length) return { ok: false, step: 'picker', body: document.body.innerText.slice(0, 300) };
  people[0].click();
  return { ok: true, who: people[0].innerText.split(String.fromCharCode(10))[0] };
})()`);
console.log('started', JSON.stringify(started));
await sleep(2500);
await dumpStage(callerPage, 'caller-ringing');
await shot(callerPage, 'black-02-caller-ringing.png');

await sleep(1500);
await dumpStage(calleePage, 'callee-incoming');
await shot(calleePage, 'black-03-callee-incoming.png');

const answered = await ev(calleePage, `(() => {
  const b = [...document.querySelectorAll('button')].find(x => /accept|answer/i.test(x.getAttribute('aria-label') || '') || /accept|answer/i.test(x.innerText || ''));
  if (!b) return { ok: false, labels: [...document.querySelectorAll('button')].map(x => (x.innerText || x.getAttribute('aria-label') || '').trim()).filter(Boolean).slice(0, 20) };
  b.click(); return { ok: true };
})()`);
console.log('answered', JSON.stringify(answered));

for (const t of [1500, 3000, 5000]) {
  await sleep(t === 1500 ? 1500 : 1500);
  await dumpStage(calleePage, 'callee-' + t);
  await dumpStage(callerPage, 'caller-' + t);
}
await shot(calleePage, 'black-04-callee-active.png');
await shot(callerPage, 'black-05-caller-active.png');

console.log('=== CALLEE ERRORS ===', JSON.stringify(calleePage.errors, null, 1));
console.log('=== CALLEE CONSOLE ERRORS ===', JSON.stringify(calleePage.pageErrors, null, 1));
console.log('=== CALLER ERRORS ===', JSON.stringify(callerPage.errors, null, 1));
console.log('=== CALLER CONSOLE ERRORS ===', JSON.stringify(callerPage.pageErrors, null, 1));
console.log('=== CALLEE CONSOLE TAIL ===', JSON.stringify(calleePage.console.slice(-40), null, 1));
console.log('=== CALLER CONSOLE TAIL ===', JSON.stringify(callerPage.console.slice(-40), null, 1));

chrome.kill('SIGKILL');
process.exit(0);
