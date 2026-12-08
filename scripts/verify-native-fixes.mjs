#!/usr/bin/env node
/**
 * Proves the four re-reported native defects are actually fixed in the source
 * AND in the APK that will be shipped.
 *
 * These are static assertions on purpose: the failures were ordering and
 * threading mistakes, which are exactly the kind of thing a compiler accepts
 * and a device punishes. Each check names the bug it guards against.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const JAVA = path.join(ROOT, 'mobile/android/app/src/main/java/io/azolve/chat');
const MANIFEST = path.join(ROOT, 'mobile/android/app/src/main/AndroidManifest.xml');
const APK = path.join(ROOT, 'mobile/android/app/build/outputs/apk/debug/app-debug.apk');
const AAPT = '/workspace/android-sdk/build-tools/34.0.0/aapt2';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS: ${name}`); }
  else { fail++; console.log(`FAIL: ${name}${detail ? ' — ' + detail : ''}`); }
};
const read = (f) => fs.readFileSync(path.join(JAVA, f), 'utf8');

/* ------------------------------------------------------------------ issue 1
   The push -> open app hand-off must run on the WebView's thread. */
const svc = read('AzolveMessagingService.java');
check('push hand-off is posted to the main thread',
  /handler\.post\(\(\)\s*->\s*\{[\s\S]{0,900}?evalJsWithResult/.test(svc));

const main = read('MainActivity.java');
check('evalJsWithResult re-posts when called off the main thread',
  /Looper\.myLooper\(\)\s*!=\s*Looper\.getMainLooper\(\)/.test(main) &&
  /ui\.post\(\(\)\s*->\s*evalJsWithResult/.test(main));

check('the page is asked first and only a "false" answer raises a notification',
  /"true"\.equals\(value\)/.test(svc) && /CallRingService\.stopIfRinging/.test(svc));

/* ------------------------------------------------------------------ issue 2
   An unlocked phone must keep ringing, not blip once. */
const ring = read('CallRingService.java');
check('ring service loops the ringtone', /setLooping\(true\)/.test(ring));
check('ring service repeats the vibration pattern', /createWaveform\(PATTERN,\s*0\)/.test(ring));
check('ring service is started for every call notification',
  /CallRingService\.start\(ctx,\s*callId,\s*built,\s*id\)/.test(svc));
check('ring service is stopped on call-over pushes',
  /CallRingService\.stopIfRinging\(this,\s*callId\)/.test(svc));
check('ring service stops when the notification is swiped',
  /ACTION_DISMISS/.test(svc) && /ACTION_DISMISS\.equals\(action\)/.test(read('CallActionReceiver.java')));
check('the ring screen takes the sound over instead of doubling it',
  /CallRingService\.stopIfRinging\(this,\s*callId\);\s*\n\s*startRinging\(\)/.test(read('IncomingCallActivity.java')));

/* ------------------------------------------------------------------ issue 3
   Accept on a cold start must clear the notification. */
const onCreate = main.slice(main.indexOf('protected void onCreate'), main.indexOf('private String callUrlFromIntent'));
check('onCreate dismisses the call notification',
  /dismissCallNotification\(getIntent\(\)\)/.test(onCreate));
check('dismissal happens before the extras are consumed',
  onCreate.indexOf('dismissCallNotification(getIntent())') > -1 &&
  onCreate.indexOf('dismissCallNotification(getIntent())') < onCreate.indexOf('callUrlFromIntent(getIntent())'));
check('the call notification is swipeable (not ongoing)', /b\.setOngoing\(false\)/.test(svc));

/* ------------------------------------------------------------------ issue 4
   No crash when mic and camera are both denied. */
const fgs = read('CallForegroundService.java');
check('foreground service falls back to a permission-free type',
  /FOREGROUND_SERVICE_TYPE_DATA_SYNC/.test(fgs));
check('foreground service never leaves startForegroundService unanswered',
  /running\s*=\s*false;\s*\n\s*try\s*\{\s*stopSelf\(\)/.test(fgs));

const man = fs.readFileSync(MANIFEST, 'utf8');
check('manifest declares dataSync and mediaPlayback permissions',
  /FOREGROUND_SERVICE_DATA_SYNC/.test(man) && /FOREGROUND_SERVICE_MEDIA_PLAYBACK/.test(man));
check('manifest registers the ring service', /android:name="\.CallRingService"/.test(man));

/* ------------------------------------------------------------------ the APK */
if (fs.existsSync(APK)) {
  const badging = execFileSync(AAPT, ['dump', 'badging', APK], { encoding: 'utf8' });
  const ver = badging.match(/versionCode='(\d+)' versionName='([^']+)'/);
  /* The four 1.1.28 fixes must still be present in whatever ships now, so this
     asserts "at least 38" rather than pinning one release number. */
  check(`APK is 1.1.28 or later (got ${ver ? ver[1] + '/' + ver[2] : 'none'})`,
    !!ver && Number(ver[1]) >= 38);

  const tree = execFileSync(AAPT, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', APK], { encoding: 'utf8' });
  check('APK: call service claims microphone|camera|dataSync (0xc1)',
    /CallForegroundService[\s\S]{0,200}?foregroundServiceType\(0x01010599\)=0x000000c1/.test(tree));
  check('APK: ring service claims mediaPlayback (0x2)',
    /CallRingService[\s\S]{0,200}?foregroundServiceType\(0x01010599\)=0x00000002/.test(tree));

  const tmp = '/tmp/verify-dex';
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  execFileSync('unzip', ['-o', '-q', APK, 'classes*.dex'], { cwd: tmp });
  const dex = fs.readdirSync(tmp).filter((f) => f.endsWith('.dex'))
    .map((f) => fs.readFileSync(path.join(tmp, f)).toString('latin1')).join('');
  /* dataSync / mediaPlayback are manifest attribute values, not dex symbols;
     they are asserted above via aapt2. */
  for (const sym of ['CallRingService', 'RING_START', 'DISMISS_CALL', 'dismissCallNotification']) {
    check(`APK dex contains ${sym}`, dex.includes(sym));
  }
} else {
  fail++;
  console.log('FAIL: APK not found — build it first');
}

console.log(fail === 0 ? '\nALL CHECKS PASSED' : `\n${fail} CHECK(S) FAILED`);
process.exit(fail === 0 ? 0 : 1);
