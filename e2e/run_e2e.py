"""End-to-end test: two real Chromium browsers, one real server.

Browser A signs up through the UI (it becomes the first, trusted device).
Browser B runs e2e/fake-host.html, a host built from the shared session code
that shares an animated canvas. A approves B by comparing codes, connects,
and drives it: mouse, keyboard, clipboard, file download and upload.

Run:  python3 e2e/run_e2e.py   (needs `pip install playwright` + chromium)
Screenshots land in e2e/shots/.
"""
import os, subprocess, sys, time, tempfile, socket, pathlib, json, random
from playwright.sync_api import sync_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parent.parent
SHOTS = ROOT / 'e2e' / 'shots'
SHOTS.mkdir(exist_ok=True)


def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p


def main():
    port = free_port()
    db = tempfile.mktemp(suffix='.db')
    env = dict(os.environ, PORT=str(port), HOST='127.0.0.1', DB_PATH=db, JWT_SECRET='e2e' * 16, DATA_KEY='d' * 48,
               DEFAULT_PLAN='pro')  # plan limits have their own tests (server/test/plans.test.js)
    srv = subprocess.Popen(['node', '--no-warnings', 'src/index.js'], cwd=ROOT / 'server', env=env,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    base = f'http://127.0.0.1:{port}'
    for _ in range(50):
        try:
            socket.create_connection(('127.0.0.1', port), 0.2).close(); break
        except OSError:
            time.sleep(0.1)

    email = f'athul{random.randint(1000, 9999)}@example.com'
    password = 'correct horse battery staple'
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=['--autoplay-policy=no-user-gesture-required', '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC'])
            ctrl_ctx = browser.new_context(bypass_csp=True, viewport={'width': 1360, 'height': 860}, permissions=['clipboard-read', 'clipboard-write'])
            ctrl = ctrl_ctx.new_page()
            ctrl.on('pageerror', lambda e: errors.append(f'controller: {e}'))
            ctrl.on('console', lambda m: m.type == 'error' and errors.append(f'controller console: {m.text}'))

            # ---- sign up ----
            ctrl.goto(base + '/index.html')
            ctrl.screenshot(path=SHOTS / '01-signin.png')
            ctrl.click('#to-signup')
            ctrl.fill('input[name=name]', 'Athul')
            ctrl.fill('input[name=email]', email)
            ctrl.fill('input[name=password]', password)
            ctrl.screenshot(path=SHOTS / '02-signup.png')
            ctrl.click('#auth-submit')
            ctrl.wait_for_url('**/app.html')
            expect(ctrl.get_by_role('heading', name='Your devices')).to_be_visible(timeout=10000)
            print('ok  sign up, first device trusted automatically')

            # ---- fake host joins ----
            host_ctx = browser.new_context(bypass_csp=True)
            host = host_ctx.new_page()
            host.on('pageerror', lambda e: errors.append(f'host: {e}'))
            host.on('console', lambda m: print('host console:', m.type, m.text))
            host.route(lambda url: '/__e2e/fake-host.html' in url, lambda r: r.fulfill(path=str(ROOT / 'e2e' / 'fake-host.html'), content_type='text/html'))
            host.goto(f'{base}/__e2e/fake-host.html?email={email}&password={password.replace(" ", "%20")}')
            host.wait_for_function('window.__ready === true', timeout=15000)
            host_code = host.evaluate("import('/js/identity.js').then(async m => m.pairCode((await m.getIdentity()).publicKey))")

            # ---- approve with matching code ----
            ctrl.get_by_role('button', name='Review and approve').click()
            code_el = ctrl.locator('dialog .pair-code')
            expect(code_el).to_be_visible()
            shown = code_el.inner_text().strip()
            assert shown == host_code, f'pair codes differ: {shown} vs {host_code}'
            ctrl.screenshot(path=SHOTS / '03-approve.png')
            ctrl.get_by_role('button', name='Codes match, approve').click()
            expect(ctrl.get_by_role('button', name='Connect')).to_be_visible(timeout=10000)
            ctrl.screenshot(path=SHOTS / '04-devices.png', full_page=True)
            print('ok  approval with matching 8-digit code')

            # ---- connect ----
            ctrl.get_by_role('button', name='Connect').click()
            ctrl.wait_for_function("(() => { const v = document.querySelector('.stage video'); return v && v.videoWidth > 0 && document.querySelector('.stage-msg').hidden; })()", timeout=30000)
            time.sleep(0.8)
            ctrl.screenshot(path=SHOTS / '05-viewer.png')
            link_c = ctrl.evaluate('window.__wheelhouse.viewer.session.linkCode')
            link_h = host.evaluate('window.__linkCode')
            assert link_c and link_c == link_h, f'link codes differ {link_c} {link_h}'
            print(f'ok  connected, video flowing, both sides verified signatures (link code {link_c})')

            # ---- mouse + keyboard ----
            box = ctrl.locator('.stage .surface').bounding_box()
            ctrl.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
            ctrl.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2, button='right')
            ctrl.mouse.wheel(0, 240)
            ctrl.keyboard.type('Hi')
            ctrl.keyboard.press('Enter')
            time.sleep(0.6)
            inputs = host.evaluate('window.__inputs')
            kinds = {i['t'] for i in inputs}
            assert {'mm', 'md', 'mu', 'wh', 'kd', 'ku'} <= kinds, kinds
            mid = [i for i in inputs if i['t'] == 'mm'][0]
            assert abs(mid['x'] - 0.5) < 0.05 and abs(mid['y'] - 0.5) < 0.05, mid
            assert any(i['t'] == 'md' and i['b'] == 2 for i in inputs), 'right click missing'
            assert [i['code'] for i in inputs if i['t'] == 'kd'][:3] == ['KeyH', 'KeyI', 'Enter'], [i['code'] for i in inputs if i['t'] == 'kd']
            print(f'ok  mouse, wheel and keyboard reached the host ({len(inputs)} events, centre click at {mid["x"]:.2f},{mid["y"]:.2f})')

            # ---- clipboard both ways ----
            got = ctrl.evaluate("window.__wheelhouse.viewer.session.call('clip.get')")
            assert got['text'] == 'host clipboard text', got
            ctrl.evaluate("window.__wheelhouse.viewer.session.call('clip.set', { text: 'from my phone' })")
            assert host.evaluate('window.__clip') == 'from my phone'
            print('ok  clipboard both ways')

            # ---- files ----
            size = ctrl.evaluate("""window.__wheelhouse.viewer.session.download('C:\\\\Users\\\\demo\\\\notes.txt').then(r => r.blob.size)""")
            assert size == len('hello from the host\n') * 4000, size
            up = ctrl.evaluate("""(async () => {
                const data = new Uint8Array(300000).map((_, i) => i % 251);
                const f = new File([data], 'photo.bin');
                const r = await window.__wheelhouse.viewer.session.upload('C:\\\\Users\\\\demo\\\\Downloads', f);
                return r.path;
            })()""")
            saved = host.evaluate('window.__saved')
            assert saved == {'name': 'photo.bin', 'size': 300000}, saved
            print(f'ok  file download (80 KB) and upload (300 KB) -> {up}')

            # ---- UI panels ----
            ctrl.get_by_role('button', name='Files').first.click()
            expect(ctrl.get_by_text('Places')).to_be_visible()
            ctrl.get_by_role('button', name='Home').click()
            expect(ctrl.get_by_text('notes.txt')).to_be_visible()
            ctrl.screenshot(path=SHOTS / '06-files.png')
            ctrl.get_by_role('button', name='Apps').first.click()
            ctrl.get_by_role('button', name='Calculator').click()
            time.sleep(0.4)
            assert host.evaluate('window.__opened') == 'calc'
            print('ok  file browser and app launcher panels')

            # ---- end session ----
            ctrl.get_by_role('button', name='End session').first.click()
            expect(ctrl.get_by_role('heading', name='Your devices')).to_be_visible(timeout=5000)
            time.sleep(0.5)
            assert any(l.startswith('end') for l in host.evaluate('window.__log')), host.evaluate('window.__log')
            print('ok  end session from controller reaches host')

            # ---- settings + mobile screenshots ----
            ctrl.goto(base + '/app.html#/settings')
            expect(ctrl.get_by_role('heading', name='Account and security')).to_be_visible()
            time.sleep(0.5)
            ctrl.screenshot(path=SHOTS / '07-settings.png', full_page=True)

            phone_ctx = browser.new_context(bypass_csp=True, viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
            phone_ctx.add_init_script(f"""
              localStorage.setItem('wh.auth', {json.dumps(json.dumps(ctrl.evaluate("JSON.parse(localStorage.getItem('wh.auth'))")))});
            """)
            phone = phone_ctx.new_page()
            phone.on('pageerror', lambda e: errors.append(f'phone: {e}'))
            phone.goto(base + '/index.html')
            phone.screenshot(path=SHOTS / '08-phone-signin.png')
            phone.goto(base + '/app.html')
            expect(phone.get_by_role('heading', name='Approve this device')).to_be_visible(timeout=10000)
            phone.screenshot(path=SHOTS / '09-phone-awaiting.png')
            # approve the phone from the desktop browser
            ctrl.goto(base + '/app.html')
            ctrl.get_by_role('button', name='Review and approve').click()
            ctrl.get_by_role('button', name='Codes match, approve').click()
            expect(phone.get_by_role('heading', name='Your devices')).to_be_visible(timeout=10000)
            phone.screenshot(path=SHOTS / '10-phone-devices.png', full_page=True)
            phone.get_by_role('button', name='Connect').click()
            phone.wait_for_function("(() => { const v = document.querySelector('.stage video'); return v && v.videoWidth > 0; })()", timeout=30000)
            time.sleep(0.8)
            phone.screenshot(path=SHOTS / '11-phone-viewer.png')
            # trackpad tap on touch
            n_before = len(host.evaluate('window.__inputs'))
            sbox = phone.locator('.stage .surface').bounding_box()
            phone.touchscreen.tap(sbox['x'] + 100, sbox['y'] + 100)
            time.sleep(0.5)
            new = host.evaluate('window.__inputs')[n_before:]
            assert any(i['t'] == 'md' for i in new), new
            print('ok  phone browser approved, connected, trackpad tap clicks')
            phone.get_by_role('button', name='Clipboard').last.click()
            time.sleep(0.3)
            phone.screenshot(path=SHOTS / '12-phone-clipboard.png')
            browser.close()
    finally:
        srv.terminate()
        out = srv.communicate(timeout=5)[0]
        if errors:
            print('\n'.join(errors))
        if os.environ.get('E2E_SERVER_LOG'):
            print(out)
    if errors:
        print('FAIL: page errors above'); sys.exit(1)
    print('E2E PASSED')


if __name__ == '__main__':
    main()
