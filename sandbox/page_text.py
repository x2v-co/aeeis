"""The text of a page as the model gets it, with open pop-ups first, its form fields with a selector for each, and
whether a bot check stands on it. Both browsers use it: runner.py in the Run container and login_browser.py on the credential host.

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


FORM_FIELDS_MAX = 60
FORM_LINE_CHARS = 400
# Together with the page text this must fit what the model gets of one result (prompt-context.ts).
FORM_CHARS = 3000
FORM_FRAMES_MAX = 8
FORM_READ_MS = 1500
# Every field a person could fill in, in page order, then the buttons that send it: "<selector> | <kind> | <label> | ...".
# The words of a page never say how to address its boxes, so without this the model guesses selectors. What is typed in
# a box is never read, only whether something is. Playwright's own selectors reach into open shadow roots, so this does too.
FORM_SCRIPT = r"""(body, max) => {
  const all = [];
  const walk = root => { for (const el of root.querySelectorAll('*')) { all.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
  walk(body.ownerDocument);
  const clean = (text, most = 100) => { const line = (text || '').replace(/\s+/g, ' ').trim(); return line.length > most ? line.slice(0, most - 1) + '…' : line; };
  const seen = el => {
    if (!el || !el.checkVisibility({ visibilityProperty: true })) return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const once = selector => { try { return all.filter(el => el.matches(selector)).length === 1; } catch { return false; } };
  const quoted = text => '"' + text.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const address = el => {
    const tag = el.tagName.toLowerCase(), tries = [];
    const by = (name, extra = '') => { const value = el.getAttribute(name); if (value && value.length <= 150 && !/[\n\r]/.test(value)) tries.push(`${tag}[${name}=${quoted(value)}]${extra}`); };
    if (/^[A-Za-z][\w-]{0,99}$/.test(el.id)) tries.push('#' + el.id); else by('id');
    if (['radio', 'checkbox'].includes(el.type) && el.hasAttribute('value')) by('name', `[value=${quoted(el.getAttribute('value'))}]`);
    for (const name of ['name', 'data-testid', 'aria-label', 'placeholder']) by(name);
    if (tag === 'button' || tag === 'input') by('type');
    return tries.find(once) || `${tag} >> nth=${all.filter(other => other.tagName === el.tagName).indexOf(el)}`;
  };
  // A label that wraps its field also holds the field's own words (a select's options): those are not the label.
  const words = el => {
    if (!el) return '';
    if (!el.querySelector('select, textarea')) return el.innerText || el.textContent;
    const copy = el.cloneNode(true);
    copy.querySelectorAll('select, textarea, script, style').forEach(each => each.remove());
    return copy.textContent;
  };
  const label = el => {
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    const own = clean(ids.map(id => words(el.getRootNode().getElementById?.(id))).join(' ')) || clean(el.getAttribute('aria-label'))
      || clean([...(el.labels || [])].map(words).join(' ')) || clean(el.placeholder) || clean(el.title);
    const group = ['radio', 'checkbox'].includes(el.type) || ['radio', 'checkbox'].includes(el.getAttribute('role'))
      ? clean(el.closest('fieldset')?.querySelector('legend')?.innerText || el.closest('[role=radiogroup], [role=group]')?.getAttribute('aria-label')) : '';
    return (group ? group + ': ' : '') + (own || clean(el.name) || '(no label)');
  };
  const HINTS = { date: 'type as YYYY-MM-DD', time: 'type as HH:MM', month: 'type as YYYY-MM', week: 'type as YYYY-Www', 'datetime-local': 'type as YYYY-MM-DDTHH:MM', file: 'this tool cannot upload files' };
  const ROLES = ['textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'spinbutton', 'slider'];
  const fields = [], buttons = [];
  for (const el of all) {
    const tag = el.tagName, role = el.getAttribute('role') || '', type = tag === 'INPUT' ? el.type : '';
    if (type === 'hidden') continue;
    if (tag === 'BUTTON' || ['submit', 'button', 'image', 'reset'].includes(type) || role === 'button') {
      if (seen(el) && !ROLES.includes(role)) buttons.push(el);
      else if (!ROLES.includes(role)) continue;
    }
    const native = ['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) && !['submit', 'button', 'image', 'reset'].includes(type);
    if (!native && !ROLES.includes(role) && !(el.isContentEditable && !el.parentElement?.isContentEditable)) continue;
    // Sites draw their own boxes over a hidden checkbox, radio or file input: its label is what shows.
    if (!seen(el) && !(['checkbox', 'radio', 'file'].includes(type) && [...(el.labels || [])].some(seen))) continue;
    const kind = tag === 'SELECT' ? (el.multiple ? 'select, several' : 'select') : tag === 'TEXTAREA' ? 'textarea' : native && !['checkbox', 'radio', 'switch', 'combobox'].includes(role) ? type : role || 'textbox';
    const parts = [address(el), kind, label(el)];
    if (el.required || el.getAttribute('aria-required') === 'true') parts.push('required');
    if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (el.readOnly && !['checkbox', 'radio'].includes(type)) parts.push('read-only');
    if (HINTS[type]) parts.push(HINTS[type]);
    if (tag === 'SELECT') {
      const options = [...el.options].filter(option => !option.disabled), chosen = [...el.selectedOptions].map(option => clean(option.label, 40)).filter(Boolean);
      parts.push('chosen: ' + (chosen.join(', ') || 'nothing'));
      parts.push('options: ' + options.slice(0, 30).map(option => clean(option.label, 40) || '(blank)').join(', ') + (options.length > 30 ? ` … (${options.length} in all)` : ''));
    } else if (['checkbox', 'radio'].includes(type)) parts.push(el.checked ? 'on' : 'off');
    else if (el.hasAttribute('aria-checked')) parts.push(el.getAttribute('aria-checked') === 'true' ? 'on' : 'off');
    else if (native) parts.push(el.value ? 'filled' : 'empty');
    if (el.getAttribute('aria-invalid') === 'true') parts.push('the site marks it as wrong');
    fields.push(parts.join(' | '));
  }
  if (!fields.length) return [];
  const sends = el => el.type === 'submit' && el.closest('form') ? 0 : el.closest('form, dialog, [role=dialog]') ? 1 : 2;
  const last = buttons.map((el, at) => [sends(el), at, el]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, 10)
    .map(([, , el]) => [address(el), 'button', clean(el.innerText || el.value || el.getAttribute('aria-label') || el.title, 60) || '(no label)', ...(el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true' ? ['disabled'] : [])].join(' | '));
  return [...fields.slice(0, max), ...(fields.length > max ? [`(${fields.length - max} more fields not listed)`] : []), ...last];
}"""
# One selector for a frame's element, in the page that holds it.
FRAME_SCRIPT = r"""el => {
  const frames = [...document.querySelectorAll('iframe, frame')], tag = el.tagName.toLowerCase();
  for (const name of ['id', 'name', 'title']) {
    const value = el.getAttribute(name);
    if (value && value.length <= 150 && !/["\\\n]/.test(value) && frames.filter(each => each.getAttribute(name) === value).length === 1) return `${tag}[${name}="${value}"]`;
  }
  return `${tag} >> nth=${[...document.querySelectorAll(tag)].indexOf(el)}`;
}"""
# Playwright's own way (frame_locator) to go on inside a frame within one selector.
IN_FRAME = ' >> internal:control=enter-frame >> '


def frame_path(frame):
    """What goes before a selector for a field inside this frame, or None for one that does not show or is a bot check:
    that is a person's to do, so its fields are never offered."""
    path = ''
    while frame.parent_frame:
        element = frame.frame_element()
        addresses = [frame.url or '', element.get_attribute('src') or '']
        if any(address.match(each) for _, address in BOT_CHECK_SOURCES for each in addresses):
            return None
        box = element.bounding_box()
        if not element.is_visible() or not box or box['width'] < BOT_CHECK_MIN_PX or box['height'] < BOT_CHECK_MIN_PX:
            return None
        path = element.evaluate(FRAME_SCRIPT) + IN_FRAME + path
        frame = frame.parent_frame
    return path


def form_fields(page):
    """The fields of the page's forms, one line each, those in frames too (many sites embed their form). A page that
    cannot be asked has none: this only helps, it never fails a call."""
    lines = []
    try:
        frames = [page.main_frame, *[frame for frame in page.frames if frame != page.main_frame]][:FORM_FRAMES_MAX + 1]
    except Exception:
        return []
    for frame in frames:
        try:
            path = frame_path(frame)
            if path is None:
                continue
            found = frame.locator('body').first.evaluate(FORM_SCRIPT, FORM_FIELDS_MAX, timeout=FORM_READ_MS)
            lines.extend((path + line if not line.startswith('(') else line)[:FORM_LINE_CHARS] for line in found)
        except Exception:
            continue  # still loading, or just went away
    kept, room = [], FORM_CHARS
    for line in lines:
        room -= len(line) + 1
        if room < 0:
            kept.append('(more fields not listed)')
            break
        kept.append(line)
    return kept


# A box the site hides behind its own drawing cannot be clicked itself; a person clicks its label.
LABEL_CLICK_SCRIPT = """(el, want) => {
  if (el.checked === want) return true;
  const label = [...(el.labels || [])].find(each => each.checkVisibility({ visibilityProperty: true }));
  if (!label || el.disabled) return false;
  label.click();
  return el.checked === want;
}"""


def choose(page, step):
    """The `select` and `check` steps, the same in both browsers."""
    if step['action'] == 'select':
        options = step['option'] if isinstance(step['option'], list) else [step['option']]
        # A plain string matches an option's value or its label.
        page.select_option(step['selector'], options)
        return
    want = step.get('checked', True) is not False
    element = page.wait_for_selector(step['selector'], state='attached')
    if element.is_visible() or not element.evaluate(LABEL_CLICK_SCRIPT, want):
        element.set_checked(want)
