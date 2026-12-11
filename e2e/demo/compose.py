"""Build the README hero, the desktop prompt picture and the GitHub social
preview from the screenshots that e2e/readme_shots.py takes.

Run after readme_shots.py:  python3 e2e/demo/compose.py
"""
import base64, pathlib, tempfile
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parents[2]
IMG = ROOT / 'docs' / 'images'
SHOTS = IMG / 'screens'
SCENE2X = pathlib.Path(tempfile.gettempdir()) / 'wheelhouse-desktop-scene@2x.png'


def uri(p):
    p = pathlib.Path(p)
    kind = 'svg+xml' if p.suffix == '.svg' else 'png'
    return f'data:image/{kind};base64,' + base64.b64encode(p.read_bytes()).decode()


FONT = uri(ROOT / 'web' / 'fonts' / 'archivo-var.woff2').replace('image/png', 'font/woff2')
BASE_CSS = f"""
@font-face {{ font-family: Archivo; src: url({FONT}) format('woff2'); font-weight: 100 900; font-stretch: 62% 125%; }}
* {{ box-sizing: border-box; }}
html, body {{ margin: 0; }}
body {{ font-family: Archivo, sans-serif; color: #dde7e8; background: #16232a; overflow: hidden; }}
.laptop {{ position: absolute; }}
.laptop .lid {{ background: #0b1316; border-radius: 18px 18px 6px 6px; padding: 14px 14px 22px; box-shadow: 0 0 0 1px #2c3d44; }}
.laptop .lid > div {{ position: relative; border-radius: 4px; overflow: hidden; }}
.laptop .lid img.screen {{ display: block; width: 100%; }}
.laptop .banner {{ position: absolute; left: 50%; top: 1.2%; width: 33.3%; transform: translateX(-50%); border-radius: 6px; box-shadow: 0 8px 20px -6px rgb(0 0 0 / 50%); }}
.laptop .base {{ height: 16px; margin: 0 -5%; background: linear-gradient(#55666c, #2c3a40); border-radius: 0 0 14px 14px; }}
.laptop .base::before {{ content: ''; display: block; width: 16%; height: 6px; margin: 0 auto; background: #1d292e; border-radius: 0 0 8px 8px; }}
.phone {{ position: absolute; background: #050809; border-radius: 34px; padding: 12px; box-shadow: 0 30px 60px -20px rgb(0 0 0 / 70%), 0 0 0 1.5px #3a4a50; }}
.phone img {{ display: block; width: 100%; border-radius: 24px; }}
"""


def page(html, w, h):
    return f'<!doctype html><html><head><meta charset="utf-8"><style>{BASE_CSS}</style></head><body style="width:{w}px;height:{h}px;position:relative">{html}</body></html>'


def laptop(left, top, width):
    return f"""<div class="laptop" style="left:{left}px;top:{top}px;width:{width}px">
      <div class="lid"><div><img class="screen" src="{uri(SCENE2X)}">
        <img class="banner" src="{uri(SHOTS / 'desktop-banner.png')}"></div></div>
      <div class="base"></div></div>"""


def phone(left, top, width, shot):
    return f'<div class="phone" style="left:{left}px;top:{top}px;width:{width}px"><img src="{uri(SHOTS / shot)}"></div>'


def hero():
    # A phone in front of a laptop, controlling it. The laptop shows its own
    # desktop with the "Controlled from Pixel 9" banner; the phone shows the
    # same desktop through Wheelhouse.
    return page(laptop(150, 70, 900) + phone(640, 380, 520, 'phone-viewer-landscape.png'), 1280, 720)


def prompt():
    # The desktop app asks the person at the computer before a session starts.
    scene = uri(SCENE2X)
    return page(f"""<img src="{scene}" style="position:absolute;inset:0;width:1440px;height:900px">
      <img src="{uri(SHOTS / 'desktop-prompt.png')}" style="position:absolute;right:16px;bottom:20px;width:400px;border-radius:10px;box-shadow:0 24px 50px -14px rgb(0 0 0 / 65%)">""", 1440, 900)


def social():
    logo = uri(IMG / 'logo-dark.svg')
    return page(f"""
      <img src="{logo}" style="position:absolute;left:72px;top:76px;height:64px">
      <div style="position:absolute;left:72px;top:178px;width:470px;font-size:46px;line-height:1.08;font-weight:760;font-stretch:112%;color:#f1f5f5">
        Your laptop from<br>your phone.<br>Your phone from<br>your laptop.</div>
      <div style="position:absolute;left:72px;top:446px;width:450px;font-size:21px;line-height:1.45;color:#93a6ab">
        Remote control across Windows, macOS, Linux, Android and iPhone. Encrypted end to end.</div>
      {laptop(600, 92, 700)}
      {phone(880, 340, 380, 'phone-viewer-landscape.png')}""", 1280, 640)


def main():
    with sync_playwright() as p:
        b = p.chromium.launch()
        pg = b.new_page(viewport={'width': 1440, 'height': 900}, device_scale_factor=2)
        pg.goto((ROOT / 'e2e' / 'demo' / 'desktop-scene.html').as_uri())
        pg.wait_for_timeout(300)
        pg.screenshot(path=SCENE2X)
        pg.close()
        for name, html, (w, h), scale in (('hero', hero(), (1280, 720), 2), ('desktop-prompt', prompt(), (1440, 900), 2),
                                          ('social-preview', social(), (1280, 640), 1)):
            pg = b.new_page(viewport={'width': w, 'height': h}, device_scale_factor=scale)
            pg.set_content(html)
            pg.wait_for_timeout(400)
            clip = {'x': 660, 'y': 380, 'width': 780, 'height': 520} if name == 'desktop-prompt' else None
            pg.screenshot(path=IMG / f'{name}.png', clip=clip)
            pg.close()
        b.close()
    shrink()
    print('composed into', IMG)


def shrink():
    # README pictures: about twice the width GitHub shows them at.
    from PIL import Image
    for f in list(SHOTS.glob('*.png')) + [IMG / 'hero.png', IMG / 'desktop-prompt.png']:
        im = Image.open(f)
        phone = f.name.startswith('phone-') and 'landscape' not in f.name
        target = 780 if phone else 2000 if f.name == 'hero.png' else 1600
        if im.width > target:
            im = im.resize((target, round(im.height * target / im.width)), Image.LANCZOS)
        im.convert('RGB').save(f, optimize=True)


if __name__ == '__main__':
    main()
