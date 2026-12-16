"""The text of a page as the model gets it, with open pop-ups first, and whether a bot check stands on it. Both
browsers use it: runner.py in the Run container and login_browser.py on the credential host.

A site often adds its pop-up at the very end of the page, so on a long page a plain cut at the limit loses exactly what
covers the screen: the login box, the site's answer, a bot check (toolkit.fun, 2026-12-16)."""
import re
import time

TEXT_LIMIT = 4000
DIALOG_HEAD = '[页面上打开着的弹窗]\n'
PAGE_HEAD = '\n[弹窗后面的页面]\n'
# Open and on screen, the outermost of nested ones, modal ones first and then the latest in the page.
DIALOGS_SCRIPT = """() => {
  const modal = el => el.matches(':modal') || el.getAttribute('aria-modal') === 'true';
  const open = [...document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [aria-modal=true]')].filter(el => {
    if (el.matches('dialog:not([open])') || el.closest('[aria-hidden=true]')) return false;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth;
  });
  return open.filter(el => !open.some(other => other !== el && other.contains(el))).reverse()
    .sort((a, b) => modal(b) - modal(a)).slice(0, 5).map(el => el.innerText || '').filter(text => text.trim());
}"""


def split_dialogs(page, body):
    """(the open pop-ups' text, the rest of the page's text), both whole: the caller hides what it must before the cut.
    A page that cannot be asked is read as it was: body text only."""
    try:
        found = page.evaluate(DIALOGS_SCRIPT)
        dialogs = [text.strip() for text in found if isinstance(text, str) and text.strip()]
    except Exception:
        return '', body
    for text in dialogs:
        at = body.rfind(text)  # a pop-up is usually last in the page
        if at >= 0:
            body = body[:at] + body[at + len(text):]
    return '\n\n'.join(dialogs), body


