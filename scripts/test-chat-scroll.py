"""Issue 1 regression test: opening a chat must land on the newest message.

Creates two accounts, seeds a DM with 60 messages, opens it in a phone-sized
browser and measures where the message list actually sits. Prints the numbers
and PASS/FAIL. Also re-measures after a delay so a late layout shift (fonts,
avatars) would be caught.
"""

import os
import time

from playwright.sync_api import sync_playwright

BASE = os.environ.get("BASE", "http://localhost:3000")
stamp = str(int(time.time()))[-7:]

with sync_playwright() as pw:
    b = pw.chromium.launch()
    ctx = b.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    page = ctx.new_page()
    page.goto(BASE, wait_until="domcontentloaded")
    page.wait_for_timeout(1000)

    seed = page.evaluate(
        """async (stamp) => {
        const post = (p, b, t) => fetch(p, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(t ? { authorization: 'Bearer ' + t } : {}) },
          body: JSON.stringify(b),
        }).then(r => r.json());

        const mk = async (tag, name) => {
          const s = await post('/api/auth/email/start', { email: `${tag}.${stamp}@azolve.io`, displayName: name });
          const v = await post('/api/auth/email/verify', { userId: s.userId, code: s.deliveryCode });
          await fetch('/api/users/me', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + v.token },
            body: JSON.stringify({ username: `${tag}_${stamp}`, onboarded: true }),
          });
          return v;
        };

        const a = await mk('scrolla', 'Aarav Mehta');
        const c = await mk('scrollb', 'Grace Chen');

        const req = await post('/api/contacts/request', { userId: c.user.id }, a.token);
        const inbox = await fetch('/api/contacts/requests', { headers: { authorization: 'Bearer ' + c.token } }).then(r => r.json());
        const mine = (inbox.incoming || []).find(x => x.user.id === a.user.id);
        await post('/api/contacts/respond', { requestId: mine.requestId, action: 'accept' }, c.token);

        const dm = await post('/api/chats/dm', { userId: c.user.id }, a.token);
        const convId = dm.conversation.id;

        for (let i = 1; i <= 60; i++) {
          const who = i % 2 ? a.token : c.token;
          await post(`/api/chats/${convId}/messages`, { body: `Message number ${i} — ${'lorem ipsum dolor sit amet '.repeat(i % 4)}` }, who);
        }
        return { convId, token: a.token, refresh: a.refreshToken, count: 60 };
    }""",
        stamp,
    )
    print("seeded", seed["convId"], seed["count"], "messages")

    page.evaluate(
        "(s) => { localStorage.setItem('azolve.token', s.token); localStorage.setItem('azolve.refresh', s.refresh); }",
        seed,
    )
    page.goto(f"{BASE}/?r={int(time.time()*1000)}#/chats/{seed['convId']}", wait_until="domcontentloaded")
    page.wait_for_timeout(3500)

    def measure(label):
        m = page.evaluate(
            """() => {
            const el = document.querySelector('.ux-msgs');
            if (!el) return { missing: true };
            return {
              scrollTop: Math.round(el.scrollTop),
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
              lastText: (el.lastElementChild?.innerText || '').slice(0, 40),
            };
        }"""
        )
        print(label, m)
        return m

    first = measure("on open")
    page.wait_for_timeout(2500)
    second = measure("after 2.5s")

    ok = (not first.get("missing")) and first["gap"] < 8 and second["gap"] < 8
    print("RESULT", "PASS" if ok else "FAIL")
    page.screenshot(path="/workspace/.screenshots/chat-scroll.png")
    b.close()
