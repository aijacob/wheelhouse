"""Screenshots for the README, taken from the real app with demo data.

Runs the real server and real browsers like run_e2e.py, but with friendly
device names, a made-up desktop on the shared screen (e2e/demo/) and the
public host name, so the pictures look like everyday use.

Run:  python3 e2e/readme_shots.py      Output: docs/images/screens/
Needs port 80 free (the address bar host is shown in the app).
"""
import os, subprocess, sys, time, tempfile, socket, pathlib, json
from playwright.sync_api import sync_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'docs' / 'images' / 'screens'
OUT.mkdir(parents=True, exist_ok=True)
HOST = 'wheelhouse.oldport.ae'
BASE = f'http://{HOST}'
PORT = 80
EMAIL, PASSWORD = 'athul@example.com', 'correct horse battery staple'
MAC_CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
QUIET = '.toasts { display: none !important; }'


def render_scene(browser):
    pg = browser.new_page(viewport={'width': 1440, 'height': 900})
    pg.goto((ROOT / 'e2e' / 'demo' / 'desktop-scene.html').as_uri())
    pg.wait_for_timeout(300)
    png = ROOT / 'e2e' / 'demo' / 'desktop-scene.png'
    pg.screenshot(path=png)
    pg.close()
    return png


def desktop_windows(browser):
    """The desktop app's own small windows: the "Allow?" prompt and the banner
    shown while someone is connected. Rendered from desktop/src/renderer with
    the Electron bridge stubbed out."""
    web, ren = ROOT / 'web', ROOT / 'desktop' / 'src' / 'renderer'

    def serve(route):
        path = route.request.url.split('://', 1)[1].split('/', 1)[1].split('?')[0]
        f = ren / path[len('desktop/'):] if path.startswith('desktop/') else web / path
        route.fulfill(path=str(f))

    stub = """window.wheelhousePrompt = {
      info: async () => ({ from: { name: 'Pixel 9' }, mode: 'control', sessionId: 's' }),
      bannerInfo: async () => [{ name: 'Pixel 9', mode: 'control', linkCode: '4821' }],
      onBanner() {}, answer() {}, end() {} };"""
    for name, size in (('prompt', (400, 220)), ('banner', (480, 52))):
        ctx = browser.new_context(viewport={'width': size[0], 'height': size[1]}, device_scale_factor=2)
        ctx.route('http://desktop.app/**', serve)
        ctx.add_init_script(stub)
        pg = ctx.new_page()
        pg.goto(f'http://desktop.app/desktop/{name}.html')
        pg.wait_for_timeout(500)
        if name == 'prompt':
            pg.evaluate("document.activeElement.blur()")
        pg.screenshot(path=OUT / f'desktop-{name}.png')
        ctx.close()


