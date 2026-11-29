"""Issue 2 regression test: during a video call the OTHER person's video must
be visible on both sides.

Two real browser contexts, fake camera/mic, ring -> accept -> measure the
remote <video> element: does it exist, does it have a live srcObject, what is
its intrinsic size, and is it actually painted (not 0x0 / display:none).
"""

import json
import os
import sys
import time

from playwright.sync_api import sync_playwright

BASE = "http://localhost:3000"
T = json.load(open("/tmp/tok3.json"))
CONV = T["conv"]
SHOTS = "/workspace/.screenshots"
os.makedirs(SHOTS, exist_ok=True)

KIND = sys.argv[1] if len(sys.argv) > 1 else "video"


def mk(b, tok, name):
    ctx = b.new_context(
        viewport={"width": 390, "height": 844},
        device_scale_factor=2,
        permissions=["microphone", "camera"],
    )
    ctx.add_init_script(f"localStorage.setItem('azolve.token', {json.dumps(tok)})")
    p = ctx.new_page()
    p.on("pageerror", lambda e: print(f"[{name}] PAGEERROR", str(e)[:300]))
    p.goto(f"{BASE}/?r={name}{int(time.time()*1000)}#/chats/{CONV}", wait_until="domcontentloaded")
    p.wait_for_timeout(3400)
    return ctx, p


def state(p, label):
    s = p.evaluate(
        """() => {
        const root = document.querySelector('.ux-call, .ux-call-incoming, .ux-call-ended');
        if (!root) return { present: false };
        const txt = el => el ? (el.innerText || '').trim().slice(0, 60) : null;
        const vids = [...root.querySelectorAll('video')].map(v => {
          const r = v.getBoundingClientRect();
          const st = getComputedStyle(v);
          return {
            w: Math.round(r.width), h: Math.round(r.height),
            srcObject: !!v.srcObject,
            tracks: v.srcObject ? v.srcObject.getVideoTracks().map(t => t.readyState) : [],
            vw: v.videoWidth, vh: v.videoHeight,
            paused: v.paused, muted: v.muted,
            display: st.display, opacity: st.opacity, visibility: st.visibility,
          };
        });
        return {
          present: true,
          phase: txt(root.querySelector('.ux-call-phase')),
          badge: txt(root.querySelector('.ux-call-live')),
          waitVideo: txt(root.querySelector('.cv-wait-video')),
          videos: vids,
          audioSrc: !!root.querySelector('audio')?.srcObject,
        };
    }"""
    )
    print(label, json.dumps(s))
    return s


with sync_playwright() as pw:
    b = pw.chromium.launch(
        args=[
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
        ]
    )
    ca, pa = mk(b, T["ada"], "caller")
    cb, pb = mk(b, T["grace"], "callee")

    want = "Video call" if KIND == "video" else "Voice call"
    btn = None
    for x in pa.query_selector_all(".ux-cv-head button"):
        if (x.get_attribute("title") or "") == want:
            btn = x
            break
    print("header call button found:", bool(btn))
    if not btn:
        print("BUTTONS:", [x.get_attribute("title") for x in pa.query_selector_all(".ux-cv-head button")])
        b.close()
        sys.exit(1)
    btn.evaluate("el => el.click()")
    pa.wait_for_timeout(2600)

    state(pa, "caller after dial")
    state(pb, "callee at ring")

    acc = pb.query_selector(".ux-call-big.accept")
    print("accept present:", bool(acc))
    if acc:
        acc.evaluate("el => el.click()")
    pb.wait_for_timeout(1500)
    state(pb, "callee +1.5s")
    pb.wait_for_timeout(4000)
    sc = state(pb, "callee active")
    sa = state(pa, "caller active")

    pb.screenshot(path=f"{SHOTS}/call-{KIND}-callee.png")
    pa.screenshot(path=f"{SHOTS}/call-{KIND}-caller.png")

    def good(s):
        if not s.get("present"):
            return False
        # Only the full-screen remote element counts. The small PiP is the
        # LOCAL preview and always has a stream, so counting it would make
        # this test pass even when the remote video is black.
        vids = [v for v in s["videos"] if v["srcObject"] and v["w"] > 200 and v["h"] > 200
                and v["vw"] > 0 and v["display"] != "none" and v["visibility"] != "hidden"]
        return len(vids) > 0

    if KIND == "video":
        ok = good(sc) and good(sa)
        print("RESULT", "PASS" if ok else "FAIL")
    else:
        ok = sc.get("audioSrc") and sa.get("audioSrc")
        print("RESULT", "PASS" if ok else "FAIL")

    b.close()
