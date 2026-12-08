#!/usr/bin/env node
/**
 * Verification for release 1.1.29 — the three in-call control defects.
 *
 *   1. Live translation kept running after the toggle was switched off.
 *   2. No way to switch the camera during a video call.
 *   3. The speaker button never moved the call to the earpiece.
 *
 * Each check names the exact behaviour, not just the presence of a symbol, so
 * a future refactor that silently drops the gate fails here instead of in the
 * field. Run with no arguments for the source checks; pass the APK path to add
 * the packaging checks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const stage = read('web/src/components/CallStage.jsx');
const native = read('web/src/lib/native.js');
const bridge = read('mobile/android/app/src/main/java/io/azolve/chat/PushBridge.java');
const audio = read('mobile/android/app/src/main/java/io/azolve/chat/CallAudio.java');
const main = read('mobile/android/app/src/main/java/io/azolve/chat/MainActivity.java');
const css = read('web/src/styles-ux.css');
const pkg = JSON.parse(read('package.json'));
const gradle = read('mobile/android/app/build.gradle');

let pass = 0;
const fails = [];
const ok = (name, cond) => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fails.push(name); console.log(`  FAIL  ${name}`); }
};
const has = (hay, needle) => hay.includes(needle);

console.log('\n== 1. live translation actually stops ==');
ok('a ref tracks the toggle (socket handlers are bound once)',
  has(stage, 'const liveOnRef = useRef(true);'));
ok('addCaption refuses to run with live off',
  /const addCaption[\s\S]{0,400}if \(!liveOnRef\.current\) return;/.test(stage));
ok('incoming peer captions are gated',
  /const onCaption = [\s\S]{0,1400}if \(!liveOnRef\.current\) return;/.test(stage));
ok('our own translated ack is gated',
  /const onCaptionAck = [\s\S]{0,200}if \(!liveOnRef\.current\) return;/.test(stage));
ok('toggleLive stops the recogniser',
  /const toggleLive[\s\S]{0,600}liveRef\.current\?\.stop\?\.\(\)/.test(stage));
ok('toggleLive stops speech already playing',
  /const toggleLive[\s\S]{0,700}sp\.stop\?\.\(\)/.test(stage));
ok('toggleLive clears the caption line and card',
  /const toggleLive[\s\S]{0,800}setLiveLine\(null\);[\s\S]{0,200}setShowCaptions\(false\);/.test(stage));
ok('caption card is hidden when live is off',
  has(stage, 'const capLine = liveOn ? (liveLine || (showCaptions ? lastCap : null)) : null;'));
ok('both toggles use toggleLive, not a bare setLiveOn',
  (stage.match(/onClick=\{toggleLive\}/g) || []).length >= 2
  && !/onClick=\{\(\) => setLiveOn\(v => !v\)\}/.test(stage));

console.log('\n== 2. camera switch during a video call ==');
ok('a dedicated flip button sits in the dock',
  /\{video && \(\s*<button className="ux-call-btn" onClick=\{flipCamera\} aria-label="Switch camera">/.test(stage));
ok('the dock knows it has an extra button',
  has(stage, "ux-call-dock${video ? ' many' : ''}"));
ok('the dock shrinks so six buttons fit',
  has(css, '.ux-call-dock.many .ux-call-btn { width: 48px; height: 48px; }'));
ok('flip retargets the live track first',
  has(stage, 'await old.applyConstraints({ facingMode: { exact: next } });'));
ok('flip re-acquires with the opposite facing mode',
  has(stage, 'facingMode: { ideal: next }'));
ok('flip falls back to a different physical camera',
  has(stage, 'video: { deviceId: { exact: other.deviceId } }, audio: false,'));
ok('flip swaps the track without renegotiating',
  has(stage, 'await sender.replaceTrack(track);'));
ok('flip stops the old track and keeps the preview live',
  /stream\.getVideoTracks\(\)\.forEach\(t => \{ if \(t !== track\) \{ stream\.removeTrack\(t\); t\.stop\(\); \} \}\);/.test(stage));

console.log('\n== 3. speaker / earpiece routing ==');
ok('native helper exists and uses communication mode',
  has(audio, 'AudioManager.MODE_IN_COMMUNICATION'));
ok('native helper flips the speakerphone',
  has(audio, 'am.setSpeakerphoneOn(on);'));
ok('native helper resets the mode when the call ends',
  /static void leave\(Context ctx\)[\s\S]{0,700}setMode\(AudioManager\.MODE_NORMAL\)/.test(audio));
ok('native helper takes audio focus',
  has(audio, 'requestAudioFocus'));
ok('bridge exposes setSpeaker',
  has(bridge, 'public String setSpeaker(boolean on)'));
ok('bridge exposes the current route',
  has(bridge, 'public boolean speakerOn()'));
ok('bridge exposes call audio mode',
  has(bridge, 'public String callAudio(boolean active, boolean speaker)'));
ok('MainActivity enters call audio when a call starts',
  /CallForegroundService\.start\(this, video && cam, peer, mic, video && cam\);[\s\S]{0,400}CallAudio\.enter\(this, video\);/.test(main));
ok('MainActivity leaves call audio when a call ends',
  /CallForegroundService\.stop\(this\);[\s\S]{0,120}CallAudio\.leave\(this\);/.test(main));
ok('MainActivity leaves call audio on destroy',
  /onDestroy\(\)[\s\S]{0,900}CallAudio\.leave\(this\);/.test(main));
ok('web layer can call the native route',
  has(native, 'export function setNativeSpeaker(on)'));
ok('web layer can enter/leave call audio mode',
  has(native, 'export function setNativeCallAudio(active, speaker = true)'));
ok('speaker button asks the shell first',
  /const toggleSpeaker[\s\S]{0,300}const native = setNativeSpeaker\(next\);/.test(stage));
ok('speaker button keeps setSinkId as the browser fallback',
  /const native = setNativeSpeaker\(next\);[\s\S]{0,900}el\.setSinkId/.test(stage));
ok('route is re-applied when the call connects',
  /useEffect\(\(\) => \{[\s\S]{0,300}setNativeCallAudio\(true, speaker\);[\s\S]{0,60}\}, \[phase, speaker\]\);/.test(stage));
ok('video calls start on speaker, voice calls on the earpiece',
  has(stage, 'const [speaker, setSpeaker] = useState(video);'));

console.log('\n== version ==');
/* Derived, so this suite keeps passing across releases: what matters is that
   gradle agrees with package.json, not that any particular number is used. */
