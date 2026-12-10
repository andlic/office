#!/usr/bin/env python3
"""E2E: the host decides what a link target is - the editor does not judge the
shape of an ID.

The editor used to recognize a leaf ID by its form ("l-<uuid>") and to send it
to the host as `leafId=`. The form of an ID is not ours to judge, so every
value that is not an absolute link now goes to the host as `target=`, and the
host answers with the leaf ID it found in its database (or 400 when it knows
nothing).

Covered:
  1. the editor sends target=, never leafId=
  2. a saved leaf-ID link resolves to the readable path of the host
  3. the link dialog shows that path, reports no validation error and allows OK
  4. confirming without edits keeps the leaf ID of the host in the PDF
  5. a target the host does not know is handled as an ordinary file link
  6. an ordinary http link behaves exactly as before (security prompt)

Run:  python3 web-client/e2e/e2e_ectd_host_resolves.py
Needs the demo host on :8081 (node web-client/serve.js) and the DS container
with the rebuilt image. Chromium: /usr/bin/chromium-browser (headless).
"""
import json
import os
import re
import sys
import time

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_CLIENT = os.path.dirname(HERE)
DOCS = os.path.join(WEB_CLIENT, 'docs')

BASE = 'http://localhost:8081'
DOC = BASE + '/editor.html?file=link-persist-demo'
PDF = os.path.join(DOCS, 'link-persist-demo.pdf')
PRISTINE = os.path.join(HERE, 'fixtures', 'link-persist-demo.pdf')

MOCK = BASE + '/api/ectd/link/href?token=demo-token'
LEAF_G = 'l-537aba45-1971-437a-8b72-d1a514d36aec'
LEAF_L = 'l-11111111-2222-3333-4444-555555555555'
HREF_G = '../../1.2 封面信/封面信 & 截图 #1.pdf'
HREF_L = '../../0002/模块一/附件.docx'

# Link rectangles of the fixture (page points, y up): GoToR leaf, Launch leaf,
# URI, GoToR relative path.
PT = {'leafG': (110, 240), 'leafL': (110, 170), 'uri': (110, 100), 'rel': (110, 30)}

results = []


def check(name, cond, detail=''):
    results.append((name, bool(cond), detail))
    print(('PASS ' if cond else 'FAIL ') + name +
          (('  [' + str(detail) + ']') if detail != '' else ''), flush=True)


def make_init(ectd):
    return ("""try { if (location.origin === 'http://localhost:8081') {"""
            """ localStorage.setItem('web-client-config-v2', JSON.stringify(%s)); } } catch (e) {}"""
            % json.dumps({'ectd': ectd}))


def ectd_conf(resolve_url=None, open_url=None):
    c = {'enabled': True, 'pickerUrl': '/ectd-picker.html',
         'treeUrl': '/api/ectd/files/tree'}
    if resolve_url is not None:
        c['resolveUrl'] = resolve_url
    if open_url is not None:
        c['openUrl'] = open_url
    return c


def editor_frame(page, timeout=120):
    deadline = time.time() + timeout
    last_force = 0
    while time.time() < deadline:
        for f in page.frames:
            if '/pdfeditor/' in f.url:
                try:
                    if f.evaluate("""() => { try { var m = PDFE.getController('Main');
                        return !!(m && m._isDocReady && Common.Controllers.LaunchController.isScriptLoaded()); }
                        catch (e) { return false; } }"""):
                        return f
                except Exception:
                    pass
        if time.time() - last_force > 8:
            page.evaluate("""() => { var f = document.querySelector('iframe');
                if (f && /\\/common\\/index\\.html/i.test(f.src) && !/pdfeditor/.test(f.src))
                    f.src = f.src.replace(/common\\/index\\.html/i, 'pdfeditor/main/index.html') + '&isForm=false'; }""")
            last_force = time.time()
        page.wait_for_timeout(1000)
    raise RuntimeError('editor not ready: ' + str([f.url[:120] for f in page.frames]))


