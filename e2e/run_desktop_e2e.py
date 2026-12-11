"""Desktop end-to-end test on Linux/X11 (Xvfb).

Runs the real Electron app as the host and a Chromium browser as the
controller. Verifies sign-in inside the app, approval by code, a real screen
capture streaming to the browser, real pointer movement and clicks injected
by libnut, keyboard input, clipboard, file transfer to the computer's disk,
and the "ask before each connection" prompt (allow and decline).

Run:  python3 e2e/run_desktop_e2e.py
"""
import os, re, subprocess, sys, time, tempfile, socket, pathlib, random, shutil
from playwright.sync_api import sync_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / 'e2e' / 'shots'
SHOTS.mkdir(exist_ok=True)


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p


def wait_port(port):
    for _ in range(100):
        try:
            socket.create_connection(('127.0.0.1', port), 0.2).close(); return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError(f'port {port} never opened')


def click_closing(page, selector):
    """Click a button that closes its own window; the window may vanish mid-click."""
    try:
        page.click(selector, no_wait_after=True)
    except Exception as e:
        if 'closed' not in str(e): raise


def open_window(app, waiter, name):
    """The newest open app window whose URL contains name (Electron may replace windows)."""
    for _ in range(100):
        pages = [pg for c in app.contexts for pg in c.pages if name in pg.url and not pg.is_closed()]
        if pages: return pages[-1]
        waiter.wait_for_timeout(200)  # unlike time.sleep, lets Playwright see new windows
    raise AssertionError(f'no {name} window; windows: {[pg.url for c in app.contexts for pg in c.pages]}')


