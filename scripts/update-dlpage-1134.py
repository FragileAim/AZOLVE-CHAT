#!/usr/bin/env python3
"""Rewrite dlpage/index.html for build 1.1.34.

The 1.1.33 page carried a long list of caption and notification changes. Those
still hold, but 1.1.34 is a single-issue release: the call screen went totally
black, and this page has to say plainly what caused it and what was done.
"""
import pathlib
import sys

PAGE = pathlib.Path(__file__).resolve().parent.parent / "dlpage" / "index.html"
html = PAGE.read_text(encoding="utf-8")

NOTES = """    <ul>
      <li><b>The black call screen is fixed, and this is exactly what it was.</b> When a call connected, the call screen could throw a React error and React would then unmount the <i>entire</i> application, not just the call. An empty page on a dark background is a black screen, which is precisely what you saw. The cause was an ordering mistake introduced in 1.1.33: two hooks were added to the call screen <i>below</i> the code that returns early for the "call ended" and "incoming call" states. React counts hooks by position, so on those two paths the count changed between renders and it threw. The hooks now sit above every early return, where they belong.</li>
      <li><b>A crashed call can no longer blank the app.</b> The call screen is now wrapped in its own boundary. If it ever throws again, you get a readable card that says the call failed, keeps the caller's name and avatar on screen, and gives you one button to close it. The rest of the app keeps running underneath.</li>
      <li><b>No screen can blank the product any more.</b> The whole application is now wrapped in a top-level boundary as well. Any unexpected render error anywhere shows a message with a retry button instead of an empty page, so a single bad screen can never again look like the app has died.</li>
      <li><b>Verified with a real two-party call, not a mock.</b> A headless test harness now boots two browsers with working fake cameras and microphones, signs in as two different accounts, places an audio call, accepts it, and then inspects the live call screen on both sides. Before the fix it captured the React error and an empty page. After the fix both sides render the call, the timer runs, captions flow in both directions, and neither page logs a single exception.</li>
      <li><b>A regression test so this cannot come back.</b> A 21-check test now parses the call screen source, finds the first early return, and fails the build if any hook appears below it. It was run against the 1.1.33 file to prove it catches the original bug, and against this build to prove it is gone.</li>
      <li><b>Everything from 1.1.33 is still in.</b> Live translation captions the other person's audio into your language, captions keep running when you mute, the ongoing-call notification carries working Mute, Speaker and End call buttons, and the call indicator no longer flickers or resets its timer.</li>
    </ul>"""

start = html.index("    <h2>What changed in this build</h2>")
ul_start = html.index("    <ul>", start)
ul_end = html.index("    </ul>", ul_start) + len("    </ul>")
html = html[:ul_start] + NOTES + html[ul_end:]

html = html.replace("<title>AZOLVE CHAT 1.1.33 \u2014 Download</title>",
                    "<title>AZOLVE CHAT 1.1.34 \u2014 Download</title>")
html = html.replace("AZOLVE INFOTECH \u00b7 Build 1.1.33",
                    "AZOLVE INFOTECH \u00b7 Build 1.1.34")
html = html.replace("Latest build \u00b7 1.1.33", "Latest build \u00b7 1.1.34")
html = html.replace("<code>1.1.33</code>", "<code>1.1.34</code>")

html = html.replace("AZOLVE-CHAT-1.1.33.apk", "AZOLVE-CHAT-1.1.34.apk")
html = html.replace("AZOLVE-CHAT-iOS-1.1.33.zip", "AZOLVE-CHAT-iOS-1.1.34.zip")
html = html.replace("3.3 MB \u00b7 versionCode 43", "3.3 MB \u00b7 versionCode 44")

html = html.replace(
    "Build 1.1.33 has been verified by static checks, APK inspection and "
    "server-side call tests; a physical-device pass is still recommended for "
    "the capture path.",
    "Build 1.1.34 has been verified by static checks, APK inspection, "
    "server-side call tests and a two-party headless-browser call flow; a "
    "physical-device pass is still recommended for the capture path.",
)

for needle in ("1.1.33", "versionCode 43"):
    if needle in html:
        print("WARNING: %r still present" % needle, file=sys.stderr)

for needle in ("1.1.34", "versionCode 44", "AZOLVE-CHAT-1.1.34.apk",
               "AZOLVE-CHAT-iOS-1.1.34.zip", "unmount the <i>entire</i>"):
    if needle not in html:
        print("ERROR: missing %r" % needle, file=sys.stderr)
        sys.exit(1)

PAGE.write_text(html, encoding="utf-8")
print("dlpage updated -> 1.1.34 (versionCode 44)")