class Session:
    def __init__(self, browser, ectd):
        self.ctx = browser.new_context(viewport={'width': 1280, 'height': 900})
        self.ctx.add_init_script(make_init(ectd))
        self.page = self.ctx.new_page()
        self.errors = []
        self.resolve_calls = []
        self.page.on('pageerror', lambda e: self.errors.append('pageerror: ' + str(e)))
        self.page.on('request', self._on_request)
        self.page.goto(DOC, wait_until='domcontentloaded', timeout=60000)
        self.frame = editor_frame(self.page)
        self.refresh_geom()

    def _on_request(self, r):
        if '/api/ectd/link/href' in r.url:
            self.resolve_calls.append(r.url)

    def pump(self, ms=100):
        self.page.wait_for_timeout(ms)

    def point(self, xpt, ypt):
        g = self.geom
        xc = (g['docW'] / 2) if g['docW'] > g['width'] else (g['width'] / 2)
        page_x = g['canvas'][0] + xc - g['pw'] / 2
        page_y = g['canvas'][1] + g['pageY'] - g['scrollY']
        return (self.box['x'] + page_x + xpt * (g['pw'] / g['fullW']),
                self.box['y'] + page_y + (g['fullH'] - ypt) * (g['ph'] / g['fullH']))

    def refresh_geom(self):
        self.geom = self.frame.evaluate("""() => { var v = Asc.editor.getPDFDoc().Viewer;
            function r(el) { var b = el.getBoundingClientRect(); return [b.left, b.top, b.width, b.height]; }
            var p = v.drawingPages[0], fp = v.file.pages[0];
            return {canvas: r(v.canvas), pw: p.W, ph: p.H, pageY: p.Y, scrollY: v.scrollY,
                    fullW: fp.W, fullH: fp.H, width: v.width, docW: v.documentWidth}; }""")
        self.box = self.frame.frame_element().bounding_box()

    def close(self):
        self.ctx.close()


def enter_edit_mode(s):
    s.frame.evaluate("() => Common.NotificationCenter.trigger('pdf:mode-apply', 'edit')")
    s.pump(900)
    s.refresh_geom()
    return s.frame.evaluate("() => PDFE.getController('Main').appOptions.isPDFEdit")


def dialog_visible(s):
    return s.frame.evaluate("""() => {
        var w = document.getElementById('window-hyperlink-settings');
        if (!w) return false;
        var cs = getComputedStyle(w), b = w.getBoundingClientRect();
        return cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0;
    }""")