def compose(dialogs, rest, limit=TEXT_LIMIT):
    """At most `limit` characters. On a long page the pop-ups get half, so a long one never pushes the page out."""
    if not dialogs.strip():
        return rest[:limit]
    room = limit - len(DIALOG_HEAD) - len(PAGE_HEAD)
    dialogs = dialogs[:max(room // 2, room - len(rest))]
    return (DIALOG_HEAD + dialogs + (PAGE_HEAD + rest if rest.strip() else ''))[:limit]


# Bot checks by the address of their frame, and the hidden field each fills in once passed.
BOT_CHECKS = (
    ('Cloudflare', re.compile(r'^https://challenges\.cloudflare\.com/'), 'cf-turnstile-response'),
    # Not size=invisible: that badge shows nothing to do (a puzzle it opens is a bframe of its own).
    ('reCAPTCHA', re.compile(r'^https://(?:www\.)?(?:google\.com|recaptcha\.net)/recaptcha/(?:api2|enterprise)/(?:anchor\?(?!.*\bsize=invisible\b)|bframe)'), 'g-recaptcha-response'),
    ('hCaptcha', re.compile(r'^https://(?:[a-z0-9-]+\.)*hcaptcha\.com/'), 'h-captcha-response'),
    ('Arkose', re.compile(r'^https://(?:[a-z0-9-]+\.)+(?:arkoselabs|funcaptcha)\.com/'), 'fc-token'),
    ('DataDome', re.compile(r'^https://geo\.captcha-delivery\.com/'), ''),
)
BOT_CHECK_MIN_PX = 30
# Where a check's own script or frame comes from. When one of these cannot be reached there is nothing to find on the
# page: toolkit.fun leaves an empty box with no field in it (2026-12-16, a login browser that reached only the site).
BOT_CHECK_SOURCES = (
    ('Cloudflare', re.compile(r'^https://challenges\.cloudflare\.com/')),
    ('reCAPTCHA', re.compile(r'^https://(?:www\.)?(?:google\.com|recaptcha\.net|gstatic\.com)/recaptcha/')),
    ('hCaptcha', re.compile(r'^https://(?:[a-z0-9-]+\.)*hcaptcha\.com/')),
    ('Arkose', re.compile(r'^https://(?:[a-z0-9-]+\.)+(?:arkoselabs|funcaptcha)\.com/')),
    ('DataDome', re.compile(r'^https://(?:[a-z0-9-]+\.)*captcha-delivery\.com/')),
)
BOT_CHECK_SETTLE_MS = 5000
BOT_CHECK_POLL_MS = 500
# Whether each field of this name is filled in, never what is in it.
PASSED_SCRIPT = "name => [...document.getElementsByName(name)].map(field => Boolean(field.value))"
# Cloudflare made room for its check and drew nothing there (toolkit.fun, 2026-12-16): about the size of the check.
EMPTY_CHECK_SCRIPT = """() => [...document.getElementsByName('cf-turnstile-response')].some(field => {
  if (field.value) return false;
  return [field.parentElement, field.parentElement && field.parentElement.parentElement].some(el => {
    if (!el || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width >= 120 && box.height >= 40 && box.height <= 160;
  });
})"""


def bot_check(page):
    """The name of a bot check that shows on the page and is not passed yet, or ''. Found by the browser's own list of
    frames: Cloudflare puts its frame in a closed shadow root, where no selector reaches. Nothing in a check is read or
    touched. A page that cannot be asked has none."""
    try:
        for frame in list(page.frames):
            if frame == page.main_frame:
                continue
            try:
                element = frame.frame_element()
                # A frame the allowlist refused shows an error page; the address it was given still says what it is.
                addresses = [frame.url or '', element.get_attribute('src') or '']
                found = next(((name, field) for name, address, field in BOT_CHECKS if any(address.match(each) for each in addresses)), None)
                if not found or not element.is_visible():
                    continue
                box = element.bounding_box()
                if not box or box['width'] < BOT_CHECK_MIN_PX or box['height'] < BOT_CHECK_MIN_PX:
                    continue
                passed = page.evaluate(PASSED_SCRIPT, found[1]) if found[1] else []
                if passed and all(value is True for value in passed):
                    continue
                return found[0]
            except Exception:
                continue  # this frame just went away
        return 'Cloudflare' if page.evaluate(EMPTY_CHECK_SCRIPT) is True else ''
    except Exception:
        return ''


class RefusedChecks:
    """Which bot checks this page asked for and could not reach. Only the script or the frame itself counts, and only
    while this page is open: a request the page gave up on itself says nothing."""

    def __init__(self, page):
        self.names = []
        self.page = page
        page.on('requestfailed', self._failed)
        page.on('requestfinished', self._finished)
        page.on('request', self._asked)

    @staticmethod
    def _source(request):
        if request.resource_type not in ('script', 'document'):
            return ''
        return next((name for name, address in BOT_CHECK_SOURCES if address.match(request.url)), '')

    def _failed(self, request):
        name = self._source(request)
        if name and 'ERR_ABORTED' not in (request.failure or '') and name not in self.names:
            self.names.append(name)

    def _finished(self, request):
        name = self._source(request)
        if name in self.names:
            self.names.remove(name)

    def _asked(self, request):
        # Opening another page starts over. Not on 'framenavigated': a page that only changes its own address fires it too.
        try:
            if request.is_navigation_request() and request.frame == self.page.main_frame:
                self.names.clear()
        except Exception:
            pass  # a frame not there yet is not the page itself

    def name(self):
        return self.names[0] if self.names else ''


def settled_bot_check(page, most_ms=BOT_CHECK_SETTLE_MS):
    """bot_check, after giving one that passes by itself (「Verifying…」, 「Just a moment…」) up to `most_ms`."""
    deadline = time.monotonic() + min(most_ms, BOT_CHECK_SETTLE_MS) / 1000
    while True:
        name = bot_check(page)
        left = int((deadline - time.monotonic()) * 1000)
        if not name or left <= 0:
            return name
        page.wait_for_timeout(min(BOT_CHECK_POLL_MS, left))


def refused_check_note(name, what_next):
    return f'这一页要用人机验证（{name}），但这个浏览器连不上它的网址，验证画不出来，人也做不了。不要想办法绕过，也不要反复重试。{what_next}'


def bot_check_note(name, what_next):
    return f'这一页上有人机验证（{name}），还没通过。它要由人来做：不要点它，不要想办法绕过，也不要反复重试。{what_next}'