def main():
    db = tempfile.mktemp(suffix='.db')
    rel = 'https://github.com/aijacob/wheelhouse/releases/latest'
    env = dict(os.environ, PORT=str(PORT), HOST='127.0.0.1', DB_PATH=db, JWT_SECRET='shots' * 13, DATA_KEY='d' * 48,
               DEFAULT_PLAN='plus', DOWNLOAD_WINDOWS_URL=rel, DOWNLOAD_MAC_URL=rel, DOWNLOAD_LINUX_URL=rel)
    srv = subprocess.Popen(['node', '--no-warnings', 'src/index.js'], cwd=ROOT / 'server', env=env,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    for _ in range(50):
        try:
            socket.create_connection(('127.0.0.1', PORT), 0.2).close(); break
        except OSError:
            time.sleep(0.1)
    errors = []
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel='chromium', args=[
                f'--host-resolver-rules=MAP {HOST} 127.0.0.1',
                f'--unsafely-treat-insecure-origin-as-secure={BASE}',
                '--no-proxy-server', '--autoplay-policy=no-user-gesture-required',
                '--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC'])
            scene = render_scene(browser)

            ctx = browser.new_context(bypass_csp=True, viewport={'width': 1440, 'height': 900}, device_scale_factor=2, user_agent=MAC_CHROME,
                                      permissions=['clipboard-read', 'clipboard-write'])
            ctx.add_init_script(f"addEventListener('DOMContentLoaded', () => {{ const s = document.createElement('style'); s.textContent = {json.dumps(QUIET)}; document.head.append(s); }});")
            ctrl = ctx.new_page()
            ctrl.on('pageerror', lambda e: errors.append(f'controller: {e}'))

            ctrl.goto(BASE + '/index.html')
            ctrl.click('#to-signup')
            ctrl.fill('input[name=name]', 'Athul')
            ctrl.fill('input[name=email]', EMAIL)
            ctrl.fill('input[name=password]', PASSWORD)
            ctrl.click('#auth-submit')
            ctrl.wait_for_url('**/app.html')
            expect(ctrl.get_by_role('heading', name='Your devices')).to_be_visible(timeout=10000)

            # ---- devices join, each approved by comparing codes ----
            hosts = {}

            def demo_files(route):
                url = route.request.url.split('?')[0]
                route.fulfill(path=str(ROOT / 'e2e' / ('fake-host.html' if url.endswith('host.html') else 'demo/desktop-scene.png')))

            devices = [
                ('Studio laptop', 'windows', 'desktop', True),
                ('Home desktop', 'linux', 'desktop', False),
                ('Pixel 9', 'android', 'touch', False),
                ('Athul’s iPhone', 'ios', 'none', False),
            ]
            from urllib.parse import urlencode
            for i, (name, plat, inp, with_scene) in enumerate(devices):
                q = {'email': EMAIL, 'password': PASSWORD, 'name': name, 'platform': plat, 'input': inp}
                if with_scene:
                    q['scene'] = '/__demo/desktop-scene.png'
                hc = browser.new_context(bypass_csp=True)
                hc.route(lambda u: '/__demo/' in u, demo_files)
                pg = hc.new_page()
                pg.on('pageerror', lambda e, n=name: errors.append(f'{n}: {e}'))
                pg.goto(f'{BASE}/__demo/host.html?{urlencode(q)}')
                pg.wait_for_function('window.__ready === true', timeout=15000)
                hosts[name] = pg
                ctrl.get_by_role('button', name='Review and approve').click()
                expect(ctrl.locator('dialog .pair-code')).to_be_visible()
                if i == 0:
                    ctrl.wait_for_timeout(300)
                    ctrl.screenshot(path=OUT / 'approve.png')
                ctrl.get_by_role('button', name='Codes match, approve').click()
                expect(ctrl.locator('dialog .pair-code')).to_be_hidden(timeout=10000)
                ctrl.wait_for_timeout(600)

            laptop = hosts['Studio laptop']
            laptop.evaluate("""() => {
              const mk = (n) => new Uint8Array(n);
              const f = window.__files; for (const k of Object.keys(f)) delete f[k];
              const d = 'C:\\\\Users\\\\Athul\\\\Downloads\\\\';
              Object.assign(f, {
                [d + 'Supplier invoices.pdf']: mk(421888), [d + 'Winter menu draft.docx']: mk(90112),
                [d + 'Terrace photo.jpg']: mk(3250585), [d + 'Counter display.jpg']: mk(2516582),
                [d + 'Rota December.xlsx']: mk(36864), [d + 'Till export.csv']: mk(1258291),
              });
              window.__roots = [{ name: 'Downloads', path: 'C:\\\\Users\\\\Athul\\\\Downloads' }, { name: 'Documents', path: 'C:\\\\Users\\\\Athul\\\\Documents' }];
              window.__apps = ['Calculator', 'Notepad', 'Paint', 'Photos', 'Spreadsheet', 'Terminal', 'Text editor', 'Web browser']
                .map((n) => ({ id: n.toLowerCase().replace(/ /g, '-'), name: n }));
            }""")

            ctrl.goto(BASE + '/app.html')
            expect(ctrl.get_by_role('heading', name='Your devices')).to_be_visible()
            ctrl.wait_for_timeout(800)
            ctrl.screenshot(path=OUT / 'devices.png')

            # ---- remote session ----
            ctrl.locator('.vessel-row', has_text='Studio laptop').get_by_role('button', name='Connect').click()
            ctrl.wait_for_function("(() => { const v = document.querySelector('.stage video'); return v && v.videoWidth > 0 && document.querySelector('.stage-msg').hidden; })()", timeout=30000)
            ctrl.mouse.move(5, 450)
            ctrl.wait_for_timeout(1200)
            ctrl.get_by_role('button', name='Files').first.click()
            ctrl.get_by_role('button', name='Downloads').click()
            expect(ctrl.get_by_text('Terrace photo.jpg')).to_be_visible()
            ctrl.wait_for_timeout(400)
            ctrl.screenshot(path=OUT / 'files.png')
            ctrl.get_by_role('button', name='End session').first.click()
            expect(ctrl.get_by_role('heading', name='Your devices')).to_be_visible(timeout=5000)

            # ---- settings and pricing ----
            ctrl.goto(BASE + '/app.html#/settings')
            expect(ctrl.get_by_role('heading', name='Account and security')).to_be_visible()
            ctrl.wait_for_timeout(600)
            ctrl.screenshot(path=OUT / 'settings.png')
            ctrl.goto(BASE + '/pricing.html')
            ctrl.wait_for_timeout(600)
            ctrl.screenshot(path=OUT / 'pricing.png')

            # ---- phone (browser) ----
            auth = ctrl.evaluate("localStorage.getItem('wh.auth')")
            ph = browser.new_context(bypass_csp=True, viewport={'width': 390, 'height': 844}, device_scale_factor=3, is_mobile=True, has_touch=True, user_agent=IPHONE)
            ph.add_init_script(f"localStorage.setItem('wh.auth', {json.dumps(auth)});")
            ph.add_init_script(f"addEventListener('DOMContentLoaded', () => {{ const s = document.createElement('style'); s.textContent = {json.dumps(QUIET)}; document.head.append(s); }});")
            phone = ph.new_page()
            phone.on('pageerror', lambda e: errors.append(f'phone: {e}'))
            phone.goto(BASE + '/app.html')
            expect(phone.get_by_role('heading', name='Approve this device')).to_be_visible(timeout=10000)
            phone.wait_for_timeout(400)
            phone.screenshot(path=OUT / 'phone-awaiting.png')
            ctrl.goto(BASE + '/app.html')
            ctrl.get_by_role('button', name='Review and approve').click()
            ctrl.get_by_role('button', name='Codes match, approve').click()
            expect(phone.get_by_role('heading', name='Your devices')).to_be_visible(timeout=10000)
            phone.wait_for_timeout(800)
            phone.screenshot(path=OUT / 'phone-devices.png')
            phone.locator('.vessel-row', has_text='Studio laptop').get_by_role('button', name='Connect').click()
            phone.wait_for_function("(() => { const v = document.querySelector('.stage video'); return v && v.videoWidth > 0; })()", timeout=30000)
            phone.wait_for_timeout(1200)
            phone.screenshot(path=OUT / 'phone-viewer.png')
            phone.set_viewport_size({'width': 844, 'height': 390})
            phone.wait_for_timeout(1200)
            phone.screenshot(path=OUT / 'phone-viewer-landscape.png')
            desktop_windows(browser)
            browser.close()
    finally:
        srv.terminate()
        out = srv.communicate(timeout=5)[0]
        if errors:
            print('\n'.join(errors)); print(out[-3000:])
    if errors:
        sys.exit(1)
    print('shots in', OUT)


if __name__ == '__main__':
    main()