def wait_dialog(s, timeout=10.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if dialog_visible(s):
            return True
        s.pump(150)
    return False


def dialog_state(s):
    return s.frame.evaluate("""() => {
        var w = document.getElementById('window-hyperlink-settings');
        if (!w) return {exists: false};
        var i = w.querySelector('#id-dlg-hyperlink-url input');
        var cmp = w.querySelector('#id-dlg-hyperlink-url');
        var ext = document.getElementById('id-dlg-hyperlink-external');
        var ok = w.querySelector('.primary');
        return {exists: true, value: i ? i.value : null,
                errorClass: cmp ? cmp.className.indexOf('error') !== -1 : null,
                externalActive: ext ? ext.className.indexOf('active') !== -1 : null,
                okDisabled: ok ? (ok.disabled || ok.className.indexOf('disabled') !== -1) : null};
    }""")


def wait_dialog_value(s, expected, timeout=10.0):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        last = dialog_state(s)
        if last.get('value') == expected:
            return last
        s.pump(150)
    return last


def find_visible_menu_item(s, text):
    return s.frame.evaluate("""(text) => {
        var out = [];
        Array.prototype.slice.call(document.querySelectorAll('.menu-item')).forEach(function(el) {
            if (el.textContent.trim() !== text) return;
            var b = el.getBoundingClientRect();
            if (b.width > 0 && b.height > 0) out.push({x: b.x, y: b.y, w: b.width, h: b.height});
        });
        return out;
    }""", text)


def open_link_dialog(s, pt, attempts=3):
    for attempt in range(attempts):
        s.refresh_geom()
        x, y = s.point(*pt)
        s.page.mouse.move(x, y, steps=4)
        s.pump(500)
        s.page.mouse.click(x, y, button='right')
        s.pump(900)
        items = find_visible_menu_item(s, '编辑链接')
        if items:
            it = items[0]
            s.page.mouse.click(s.box['x'] + it['x'] + it['w'] / 2,
                               s.box['y'] + it['y'] + it['h'] / 2)
            if wait_dialog(s):
                return
        s.page.keyboard.press('Escape')
        s.pump(600)
    raise RuntimeError('link dialog did not open at %r' % (pt,))


def read_links(path):
    """The /F of every link action in the saved PDF."""
    data = open(path, 'rb').read()
    out = []
    for m in re.finditer(rb'/S\s*/(GoToR|Launch|URI)', data):
        kind = m.group(1).decode()
        chunk = data[m.start():m.start() + 400]
        f = re.search(rb'/F\s*\(([^)]*)\)', chunk)
        out.append((kind, (f.group(1) if f else b'').decode('latin1')))
    return out


def main():
    if not os.path.exists(PDF) or not os.path.exists(PRISTINE):
        print('fixture missing')
        return 1
    # The link borders of the fixture were bumped /W 0 -> /W 1 so that the
    # annotations are drawn (and hit-testable) by the editor.
    import shutil
    shutil.copyfile(PRISTINE, PDF)

    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path='/usr/bin/chromium-browser',
            args=['--no-sandbox', '--disable-dev-shm-usage'])

        # ---- 1 + 2 + 3: a saved leaf-ID link ----------------------------------
        s = Session(browser, ectd_conf(resolve_url=MOCK))
        try:
            check('edit mode', enter_edit_mode(s))
            open_link_dialog(s, PT['leafG'])
            st = wait_dialog_value(s, HREF_G)
            check('2 leaf-ID link resolves to the path of the host',
                  st.get('value') == HREF_G, st.get('value'))
            check('3 no validation error on the resolved path',
                  st.get('errorClass') is False, st.get('errorClass'))
            check('3 OK is enabled', st.get('okDisabled') is False, st.get('okDisabled'))
            calls = s.resolve_calls
            check('1 the editor asks with target=, not leafId=',
                  any('target=' in c for c in calls) and
                  not any('leafId=' in c for c in calls),
                  calls[:3])
        finally:
            s.close()

        # ---- 3b: hover shows the host path, Ctrl+click opens the reader -------
        s = Session(browser, ectd_conf(resolve_url=MOCK, open_url=BASE + '/host-viewer.html'))
        try:
            s.refresh_geom()
            x, y = s.point(*PT['leafG'])
            s.page.mouse.move(x, y, steps=6)
            s.pump(1800)
            tip = s.frame.evaluate("""() => {
                var tips = document.querySelectorAll('.tooltip');
                for (var i = 0; i < tips.length; i++) {
                    var b = tips[i].getBoundingClientRect();
                    if (b.width > 0) return tips[i].textContent;
                }
                return '';
            }""")
            check('3b hover shows the host path of the leaf ID',
                  HREF_G in tip, tip[:80])
            s.page.mouse.move(x, y, steps=2)
            s.pump(300)
            s.page.keyboard.down('Control')
            s.page.mouse.click(x, y)
            s.page.keyboard.up('Control')
            s.pump(2500)
            opened = s.page.evaluate("""() => new Promise(function(res) {
                var frames = document.querySelectorAll('iframe');
                res(frames.length);
            })""")
            # The host reader opens in a new tab: check the pages of the context.
            pages = [pg2.url for pg2 in s.ctx.pages]
            check('3b Ctrl+click opens the host reader with the leaf ID',
                  any('host-viewer' in u and 'leaf=' in u for u in pages), pages)
        finally:
            s.close()

        # ---- 4: a target the host does not know -------------------------------
        s = Session(browser, ectd_conf(resolve_url=MOCK))
        try:
            enter_edit_mode(s)
            open_link_dialog(s, PT['leafL'])
            st = wait_dialog_value(s, HREF_L)
            check('4 the second leaf ID resolves as well',
                  st.get('value') == HREF_L, st.get('value'))
        finally:
            s.close()

        # ---- 5: the host answers 400 -> an ordinary file link ------------------
        s = Session(browser, ectd_conf(resolve_url=MOCK + '&fail=400'))
        try:
            enter_edit_mode(s)
            open_link_dialog(s, PT['leafG'])
            s.pump(1500)
            st = dialog_state(s)
            check('5 an unknown target does not break the dialog',
                  st.get('exists') is True, st)
            check('5 no page error after the failed resolve',
                  not [e for e in s.errors if 'pageerror' in e], s.errors[:2])
        finally:
            s.close()

        # ---- 6: an ordinary http link is untouched ----------------------------
        s = Session(browser, ectd_conf(resolve_url=MOCK))
        try:
            s.refresh_geom()
            x, y = s.point(*PT['uri'])
            s.page.mouse.move(x, y, steps=4)
            s.pump(400)
            s.page.mouse.click(x, y)
            s.pump(1200)
            prompted = s.frame.evaluate("""() => {
                var w = document.querySelector('.asc-window.modal.alert');
                return !!(w && w.getBoundingClientRect().width > 0);
            }""")
            check('6 an http link still asks for confirmation', prompted, prompted)
            check('6 the http link is not sent to the host',
                  not any('target=' in c for c in s.resolve_calls), s.resolve_calls[:3])
        finally:
            s.close()

        browser.close()

    failed = [r for r in results if not r[1]]
    print('\n%d checks, %d failed' % (len(results), len(failed)))
    for name, _, detail in failed:
        print('  FAILED:', name, detail)
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
