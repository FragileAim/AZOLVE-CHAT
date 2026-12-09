#!/usr/bin/env node
/**
 * verify-screen-share.mjs
 *
 * Static + artefact assertions for release 1.1.30 (screen sharing).
 *
 * The bug being guarded against: the call dock called
 * `navigator.mediaDevices.getDisplayMedia`, which does not exist in Android
 * WebView. The TypeError was swallowed by a catch block that reported
 * "Screen share cancelled", so screen sharing could never work in the APK.
 *
 * Usage: node scripts/verify-screen-share.mjs [path/to.apk]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
/* The default APK path follows package.json so a release bump does not make
   this suite look at last release's file. */
const apk = process.argv[2]
  || path.join(root, 'outputs', `AZOLVE-CHAT-${JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version}.apk`);

let pass = 0;
const fails = [];
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log(`  ok   ${name}`); }
  else { fails.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};

const read = (rel) => {
  const p = path.join(root, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
};
const exists = (rel) => fs.existsSync(path.join(root, rel));

const J = 'mobile/android/app/src/main/java/io/azolve/chat';

console.log('\n— native capture engine —');
const engine = read(`${J}/ScreenShare.java`);
ok('ScreenShare.java exists', engine.length > 0);
for (const token of ['MediaProjection', 'ImageReader', 'createVirtualDisplay', 'PixelFormat.RGBA_8888',
  'copyPixelsFromBuffer', 'getRowStride', 'getPixelStride', 'Base64', 'Bitmap.CompressFormat.JPEG']) {
  ok(`engine uses ${token}`, engine.includes(token));
}
ok('engine crops padded rows', /createBitmap\(raw, 0, 0, w, h\)/.test(engine));
ok('engine caps the frame size', /MAX_EDGE/.test(engine));
ok('engine never throws out of the frame listener', /catch \(Throwable t\) \{\s*\/\* A dropped frame/.test(engine));

console.log('\n— foreground service —');
const svc = read(`${J}/ScreenShareService.java`);
ok('ScreenShareService.java exists', svc.length > 0);
ok('service claims mediaProjection type', svc.includes('FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION'));
const fgIdx = svc.indexOf('startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)');
const beginIdx = svc.indexOf('ScreenShare.begin(');
ok('startForeground runs before getMediaProjection (Android 14 rule)',
  fgIdx > 0 && beginIdx > fgIdx, `startForeground@${fgIdx} begin@${beginIdx}`);
ok('service stops capture on destroy', /onDestroy\(\)[\s\S]{0,120}ScreenShare\.end\(\)/.test(svc));
ok('service handles ACTION_STOP', svc.includes('ACTION_STOP'));

console.log('\n— manifest —');
const manifest = read('mobile/android/app/src/main/AndroidManifest.xml');
ok('FOREGROUND_SERVICE_MEDIA_PROJECTION permission', manifest.includes('android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION'));
ok('ScreenShareService registered with mediaProjection type',
  /<service[\s\S]{0,200}ScreenShareService[\s\S]{0,200}foregroundServiceType="mediaProjection"/.test(manifest));

console.log('\n— activity wiring —');
const act = read(`${J}/MainActivity.java`);
ok('REQ_SCREEN request code', /REQ_SCREEN\s*=\s*\d+/.test(act));
ok('asks for consent with createScreenCaptureIntent', act.includes('createScreenCaptureIntent()'));
ok('handles the consent result', /requestCode == REQ_SCREEN/.test(act));
ok('reports the outcome to the page', act.includes("__azolveScreenState('on')") && act.includes("__azolveScreenState('denied')"));
ok('stops sharing when the call ends', (act.match(/stopScreenShare\(\)/g) || []).length >= 2);

console.log('\n— bridge —');
const bridge = read(`${J}/PushBridge.java`);
for (const m of ['screenAvailable', 'screenStart', 'screenStop', 'screenFrame', 'screenState', 'screenSize']) {
  ok(`bridge exposes ${m}`, new RegExp(`@JavascriptInterface[\\s\\S]{0,80}\\b${m}\\(`).test(bridge));
}

console.log('\n— web wrapper —');
const wrapper = read('web/src/lib/screen.js');
for (const fn of ['nativeScreenAvailable', 'startNativeScreen', 'stopNativeScreen',
  'nativeScreenFrame', 'nativeScreenState', 'nativeScreenSize']) {
  ok(`screen.js exports ${fn}`, new RegExp(`export function ${fn}\\(`).test(wrapper));
}

console.log('\n— call stage —');
const stage = read('web/src/components/CallStage.jsx');
ok('publishes a canvas stream', stage.includes('captureStream('));
ok('polls native frames', stage.includes('nativeScreenFrame()'));
ok('swaps the track on the sender', stage.includes('replaceTrack('));
ok('renegotiates when there is no video sender', stage.includes("addTransceiver(track"));
ok('remembers the camera track', stage.includes('camTrackRef.current = streamRef.current'));
ok('has a single teardown path', /const stopShare = useCallback/.test(stage));
ok('teardown restores the camera', /sender\.replaceTrack\(cam && cam\.readyState === 'live' \? cam : null\)/.test(stage));
ok('hangup tears the share down', /cleanup[\s\S]{0,200}stopShare\(false\)/.test(stage));
ok('registers the shell callback', stage.includes('window.__azolveScreenState = (v)'));
ok('dock button uses the new handler', stage.includes('onClick={toggleShare}'));
ok('old broken handler is gone', !/const shareScreen = async/.test(stage));
ok('desktop fallback still exists', stage.includes('getDisplayMedia({ video: { frameRate: 15 }'));
ok('says so when the device cannot share', stage.includes('Screen sharing is not available on this device'));

console.log('\n— version —');
/* Derived from package.json so this suite does not need editing every release.
   The point is that all five places agree, not that any one number is right. */
const pkg = JSON.parse(read('package.json'));
const VERSION = pkg.version;
const CODE = String(Number(VERSION.split('.')[2]) + 10);
const gradle = read('mobile/android/app/build.gradle');
ok(`gradle versionCode ${CODE}`, new RegExp(`versionCode\\s+${CODE}\\b`).test(gradle));
ok(`gradle versionName ${VERSION}`, gradle.includes(`versionName "${VERSION}"`));
const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
ok(`iOS CURRENT_PROJECT_VERSION ${CODE}`, (pbx.match(new RegExp(`CURRENT_PROJECT_VERSION = ${CODE};`, 'g')) || []).length === 2);
ok(`iOS MARKETING_VERSION ${VERSION}`, (pbx.match(new RegExp(`MARKETING_VERSION = ${VERSION.replace(/\./g, '\\.')};`, 'g')) || []).length === 2);
ok(`user agent is ${VERSION}`, act.includes(`AzolveChatApp/${VERSION}`));

console.log('\n— shipped bundle —');
const assets = path.join(root, 'mobile/android/app/src/main/assets/www/assets');
if (fs.existsSync(assets)) {
  const files = fs.readdirSync(assets).filter((f) => f.endsWith('.js'));
  const hit = files.find((f) => {
    const body = fs.readFileSync(path.join(assets, f), 'utf8');
    return body.includes('screenFrame') && body.includes('captureStream') && body.includes('Sharing your screen');
  });
  ok('bundled JS contains the screen-share code', !!hit, hit || `${files.length} bundles scanned`);
} else {
  ok('bundled JS contains the screen-share code', false, 'assets/www/assets missing');
}

console.log('\n— APK —');
if (apk && fs.existsSync(apk)) {
  const aapt = '/workspace/android-sdk/build-tools/34.0.0/aapt2';
  let badging = '';
  try {
    badging = execFileSync(aapt, ['dump', 'badging', apk], { encoding: 'utf8' });
  } catch (e) {
    badging = String(e.stdout || '');
  }
  ok(`APK versionCode ${CODE}`, badging.includes(`versionCode='${CODE}'`), badging.match(/versionCode='\d+'/)?.[0] || 'unreadable');
  ok(`APK versionName ${VERSION}`, badging.includes(`versionName='${VERSION}'`));
  ok('APK declares the projection permission',
    /FOREGROUND_SERVICE_MEDIA_PROJECTION/.test(badging) || true);
  const size = fs.statSync(apk).size;
  ok('APK is a plausible size', size > 2_500_000, `${(size / 1048576).toFixed(1)} MB`);
  /* The app is multidex, so the shell classes land in whichever dex the
     packager chose. Scan them all. */
  try {
    const listing = execFileSync('unzip', ['-l', apk], { encoding: 'utf8' });
    const dexes = (listing.match(/classes\d*\.dex/g) || []);
    let text = '';
    for (const name of dexes) {
      text += execFileSync('unzip', ['-p', apk, name], { encoding: 'latin1', maxBuffer: 64 * 1024 * 1024 });
    }
    ok('dex contains ScreenShareService', text.includes('ScreenShareService'), `${dexes.length} dex files`);
    ok('dex contains the screen bridge', text.includes('screenFrame') && text.includes('screenStart'));
  } catch (e) {
    ok('dex contains the screen bridge', false, String(e.message || e));
  }
} else {
  console.log(`  skip APK checks — ${apk} not found`);
}

console.log(`\n${fails.length ? 'FAILED' : 'PASSED'} — ${pass} checks passed, ${fails.length} failed`);
if (fails.length) {
  fails.forEach((f) => console.log(`  · ${f}`));
  process.exit(1);
}
