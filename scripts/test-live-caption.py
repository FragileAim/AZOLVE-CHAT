"""Live-translation test for a real call, with real speech as the microphone.

Chrome's fake device normally feeds silence, which is useless for testing
transcription: the provider correctly reports "no speech" and nothing appears.
So the fake microphone is fed a WAV of an actual spoken sentence (espeak-ng),
looped by Chrome for the whole call.
"""
import json, sys, time
from playwright.sync_api import sync_playwright

T = json.load(open('/tmp/tok3.json'))
BASE = 'http://localhost:3000'
A = T['ada']
B = T['grace']
CONV = T['conv']
CALLTYPE = sys.argv[1] if len(sys.argv) > 1 else 'video'
AUDIO = sys.argv[2] if len(sys.argv) > 2 else '/tmp/speech.wav'
SHOTS = '/tmp/shots'


def mk(b, tok, name):
    ctx = b.new_context(
        viewport={'width': 390, 'height': 844}, device_scale_factor=2,
        is_mobile=True, has_touch=True,
        permissions=['microphone', 'camera'],
    )
    ctx.add_init_script(f"localStorage.setItem('azolve.token', {json.dumps(tok)})")
    p = ctx.new_page()
    p.on('pageerror', lambda e: print(f'[{name}] PAGEERROR', str(e)[:300]))
    p.on('console', lambda m: print(f'[{name}] {m.type.upper()}', m.text[:220])
         if m.type in ('error', 'debug', 'warning') and (
             'caption' in m.text.lower() or 'live' in m.text.lower() or m.type == 'error') else None)
    p.goto(f'{BASE}/?r={name}{int(time.time())}#/chats/' + CONV, wait_until='domcontentloaded')
    p.wait_for_timeout(3400)
    return ctx, p


CAPTION_STATE = """() => {
  const root = document.querySelector('.ux-call, .ux-call-incoming, .ux-call-ended');
  const badge = root && root.querySelector('.ux-call-live');
  const lines = [...document.querySelectorAll('.ux-call-cap-line, .ux-cap-line, .ux-call-captions li, .ux-call-captions div')]
      .map(e => (e.innerText || '').trim()).filter(Boolean);
  const box = document.querySelector('.ux-call-captions');
  return {
    badge: badge ? (badge.innerText || '').trim() : null,
    badgeClass: badge ? badge.className : null,
    boxPresent: !!box,
    boxText: box ? (box.innerText || '').trim().slice(0, 300) : null,
    lines,
  };
}"""


with sync_playwright() as pw:
    b = pw.chromium.launch(args=[
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        f'--use-file-for-fake-audio-capture={AUDIO}',
        '--autoplay-policy=no-user-gesture-required',
    ])
    ca, pa = mk(b, A, 'caller')
    cb, pb = mk(b, B, 'callee')

    pa.get_by_text('Grace Hopper', exact=False).first.evaluate('el=>el.click()')
    pa.wait_for_timeout(1800)

    want = 'Video call' if CALLTYPE == 'video' else 'Voice call'
    btn = None
    for x in pa.query_selector_all('.ux-cv-head button'):
        if (x.get_attribute('title') or '') == want:
            btn = x
            break
    print(f'[{CALLTYPE}] header button found:', bool(btn))
    btn.evaluate('el=>el.click()')
    pa.wait_for_timeout(2600)

    acc = pb.query_selector('.ux-call-big.accept')
    print(f'[{CALLTYPE}] accept present:', bool(acc))
    if acc:
        acc.evaluate('el=>el.click()')

    for i in range(1, 7):
        pb.wait_for_timeout(5000)
        cs = pb.evaluate(CAPTION_STATE)
        cc = pa.evaluate(CAPTION_STATE)
        print(f'[{CALLTYPE}] t+{i*5}s CALLEE {json.dumps(cs)}')
        print(f'[{CALLTYPE}] t+{i*5}s CALLER {json.dumps(cc)}')
        if cs['lines'] or cc['lines']:
            break

    pb.screenshot(path=f'{SHOTS}/live-{CALLTYPE}-callee.png')
    pa.screenshot(path=f'{SHOTS}/live-{CALLTYPE}-caller.png')
    b.close()
