#!/usr/bin/env node
/**
 * verify-notifications.mjs
 *
 * Guards the notification presentation: distinct status-bar marks per kind,
 * a real large icon, branded action icons, and a live call timer.
 *
 * The bug being guarded against: every notification used one small icon (a
 * chat bubble with three 1.4dp dots) and no large icon at all. At the 18dp the
 * system draws, the dots vanished, so AZOLVE rows looked like a generic system
 * alert, and calls were indistinguishable from messages.
 *
 * Usage: node scripts/verify-notifications.mjs [path/to.apk]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
/* The version is read from package.json rather than hard-coded, so a release
   bump does not make this suite fail for the wrong reason. */
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const apk = process.argv[2] || path.join(root, 'outputs', `AZOLVE-CHAT-${VERSION}.apk`);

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

const J = 'mobile/android/app/src/main/java/io/azolve/chat';
const D = 'mobile/android/app/src/main/res/drawable';

console.log('\n— drawables —');
const marks = {
  'ic_notification': 'the A monogram',
  'ic_notification_call': 'a handset',
  'ic_notification_message': 'a bubble',
  'ic_notification_screen': 'a monitor',
  'ic_action_accept': 'answer',
  'ic_action_decline': 'hang up',
  'ic_action_reply': 'reply',
  'ic_action_open': 'open',
};
for (const [name, what] of Object.entries(marks)) {
  const body = read(`${D}/${name}.xml`);
  ok(`${name} exists (${what})`, body.length > 0);
  ok(`${name} is a 24dp vector`, /android:width="24dp"/.test(body) && /android:viewportWidth="24"/.test(body));
  ok(`${name} has path data`, /android:pathData="M/.test(body));
}

console.log('\n— the A mark is legible at 18dp —');
const appMark = read(`${D}/ic_notification.xml`);
ok('A is a solid silhouette, not an outline', !/fillType="evenOdd"/.test(appMark));
ok('A has the launcher notch', /L15\.0,21\.6 L12,12\.0 L9\.0,21\.6/.test(appMark));
ok('A has no fine interior detail', (appMark.match(/<path/g) || []).length === 1);

console.log('\n— decline reads as hang up —');
const decline = read(`${D}/ic_action_decline.xml`);
ok('decline is the handset turned 180°', /android:rotation="180"/.test(decline));

console.log('\n— large icon —');
for (const d of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
  const p = `mobile/android/app/src/main/res/mipmap-${d}/ic_notification_large.png`;
  ok(`large icon at ${d}`, fs.existsSync(path.join(root, p)));
}
ok('large icon generator is checked in', fs.existsSync(path.join(root, 'scripts/make-notification-icon.py')));

console.log('\n— messaging service —');
const msg = read(`${J}/AzolveMessagingService.java`);
ok('calls use the handset mark', /isCall\s*\n?\s*\?\s*R\.drawable\.ic_notification_call/.test(msg));
ok('messages use the bubble mark', /R\.drawable\.ic_notification_message/.test(msg));
ok('every notification sets a large icon', (msg.match(/setLargeIcon\(mark\)/g) || []).length >= 3);
ok('large icon is decoded once', /private static Bitmap largeIcon;/.test(msg));
ok('brand colour is one constant', /static final int BRAND = 0xFF/.test(msg));
ok('call subtext names the call type', msg.includes('"Incoming video call"'));
ok('message subtext names the sender', /b\.setSubText\(fromName\)/.test(msg));
ok('accept uses a branded icon', msg.includes('Icon.createWithResource(ctx, R.drawable.ic_action_accept)'));
ok('decline uses a branded icon', msg.includes('Icon.createWithResource(ctx, R.drawable.ic_action_decline)'));
ok('no system action drawables remain',
  !/android\.R\.drawable\.(sym_action_call|ic_menu_close_clear_cancel)/.test(msg));
ok('message channel shows a badge and light', /msgs\.setShowBadge\(true\)/.test(msg) && /msgs\.setLightColor/.test(msg));
ok('missed call uses the handset mark', /ic_notification_call[\s\S]{0,600}CATEGORY_MISSED_CALL/.test(msg));

console.log('\n— ongoing call —');
const call = read(`${J}/CallForegroundService.java`);
ok('ongoing call uses the handset mark', call.includes('R.drawable.ic_notification_call'));
ok('ongoing call shows a live timer', /setUsesChronometer\(true\)/.test(call));
ok('ongoing call sets a large icon', call.includes('setLargeIcon(mark)'));
ok('ongoing call has a return action', call.includes('R.drawable.ic_action_open'));

console.log('\n— screen share —');
const screen = read(`${J}/ScreenShareService.java`);
ok('screen share uses the monitor mark', screen.includes('R.drawable.ic_notification_screen'));
ok('screen share sets a large icon', screen.includes('setLargeIcon(mark)'));

console.log('\n— APK —');
if (fs.existsSync(apk)) {
  const listing = execFileSync('unzip', ['-l', apk], { encoding: 'utf8' });
  for (const n of Object.keys(marks)) {
    ok(`APK packages ${n}`, listing.includes(`res/drawable/${n}.xml`));
  }
  ok('APK packages all five large icons',
    ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'].every((d) => listing.includes(`mipmap-${d}-v4/ic_notification_large.png`)));
  const aapt = '/workspace/android-sdk/build-tools/34.0.0/aapt2';
  const badging = execFileSync(aapt, ['dump', 'badging', apk], { encoding: 'utf8' });
  ok(`APK is ${VERSION}`, badging.includes(`versionName='${VERSION}'`), badging.match(/versionName='[^']+'/)?.[0]);
} else {
  console.log(`  skip APK checks — ${apk} not found`);
}

console.log(`\n${fails.length ? 'FAILED' : 'PASSED'} — ${pass} checks passed, ${fails.length} failed`);
if (fails.length) { fails.forEach((f) => console.log(`  · ${f}`)); process.exit(1); }