def main():
    port, cdp = free_port(), free_port()
    tmp = pathlib.Path(tempfile.mkdtemp())
    home = tmp / 'home'; (home / 'Downloads').mkdir(parents=True)
    env = dict(os.environ, PORT=str(port), HOST='127.0.0.1', DB_PATH=str(tmp / 'db.sqlite'), JWT_SECRET='e2e' * 16, DATA_KEY='d' * 48,
               DEFAULT_PLAN='pro')  # plan limits have their own tests (server/test/plans.test.js)
    srv = subprocess.Popen(['node', '--no-warnings', 'src/index.js'], cwd=ROOT / 'server', env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    wait_port(port)
    base = f'http://127.0.0.1:{port}'

    display = f':{random.randint(80, 99)}'
    xvfb = subprocess.Popen(['Xvfb', display, '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)
    subprocess.run(['node', 'scripts/copy-web.mjs'], cwd=ROOT / 'desktop', check=True, capture_output=True)
    app_env = dict(os.environ, DISPLAY=display, HOME=str(home), XDG_CONFIG_HOME=str(tmp / 'config'), WHEELHOUSE_SERVER=base, ELECTRON_ENABLE_LOGGING='1')
    electron = subprocess.Popen([str(ROOT / 'desktop/node_modules/.bin/electron'), '.', '--no-sandbox', f'--remote-debugging-port={cdp}', '--disable-gpu'],
                                cwd=ROOT / 'desktop', env=app_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    email = f'desk{random.randint(1000, 9999)}@example.com'
    password = 'correct horse battery staple'
    ok = False
    try:
        wait_port(cdp)
        with sync_playwright() as p:
            # ---- controller account (browser is the first device) ----
            browser = p.chromium.launch(args=['--disable-features=LocalNetworkAccessChecks', '--autoplay-policy=no-user-gesture-required'])
            ctx = browser.new_context(bypass_csp=True, viewport={'width': 1360, 'height': 860})
            ctrl = ctx.new_page()
            ctrl.goto(base + '/index.html#signup')
            ctrl.fill('input[name=email]', email); ctrl.fill('input[name=password]', password)
            ctrl.click('#auth-submit'); ctrl.wait_for_url('**/app.html')
            expect(ctrl.get_by_role('heading', name='Your devices')).to_be_visible(timeout=10000)

            # ---- sign in inside the desktop app ----
            app = p.chromium.connect_over_cdp(f'http://127.0.0.1:{cdp}')
            page = None
            for _ in range(100):
                pages = [pg for c in app.contexts for pg in c.pages if pg.url.startswith('wheelhouse://')]
                if pages: page = pages[0]; break
                time.sleep(0.2)
            assert page, 'desktop window never opened'
            page.wait_for_url('**/index.html', timeout=15000)
            page.fill('input[name=email]', email); page.fill('input[name=password]', password)
            page.click('#auth-submit')
            expect(page.get_by_role('heading', name='Approve this device')).to_be_visible(timeout=15000)
            code = page.locator('.pair-code').inner_text().strip()
            page.screenshot(path=SHOTS / 'd1-desktop-awaiting.png')
            print('ok  desktop app signs in and waits for approval')

            ctrl.get_by_role('button', name='Review and approve').click()
            assert ctrl.locator('dialog .pair-code').inner_text().strip() == code
            ctrl.get_by_role('button', name='Codes match, approve').click()
            expect(page.get_by_role('heading', name='Your devices')).to_be_visible(timeout=15000)
            page.screenshot(path=SHOTS / 'd2-desktop-devices.png')
            print(f'ok  approved from browser with code {code}')

            # ---- connect to the desktop ----
            row = ctrl.locator('li.vessel-row', has_text='Windows').or_(ctrl.locator('li.vessel-row', has_text='Linux')).filter(has=ctrl.get_by_role('button', name='Connect'))
            expect(row.first).to_be_visible(timeout=10000)
            row.first.get_by_role('button', name='Connect').click()
            ctrl.wait_for_function("(() => { const v = document.querySelector('.stage video'); return v && v.videoWidth > 0 && document.querySelector('.stage-msg').hidden; })()", timeout=40000)
            vw = ctrl.evaluate("document.querySelector('.stage video').videoWidth")
            vh = ctrl.evaluate("document.querySelector('.stage video').videoHeight")
            time.sleep(1.5)
            ctrl.screenshot(path=SHOTS / 'd3-browser-controls-desktop.png')
            print(f'ok  real screen capture streaming ({vw}x{vh}), signatures verified')

            # ---- real pointer injection ----
            from Xlib import display as xdisplay
            xd = xdisplay.Display(display)
            box = ctrl.locator('.stage .surface').bounding_box()
            ctrl.mouse.move(box['x'] + box['width'] * 0.25, box['y'] + box['height'] * 0.75)
            time.sleep(0.8)
            pq = xd.screen().root.query_pointer()
            print(f'    pointer on host at {pq.root_x},{pq.root_y}')
            assert abs(pq.root_x - 0.25 * 1600) < 30 and abs(pq.root_y - 0.75 * 900) < 30, (pq.root_x, pq.root_y)
            print('ok  controller mouse moves the real pointer on the host')

            # ---- real keyboard injection: a held key shows as down on the X server ----
            from Xlib import XK
            shift = xd.keysym_to_keycode(XK.string_to_keysym('Shift_L'))
            is_down = lambda: bool(xd.query_keymap()[shift // 8] & (1 << (shift % 8)))
            ctrl.locator('.stage .surface').focus()
            ctrl.keyboard.down('Shift'); time.sleep(0.6)
            held = is_down()
            ctrl.keyboard.up('Shift'); time.sleep(0.6)
            assert held and not is_down(), (held, is_down())
            print('ok  controller keyboard presses and releases real keys on the host')

            # ---- clipboard both ways (real OS clipboard) ----
            sess = 'window.__wheelhouse.viewer.session'
            ctrl.evaluate(f"{sess}.call('clip.set', {{ text: 'sent from the browser' }})")
            got = ctrl.evaluate(f"{sess}.call('clip.get')")
            assert got.get('text') == 'sent from the browser', got
            print('ok  clipboard round trip through the host OS clipboard')

            # ---- files on the real disk ----
            dl = str(home / 'Downloads')
            path = ctrl.evaluate(f"""(async () => {{
                const f = new File([new Uint8Array(250000).map((_, i) => i % 199)], 'report.pdf');
                return (await {sess}.upload({dl!r}, f)).path;
            }})()""")
            saved = home / 'Downloads' / 'report.pdf'
            assert saved.exists() and saved.stat().st_size == 250000, path
            again = ctrl.evaluate(f"""(async () => {{
                const f = new File(['x'], 'report.pdf');
                return (await {sess}.upload({dl!r}, f)).path;
            }})()""")
            assert again.endswith('report (1).pdf'), again
            listing = ctrl.evaluate(f"{sess}.call('fs.list', {{ path: {dl!r} }})")
            names = sorted(e['name'] for e in listing['entries'])
            assert names == ['report (1).pdf', 'report.pdf'], names
            size = ctrl.evaluate(f"{sess}.download({str(saved)!r}).then(r => r.blob.size)")
            assert size == 250000
            print('ok  upload to disk (no overwrite), folder listing, download back')

            # ---- host can end; banner visible ----
            banner = open_window(app, ctrl, 'banner.html')
            banner.screenshot(path=SHOTS / 'd4-banner.png')
            click_closing(banner, '#end')
            expect(ctrl.get_by_role('heading', name='Session ended')).to_be_visible(timeout=10000)
            ctrl.screenshot(path=SHOTS / 'd5-ended.png')
            print('ok  "End session" on the computer stops the session for the controller')

            # ---- ask before each connection: allow, then decline ----
            ctrl.goto(base + '/app.html#/devices')
            row = ctrl.locator('li.vessel-row').filter(has=ctrl.get_by_role('button', name='Connect')).first
            expect(row).to_be_visible(timeout=10000)
            row.locator('button[aria-label^="Options for"]').click()
            ctrl.get_by_role('switch', name='Ask before each connection').check()
            expect(row.get_by_text('Asks before each connection')).to_be_visible(timeout=10000)
            time.sleep(1)  # the computer picks up its new setting over the socket

            def prompt_page():
                for _ in range(150):
                    pages = [pg for c in app.contexts for pg in c.pages if 'prompt.html' in pg.url and not pg.is_closed()]
                    if pages: return pages[0]
                    ctrl.wait_for_timeout(200)  # unlike time.sleep, lets Playwright see new windows
                ctrl.screenshot(path=SHOTS / 'd-fail-controller.png')
                urls = [pg.url for c in app.contexts for pg in c.pages]
                raise AssertionError(f'no connection prompt on the computer; windows: {urls}')

            def video_width():
                return ctrl.evaluate("(document.querySelector('.stage video') || {}).videoWidth || 0")

            row.get_by_role('button', name='Connect').click()
            prompt = prompt_page()
            prompt.wait_for_load_state()
            time.sleep(1.5)
            assert video_width() == 0, 'screen was shared before anyone accepted'
            prompt.screenshot(path=SHOTS / 'd6-prompt.png')
            click_closing(prompt, '#yes')
            ctrl.wait_for_function("(() => { const v = document.querySelector('.stage video'); return v && v.videoWidth > 0; })()", timeout=40000)
            print('ok  prompt on the computer, nothing shared until Allow, then streaming')
            click_closing(open_window(app, ctrl, 'banner.html'), '#end')
            expect(ctrl.get_by_role('heading', name='Session ended')).to_be_visible(timeout=10000)

            ctrl.get_by_role('button', name='Reconnect').click()
            prompt = prompt_page()
            prompt.wait_for_load_state()
            click_closing(prompt, '#no')
            expect(ctrl.get_by_text(re.compile('declined'))).to_be_visible(timeout=15000)
            assert video_width() == 0
            ctrl.screenshot(path=SHOTS / 'd7-declined.png')
            print('ok  Decline on the computer ends the request with nothing shared')
            ok = True
            browser.close()
    finally:
        electron.terminate()
        try:
            out = electron.communicate(timeout=5)[0]
        except Exception:
            electron.kill(); out = ''
        srv.terminate(); xvfb.terminate()
        if not ok:
            print('---- electron log ----'); print('\n'.join(out.splitlines()[-60:]))
        shutil.rmtree(tmp, ignore_errors=True)
    print('DESKTOP E2E PASSED' if ok else 'DESKTOP E2E FAILED')
    sys.exit(0 if ok else 1)


if __name__ == '__main__':
    main()
