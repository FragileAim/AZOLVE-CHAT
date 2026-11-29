"""Regression test for the two issues reported after v1.1.20.

1. Settings -> Notifications rendered a blank screen inside the Android app.
   The panel called six functions (isNativeShell, nativeStatus, fcmStatus,
   testLocalNotification, openNotificationSettings, openFullScreenSettings,
   requestBatteryExemption) that were never imported or written, so the render
   threw a ReferenceError and React unmounted the whole tree.

   A desktop browser never hit it because isNativeShell() is false there and
   the *other* panel renders. So this test injects a fake `window.AzolvePush`
   before load, which is exactly what the Android shell does, and asserts the
   panel renders with real content.

2. Settings -> Privacy should render the redesigned choice rows.
"""
import json
import sys
from playwright.sync_api import sync_playwright

BASE = "http://localhost:3000"
TOK = json.load(open("/tmp/tok3.json"))["ada"]

# Mirrors PushBridge.java: status() returns JSON, the rest return "ok".
BRIDGE = """
window.AzolvePush = {
  status: () => JSON.stringify({
    platform: 'android', token: 'faketoken123', firebase: true,
    notifications: true, fullScreen: true, batteryOptimised: false, sdk: 34,
  }),
  getToken: () => 'faketoken123',
  available: () => true,
  testNotification: () => 'ok',
  openNotificationSettings: () => 'ok',
  openFullScreenSettings: () => 'ok',
  requestBatteryExemption: () => 'ok',
  setInCall: () => 'ok',
  inCall: () => false,
};
"""

errors = []


def run():
    with sync_playwright() as p:
        b = p.chromium.launch()
        ctx = b.new_context(viewport={"width": 390, "height": 844})
        ctx.add_init_script(f"""
            localStorage.setItem('azolve.token', {json.dumps(TOK)});
            {BRIDGE}
        """)
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)

        page.goto(f"{BASE}/?r=1#/settings", wait_until="networkidle")
        page.wait_for_timeout(1200)

        counter = {"n": 10}

        def open_section(name, pg=None):
            pg = pg or page
            counter["n"] += 1
            pg.goto(f"{BASE}/?r={counter['n']}#/settings", wait_until="networkidle")
            pg.wait_for_timeout(900)
            el = pg.locator(f"button:has-text('{name}')").first
            el.evaluate("e => e.click()")
            pg.wait_for_timeout(1200)

        # ---------- Notifications ----------
        open_section("Notifications")
        body = page.locator(".ux-scroll").inner_text()
        print("--- NOTIFICATIONS ---")
        print(body[:700])

        crashed = "could not load" in body.lower()
        has_rows = "Registered for push" in body or "Call notifications" in body
        has_blank = len(body.strip()) < 20

        print(f"\nblank={has_blank} crashed={crashed} has_rows={has_rows}")
        page.screenshot(path="/workspace/.screenshots/fix-notifications.png", full_page=True)

        ok_notif = (not has_blank) and (not crashed) and has_rows

        # ---------- Privacy (fresh page so the section resets) ----------
        page2 = ctx.new_page()
        page2.on("pageerror", lambda e: errors.append(str(e)))
        open_section("Privacy", page2)
        page = page2
        body2 = page.locator(".ux-scroll").inner_text()
        print("\n--- PRIVACY ---")
        print(body2[:700])
        pills = page.locator(".ux-pv-opt").count()
        rows = page.locator(".ux-pv-row").count()
        print(f"\npills={pills} rows={rows}")
        page.screenshot(path="/workspace/.screenshots/fix-privacy.png", full_page=True)

        ok_privacy = pills >= 9 and rows == 3 and "could not load" not in body2.lower()

        # ---------- click a pill and confirm it sticks ----------
        clicked = False
        try:
            page.locator(".ux-pv-opt", has_text="Only me").first.evaluate("e => e.click()")
            page.wait_for_timeout(900)
            clicked = "Only me" in page.locator(".ux-pv-opt.on").first.inner_text()
        except Exception as e:
            print("pill click failed:", e)

        b.close()

        print("\n=== RESULT ===")
        print(f"notifications_ok={ok_notif} privacy_ok={ok_privacy} pill_click={clicked}")
        if errors:
            print("PAGE ERRORS:")
            for e in errors[:8]:
                print("  ", e[:200])
        return ok_notif and ok_privacy and clicked


if __name__ == "__main__":
    sys.exit(0 if run() else 1)
