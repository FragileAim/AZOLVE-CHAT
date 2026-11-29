import json
from playwright.sync_api import sync_playwright

BASE = "http://localhost:3000"
TOK = json.load(open("/tmp/tok3.json"))["ada"]

with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={"width": 390, "height": 844})
    ctx.add_init_script(f"localStorage.setItem('azolve.token', {json.dumps(TOK)});")
    page = ctx.new_page()
    page.goto(f"{BASE}/?r=41#/profile", wait_until="networkidle")
    page.wait_for_timeout(1500)
    page.screenshot(path="/workspace/.screenshots/dbg-1-profile.png")

    try:
        page.locator("button[aria-label='Settings']").first.evaluate("e => e.click()")
    except Exception as e:
        print("gear click failed:", e)
        page.locator("button:has-text('Settings')").first.evaluate("e => e.click()")
    page.wait_for_timeout(1500)
    page.screenshot(path="/workspace/.screenshots/dbg-2-settings.png")
    print("url:", page.url)
    print("text:", page.locator(".ux-scroll").first.inner_text()[:300])
    b.close()
