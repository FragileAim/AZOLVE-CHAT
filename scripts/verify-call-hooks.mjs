/* ============================================================================
   verify-call-hooks.mjs
   ----------------------------------------------------------------------------
   Guards the v1.1.33 regression: a `useRef` was added AFTER the early
   `phase === 'ended'` / `phase === 'incoming'` returns in CallStage.jsx. React
   counts hooks by position, so the incoming screen called one hook fewer than
   the connected screen. Tapping Accept therefore changed the hook count and
   React threw error #310 ("Rendered more hooks than during the previous
   render"), which unmounts the whole tree - the user sees a totally black
   screen and the app is dead until reload.

   This test parses CallStage.jsx and asserts:
     1. every hook call sits above the first early `return` of the component,
     2. the component has exactly two early returns (ended, incoming),
     3. CallHost wraps the stage in CallBoundary,
     4. CallBoundary exists and offers a way out,
     5. the root render is wrapped in an ErrorBoundary,
     6. no hook is called inside a conditional or a loop.

   Run: node scripts/verify-call-hooks.mjs
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${extra ? ' -> ' + extra : ''}`); }
};

const stage = read('web/src/components/CallStage.jsx');
const lines = stage.split('\n');

/* --- locate the CallStageInner component body ----------------------------- */
const startIdx = lines.findIndex(l => /function CallStageInner\s*\(/.test(l));
ok('CallStageInner component found', startIdx >= 0);

/* The body ends at the first line that is exactly "}" at column 0 after the
   start (the component is a top-level function). */
let endIdx = -1;
for (let i = startIdx + 1; i < lines.length; i += 1) {
  if (lines[i] === '}') { endIdx = i; break; }
}
ok('CallStageInner body delimited', endIdx > startIdx, `start=${startIdx} end=${endIdx}`);

const body = lines.slice(startIdx, endIdx + 1);

/* --- 1. find the first early return --------------------------------------- */
const HOOK_RE = /\buse(State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|DeferredValue|Transition|Id|SyncExternalStore|InsertionEffect)\s*\(/;

const earlyReturns = [];
body.forEach((l, i) => {
  /* A top-level `if (...) {` at two-space indent followed by a `return (` on
     the next non-blank line, or `if (...) return`. */
  if (/^  if \(/.test(l) && /\breturn\b/.test(l)) earlyReturns.push(i);
  else if (/^  if \(/.test(l)) {
    for (let j = i + 1; j < Math.min(i + 4, body.length); j += 1) {
      if (/^\s*return\b/.test(body[j])) { earlyReturns.push(i); break; }
      if (body[j].trim()) break;
    }
  }
});
ok('exactly two early returns (ended, incoming)', earlyReturns.length === 2,
  `found ${earlyReturns.length} at ${earlyReturns.map(i => startIdx + i + 1).join(',')}`);

const firstReturn = earlyReturns.length ? earlyReturns[0] : body.length;

/* --- 2. every hook is above the first early return ------------------------ */
const hooksAfterReturn = [];
body.forEach((l, i) => {
  if (i >= firstReturn) return;
  /* nothing to do above */
});
body.forEach((l, i) => {
  if (i < firstReturn) return;
  if (HOOK_RE.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l)) {
    hooksAfterReturn.push({ line: startIdx + i + 1, text: l.trim() });
  }
});
ok('no hook call below the first early return', hooksAfterReturn.length === 0,
  JSON.stringify(hooksAfterReturn));

/* --- 3. the specific hook that broke 1.1.33 is above the returns ---------- */
const callActionsLine = lines.findIndex(l => /const callActionsRef = useRef\(/.test(l));
ok('callActionsRef useRef exists', callActionsLine >= 0);
ok('callActionsRef sits above the ended early return',
  callActionsLine >= 0 && callActionsLine < startIdx + firstReturn,
  `hook@${callActionsLine + 1} return@${startIdx + firstReturn + 1}`);

const actionEffectLine = lines.findIndex(l => /window\.__azolveCallAction = handler/.test(l));
ok('__azolveCallAction effect exists', actionEffectLine >= 0);
ok('__azolveCallAction effect sits above the early returns',
  actionEffectLine >= 0 && actionEffectLine < startIdx + firstReturn,
  `effect@${actionEffectLine + 1} return@${startIdx + firstReturn + 1}`);

/* --- 4. no hook inside a conditional block -------------------------------- */
/* Walk the body tracking brace depth relative to the component. A hook at
   depth 0 is unconditional. Depth > 0 means it lives inside an if/for/while
   block, which is a hook-order bug waiting to happen. */
let depth = 0;
let inBlock = [];
const conditionalHooks = [];
for (let i = 0; i < body.length; i += 1) {
  const l = body[i];
  const before = depth;
  if (HOOK_RE.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l) && before > 0) {
    conditionalHooks.push({ line: startIdx + i + 1, text: l.trim(), depth: before, inside: inBlock.slice(-1)[0] });
  }
  for (const ch of l) {
    if (ch === '{') {
      depth += 1;
      if (/^\s*(if|for|while|switch)\b/.test(l) && depth === 1) inBlock.push(l.trim().slice(0, 60));
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      if (depth === 0) inBlock = [];
    }
  }
}
/* Hooks legitimately appear inside nested component definitions in this file
   (none today). Report only hooks that sit inside a conditional at depth 1. */
const badConditional = conditionalHooks.filter(h => h.depth === 1 && /^\s*(if|for|while)\b/.test(h.inside || ''));
ok('no hook called inside a conditional at component depth', badConditional.length === 0,
  JSON.stringify(badConditional));

/* --- 5. CallHost wraps the stage in the boundary -------------------------- */
const host = read('web/src/components/CallHost.jsx');
ok('CallHost imports CallBoundary', /import CallBoundary from '\.\/CallBoundary\.jsx'/.test(host));
ok('CallBoundary wraps <CallStage', /<CallBoundary[\s\S]{0,300}<CallStage/.test(host));
ok('CallBoundary receives a callKey', /<CallBoundary[^>]*callKey=/.test(host));

/* --- 6. the boundary itself ---------------------------------------------- */
let boundary = '';
try { boundary = read('web/src/components/CallBoundary.jsx'); } catch { /* missing */ }
ok('CallBoundary.jsx exists', !!boundary);
ok('CallBoundary implements getDerivedStateFromError', /static getDerivedStateFromError/.test(boundary));
ok('CallBoundary renders a dark call surface', /ux-call ux-call-failed/.test(boundary));
ok('CallBoundary offers a close/end button', /aria-label="Close call"/.test(boundary));
ok('CallBoundary clears on a new call id', /prev\.callKey !== this\.props\.callKey/.test(boundary));

/* --- 7. root-level safety net -------------------------------------------- */
const main = read('web/src/main.jsx');
ok('root render is wrapped in ErrorBoundary', /<ErrorBoundary[\s\S]{0,200}<App \/>/.test(main));

/* --- 8. the caption engine can never take the call down ------------------ */
const stageSrc = stage;
ok('live-caption effect guards the remote start with try/catch',
  /try \{\s*\n\s*engine = startLiveCaption\(\{[\s\S]{0,2500}?\} catch \(err\)/.test(stageSrc));
ok('live-caption effect guards the mic fallback with try/catch',
  /const startMicFallback[\s\S]{0,400}?try \{[\s\S]{0,2000}?\} catch \(err\)/.test(stageSrc));
ok('budget fetch is wrapped so a 401 cannot reject the effect',
  /try \{ budget = await fetchSpeechBudget\(\); \} catch/.test(stageSrc));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