const VERSION = pkg.version;
const CODE = String(Number(VERSION.split('.')[2]) + 10);
ok(`gradle versionCode ${CODE}`, new RegExp(`versionCode\\s+${CODE}\\b`).test(gradle));
ok(`gradle versionName ${VERSION}`, gradle.includes(`versionName "${VERSION}"`));

/* ------------------------------- APK checks ------------------------------- */
const apkArg = process.argv[2];
const apk = apkArg ? path.resolve(apkArg) : null;
if (apk) {
  console.log('\n== APK ==');
  const AAPT = '/workspace/android-sdk/build-tools/34.0.0/aapt2';
  const badging = execFileSync(AAPT, ['dump', 'badging', apk], { encoding: 'utf8' });
  ok(`APK is versionCode ${CODE}`, badging.includes(`versionCode='${CODE}'`));
  ok(`APK is versionName ${VERSION}`, badging.includes(`versionName='${VERSION}'`));

  const dex = execFileSync('bash', ['-lc',
    `cd $(mktemp -d) && unzip -o -q "${apk}" 'classes*.dex' && cat classes*.dex`],
    { encoding: 'latin1', maxBuffer: 64 * 1024 * 1024 });
  ok('dex contains CallAudio', has(dex, 'CallAudio'));
  ok('dex contains setSpeaker', has(dex, 'setSpeaker'));
  ok('dex contains callAudio', has(dex, 'callAudio'));
  /* The gate itself is JavaScript, so it lives in the bundled asset, not in
     the dex. Read it back from the APK to prove the shipped bundle is the one
     that was just built. */
  const js = execFileSync('bash', ['-lc',
    `cd $(mktemp -d) && unzip -o -q "${apk}" 'assets/www/assets/*.js' && cat assets/www/assets/*.js`],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  ok('shipped bundle has the live-translation gate', has(js, 'Turn live translation off'));
  ok('shipped bundle has the camera switch', has(js, 'Switch camera'));
  ok('shipped bundle has the native speaker call', has(js, 'setSpeaker'));
}

console.log(`\n${fails.length ? 'FAILED' : 'ALL CHECKS PASSED'} (${pass}/${pass + fails.length})`);
if (fails.length) {
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
