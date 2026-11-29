"""Screenshots the Profile page and the Settings -> Account panel so the
"account page ui needs to improve" report can be judged visually.
Writes /workspace/.screenshots/acc-*.png"""

import os
import time

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:3000")
OUT = "/workspace/.screenshots"
os.makedirs(OUT, exist_ok=True)
stamp = str(int(time.time()))[-7:]

with sync_playwright() as pw:
    b = pw.chromium.launch()
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    page = ctx.new_page()
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_timeout(1200)

    me = page.evaluate(
        """async (stamp) => {
        const post = (p, b) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then(r => r.json());
        const s = await post('/api/auth/email/start', { email: `acc.${stamp}@azolve.io`, displayName: 'Aarav Mehta' });
        const v = await post('/api/auth/email/verify', { userId: s.userId, code: s.deliveryCode });
        const h = { 'content-type': 'application/json', authorization: 'Bearer ' + v.token };
        await fetch('/api/users/me', { method: 'PATCH', headers: h, body: JSON.stringify({
          username: `aarav_${stamp}`, country: 'IN', mood: 'Focused', onboarded: true,
          bio: 'Building AZOLVE. Coffee, code and long calls across four time zones.',
          cover: 'https://images.unsplash.com/photo-1506905925346-21bda4d32df4?w=1200&q=70',
          avatar: 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=300&q=70',
        }) });
        localStorage.setItem('azolve.token', v.token);
        localStorage.setItem('azolve.refresh', v.refreshToken);
        return { username: `aarav_${stamp}` };
    }""",
        stamp,
    )
    print("user", me)

    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_timeout(2500)
    print("after login url:", page.url)

    def tab(label):
        el = page.locator(f"nav button:has-text('{label}'), .ux-nav button:has-text('{label}')").first
        el.evaluate("el => el.click()")
        page.wait_for_timeout(1800)

    for theme in ("light", "dark"):
        page.evaluate(
            "(t) => { localStorage.setItem('azolve.theme', t); document.documentElement.setAttribute('data-theme', t); }",
            theme,
        )
        page.wait_for_timeout(400)
        tab("Profile")
        page.screenshot(path=f"{OUT}/acc-profile-{theme}.png")
        page.evaluate("() => { const el = document.querySelector('.ux-pf-scroll'); if (el) el.scrollTop = 520; }")
        page.wait_for_timeout(600)
        page.screenshot(path=f"{OUT}/acc-profile-{theme}-down.png")
        print("shot profile", theme, page.url)

    b.close()
