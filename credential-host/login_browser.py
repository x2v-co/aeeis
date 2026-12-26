"""One login browser (credential vault design sections 5.1-5.4): one credential, one Run, its own container.

It speaks JSON lines with host.py on stdin and stdout. host.py sends `open`, then `browse` as often as the Run asks,
then `close`. While a `browse` runs, this side asks host.py for what only the API may decide, one line each, and waits
for the answer line:

  {"need": "check"}                                     checks 1 and 2 again, before every step
  {"need": "fill", "field": "password", "origin": ...}  a value, after checks 3 and 4 passed on this page
  {"need": "report", "report": {...}}                   a refusal or something hidden
  {"need": "save", "session": {...}}                    a login worked: keep it
  {"need": "drop"}                                      a saved login no longer works
  {"need": "new_credential", "label": ..., ...}         a sign-up (section 5.6): make the credential and its password
  {"need": "signed_up", "origin": ..., "hosts": [...]}  the sign-up worked: the account is usable from now on

and ends with {"result": {...}} or {"error": "...", "reason": "..."}.

A browser opened with `signUp` (section 5.6) has no credential until a `new_credential` step: it reaches the hosts the
Run's own computer may reach. That step makes the credential (the API generates the password) and types the password
into the page through `fill`, like any saved one. Once a login shows, the browser says `signed_up` and from then on
reaches only the credential's sites and the hosts the sign-up loaded from.

What it never offers: evaluating script for the model, reading an input's value, a CDP port (Playwright talks to
Chromium over a pipe). Text and screenshots pass the redaction table before they leave; filled inputs and anything the
table would hide are painted over in screenshots.
"""
import base64
import json
import os
import re
import socket
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
# One file for both browsers: beside this one in the image, in sandbox/ in the repository.
sys.path.append(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'sandbox'))
import page_text  # noqa: E402
import vault_checks  # noqa: E402

PROXY = os.environ.get('AEEIS_LOGIN_PROXY_SCRIPT', '/opt/aeeis/proxy.py')
PROXY_PORT = int(os.environ.get('AEEIS_LOGIN_PROXY_PORT', '3128'))
STEP_TIMEOUT_MS = 30000
# A link or button that opens a site's login form ("登录 / 注册", "Sign in"). Not one that signs out, and not another
# way in (a third party, a phone code, a QR code): those are not this credential's form.
LOGIN_LINK = re.compile(r'登录|登入|log\s*-?\s*in|sign\s*-?\s*in', re.I)
NOT_LOGIN_LINK = re.compile(r'退出|注销|登出|log\s*-?\s*out|sign\s*-?\s*out|google|github|apple|facebook|microsoft|twitter|微信|wechat|qq|微博|钉钉|飞书|'
    r'扫码|二维码|qr|手机|短信|验证码|\bsms\b|\bwith\b|使用|通过|第三方|\bsso\b|后', re.I)
# The plain ones first: "登录", "登录 / 注册", "Sign in".
PLAIN_LOGIN_LINK = re.compile(r'^(登录|登入|log\s*-?\s*in|sign\s*-?\s*in)(\s*/\s*(注册|sign\s*-?\s*up|register))?$|^(注册|sign\s*-?\s*up|register)\s*/\s*(登录|log\s*-?\s*in|sign\s*-?\s*in)$', re.I)
LOGIN_LINK_MAX_CHARS = 24
LOGIN_LINK_TRIES = 3
LOGIN_FORM_WAIT_MS = 5000
# A browser call has 60 s in all (the engine's tool timeout, less the sandbox's margin): looking for the login form
# gets this much of it, whatever the number of links, so the sign-in itself and the page still fit.
LOGIN_LINK_BUDGET_MS = 20000
SETTLE_MS = 1500  # announcements and cookie banners that cover the page usually show up within this
# How long a sent login form may take to go away (cn.toolkit.fun runs a bot check before it answers) before it is
# judged, and again after its own button was clicked. Both fit in a browser call's 60 s with the form search.
SEND_WAIT_MS = 8000
# The whole sign-in (finding the form, a username-first page, the site's answer, its own button) keeps to this, so a
# browser call (60 s, less the sandbox's margin) still has room to open the page and send it back.
SIGN_IN_BUDGET_MS = 40000
# A signed-in page can first draw itself signed out (登录 / 注册) until the site has asked its server who is there
# (run_a57f9e91). How long such a page gets to catch up before the login counts as ended, looked at every SIGNED_OUT_POLL_MS.
SIGNED_OUT_SETTLE_MS = 8000
SIGNED_OUT_POLL_MS = 500
# Everything one browser call waits for (settling, signing in, loading) keeps to this: the call has 60 s, the sandbox
# gives up 5 s before that, and the page still has to be read and sent back.
CALL_BUDGET_MS = 48000
# The least a page load at the end of a call gets, even when the budget is spent: enough to notice it already loaded.
LOAD_FLOOR_MS = 1000
# A page that has loaded but shows no text yet (a site that redirects and then draws itself with script, run_038a9ce8)
# gets this long to show some before it is read. Part of the time CALL_BUDGET_MS leaves for reading the page.
EMPTY_PAGE_WAIT_MS = 3000
EMPTY_PAGE_POLL_MS = 250
# Reading the page at the end of a call, retries and waits included, keeps to this: what CALL_BUDGET_MS leaves of the
# call's 60 s (less the sandbox's 5 s margin), with a little room for the screenshot and the reply.
READ_BUDGET_MS = 6000
# A saved login's browser reaches its own sites, their helper hosts, and this: without it a bot check is a blank space
# nobody can do (toolkit.fun, 2026-12-16). Serves Cloudflare's checks and nothing a page could be sent to by others.
BOT_CHECK_HOSTS = frozenset({'challenges.cloudflare.com'})
# Cookies every visit changes (analytics, bot checks): they say nothing about a login.
NOT_LOGIN_COOKIE = re.compile(r'^(_ga|_gid|_gat|_gcl|_fbp|_fbc|__cf|cf_|_cfuvid|hm_|_clck|_clsk|_hj|__utm|_uet|_tt_|ttwid|_ym)', re.I)
# Cookies a site sets, and may renew on every response, for anyone: no evidence that a sign-up worked (section 5.6). Whole
# parts of a name, so that `langfuse_session` is not taken for a language setting.
NOBODY_PARTS = {'anon', 'anonymous', 'visitor', 'guest'}
SETTING_PARTS = {'consent', 'cookieconsent', 'locale', 'lang', 'language', 'i18n', 'theme', 'device', 'timezone', 'tz'}
LOGIN_NAME = re.compile(r'session|token|auth|sid|login|remember|jwt', re.I)
# A page that waits for the new account to be confirmed (section 5.6): a box for a code, its address, or its words.
CODE_BOXES = ', '.join(['input[autocomplete~="one-time-code" i]', *(f'input[{at}*="{word}" i]' for at in ('name', 'id') for word in ('otp', 'verif', 'onetime', 'one-time', 'one_time', 'passcode', 'confirmation_code', 'confirmation-code', 'confirmationcode')),
    *(f'input[{at}*="{word}" i]' for at in ('placeholder', 'aria-label') for word in ('verification code', 'confirmation code', 'one-time', '6-digit', '验证码'))])
DIGIT_BOXES = 'input[maxlength="1"]'
CONFIRM_WORDS = re.compile('|'.join([
    r"\bcheck (?:your )?(?:e-?mail|inbox)\b", r"\b(?:verify|confirm|activate) (?:your )?(?:e-?mail|registration|sign-?up|phone|mobile)\b", r"\b(?:verify|confirm|activate) your account\b",
    r"\b(?:verification|confirmation|activation) (?:e-?mail|link|code)\b",
    r"\b(?:e-?mail|link|code) (?:has been|was|we(?:'ve|’ve| have)?(?: just)?) (?:e-?mailed|sent)\b",
    r"\bwe(?:'ve|’ve| have)? (?:just )?(?:sent|e-?mailed) (?:you )?an? (?:[\w-]+ ){0,3}(?:e-?mail|link|code|message)\b",
    r"\benter (?:the |your |a |an )?(?!(?:promo|coupon|invit|referral|gift|discount|zip|post|country|area|source|qr))(?:[\w-]+ )?code\b",
    r"查收.{0,8}(?:邮件|邮箱)", r"请.{0,4}查看.{0,8}(?:邮件|邮箱)",
    r"(?:验证|确认|激活)(?:你的|您的)?(?:邮箱|邮件|电子邮件|手机|账号|账户|帐号|注册)(?!.{0,2}(?:成功|通过|完成))",
    r"(?:邮箱|邮件|手机号?|账号|账户)验证(?!成功|通过|完成)", r"输入.{0,10}验证码",
    r"(?:邮件|验证码|链接)已经?(?:发送|发到|寄)", r"向.{1,80}(?:发送|发)了?.{0,8}(?:邮件|验证码|链接)", r"(?:前往|去|请到|打开)(?:你的|您的)?邮箱",
]), re.I)
CONFIRM_PATH = re.compile(r'(?:verify|confirm|check|activate)[-_]?(?:your[-_]?)?(?:e?mail|inbox|account)|(?:email|account)[-_]?(?:verification|confirmation|activation)'
    r'|/(?:verify|verification|confirm|confirmation|activate|activation)/?$', re.I)
CONFIRM_SHORT_TEXT = 400
# The button that sends a login form, for forms that Enter does not send ("继续 →", "登录", "Sign in").
SUBMIT_BUTTON = re.compile(r'^(继续|登录|登入|下一步|确定|log\s*-?\s*in|sign\s*-?\s*in|continue|next|submit)\b', re.I)
TEXT_LIMIT = page_text.TEXT_LIMIT
MAX_STEPS = 30
# A person doing one step the site wants (credential vault section 5.5): what the Bot may ask for, and the frames and
# input the credential host relays between this browser and the person's screen.
HUMAN_KINDS = ('captcha', 'sms', 'app_confirm', 'email', 'other')
# What a sign-up (section 5.6) takes from the model, and how many hosts it reports as the account's helpers.
SIGN_UP_LABEL_MAX = 80
SIGN_UP_HOSTS_MAX = 200
HUMAN_REASON_MAX = 80
# How long the person is told that the page could not open a site, and how often going back from its error page is tried.
LEFT_SHOWN_SECONDS = 20
RETURN_RETRY_SECONDS = 10
# The words around a text box, to tell a code box a site gave no telling name (the same form asks for the code).
BOX_AROUND_SCRIPT = "el => (el.closest('[role=dialog], dialog, form')?.innerText || '').slice(0, 600)"
PLAIN_BOXES = 'input:not([type]), input[type=text], input[type=tel], input[type=number]'
FRAME_QUALITY = 60
MAX_INPUT_EVENTS = 50
INPUT_KEY = re.compile(r'^[A-Za-z0-9]$|^(Enter|Tab|Backspace|Delete|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space)$')
INPUT_TEXT_MAX = 200
PROTOCOL_OUT = sys.stdout
# Nothing else may write to the protocol stream: Playwright and Chromium chatter goes to stderr.
sys.stdout = sys.stderr


class Refused(Exception):
    """retry: the step itself was wrong for this page (no such box, no login form), so the Bot may try another step.
    Without it the refusal is the vault's or the owner's (a check failed, a value was not given, a page is blocked)."""
    def __init__(self, message, reason=None, retry=False):
        super().__init__(message)
        self.reason = reason or message
        self.retry = retry


def send(message):
    PROTOCOL_OUT.write(json.dumps(message, ensure_ascii=False) + '\n')
    PROTOCOL_OUT.flush()


def ask(message):
    send(message)
    line = sys.stdin.readline()
    if not line:
        raise SystemExit(0)
    return json.loads(line)


ATTRS_SCRIPT = """el => ({
  tag: el.tagName, type: el.getAttribute('type') || '', autocomplete: el.getAttribute('autocomplete') || '',
  inputmode: el.getAttribute('inputmode') || '', maxlength: el.getAttribute('maxlength') || '',
  editable: !el.disabled && !el.readOnly
})"""

# Leaf-ish elements with their own text and where they are, for painting over what the redaction table would hide.
TEXT_BOXES_SCRIPT = """() => {
  const out = [];
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  while (walker.nextNode() && out.length < 5000) {
    const node = walker.currentNode;
    if (!node.textContent || node.textContent.trim().length < 8 || !node.parentElement) continue;
    const range = document.createRange(); range.selectNodeContents(node);
    for (const r of range.getClientRects()) if (r.width && r.height) out.push({ text: node.textContent, x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height });
  }
  for (const el of document.querySelectorAll('input, textarea')) {
    const value = el.value || '';
    if (value.length < 8) continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.height) out.push({ text: value, x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height });
  }
  return out;
}"""

PAINT_SCRIPT = """boxes => {
  const layer = document.createElement('div');
  layer.setAttribute('data-aeeis-redaction', '');
  layer.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none';
  for (const b of boxes) {
    const d = document.createElement('div');
    d.style.cssText = `position:absolute;left:${b.x - 2}px;top:${b.y - 2}px;width:${b.w + 4}px;height:${b.h + 4}px;background:#000`;
    layer.appendChild(d);
  }
  (document.body || document.documentElement).appendChild(layer);
}"""
UNPAINT_SCRIPT = "() => document.querySelectorAll('[data-aeeis-redaction]').forEach(el => el.remove())"


def wait_for_port(port, child, seconds=10):
    """Until the proxy accepts connections: Chromium's first request must not race its start."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if child.poll() is not None:
            raise RuntimeError('the egress proxy did not start')
        try:
            socket.create_connection(('127.0.0.1', port), timeout=0.5).close()
            return
        except OSError:
            time.sleep(0.05)
    raise RuntimeError('the egress proxy did not start in time')


def anonymous_cookie(name):
    """Whether a cookie says nothing about who is there, by its name: a form's csrf token, a visitor's id, a setting."""
    name = str(name or '')
    parts = set(re.split(r'[^a-z0-9]+', re.sub(r'([a-z0-9])([A-Z])', r'\1_\2', name).lower()))
    if re.search(r'csrf|xsrf', name, re.I) or parts & NOBODY_PARTS:
        return True
    return bool(parts & SETTING_PARTS) and not LOGIN_NAME.search(name)


class LoginBrowser:
    def __init__(self):
        self.playwright = None
        self.browser = None
        self.context = None
        self.page = None
        self.proxy = None
        self.credential = None
        self.table = vault_checks.RedactionTable()
        self.refused_checks = None
        self.filled = []  # element handles typed into, painted over in screenshots
        self.restored = False
        self.signed_in = False  # this browser is signed in: a saved login restored, or a sign-in that worked
        self.auto_sign_in_tried = False  # signed in by itself once; again only when the model asks (fills are counted)
        self.pending_login = None  # where a password went in when the login did not look done yet: looked at again next call
        self.sign_in_deadline = None  # time.monotonic() by which the current sign-in must be done
        self.call_deadline = None  # time.monotonic() by which this call's waiting must be done
        self.before_login = None  # the cookies as they were when a password was first typed
        self.password_typed = False  # a password went into the page during this browse
        self.blocked = {}  # rule -> refusals this browse; the first is reported at once, the rest in one line at the end
        self.leaks_reported = set()  # (address, action, labels) already recorded, so an unchanged page is not counted twice
        self.human_from = None  # the page a person was asked to help on (section 5.5): where their login is judged from
        self.with_person = False  # a person is on the page right now: it must not end on an error page they cannot leave
        self.reachable = None  # the hosts the proxy lets through; None when egress checks are off (tests)
        self.unopened = None  # {'host', 'refused', 'at'}: the last site the person's page could not open
        self.return_at = 0.0  # time.monotonic() before which going back from an error page is not tried again
        # Section 5.6, a browser opened to sign up: {'from': the page the new password went in on (None before
        # new_credential), 'hosts': every host the pages loaded from}. None once the sign-up is recognised.
        self.sign_up = None
        self.auto_sign_in_held = False  # the browser the sign-up began in: the account may not exist yet, so no signing in unasked
        self.opened_to_sign_up = False  # the Bot names this browser by the credential it made: every answer says which
        self.weak_password = False

    # -- lifecycle ------------------------------------------------------------------------------------------------

    def open(self, message):
        from playwright.sync_api import sync_playwright
        sign_up = message.get('signUp')
        # With both, the account exists and its sign-up is not recognised yet: its first browser closed before that.
        self.credential = message.get('credential') if sign_up else message['credential']
        for item in message.get('redact', []):
            self.table.add(item['label'], item['value'])
        if sign_up:
            # Section 5.6: no account yet. Until there is one, this browser reaches what the Run's own computer may.
            self.sign_up = {'from': None, 'hosts': set()}
            self.opened_to_sign_up = True
            self.auto_sign_in_held = self.credential is None
            hosts, ports = self.credential_hosts() if self.credential else ([], [])
            hosts = sorted({*hosts, *(str(host).lower() for host in (sign_up.get('egress') or {}).get('hosts', []))})
        else:
            hosts, ports = self.credential_hosts()
        proxy = self.start_proxy(hosts, ports)
        self.playwright = sync_playwright().start()
        self.browser = self.playwright.chromium.launch(headless=True, args=['--no-sandbox', '--disable-dev-shm-usage'], **({'proxy': proxy} if proxy else {}))
        session = message.get('session')
        self.context = self.browser.new_context(
            viewport={'width': 1280, 'height': 800}, service_workers='block', accept_downloads=False,
            **({'storage_state': session['state']} if session else {}))
        self.restored = bool(session)
        self.signed_in = False
        self.auto_sign_in_tried = False
        self.pending_login = None
        self.context.route('**/*', self._route)
        self.page = self.context.new_page()
        self.page.set_default_timeout(STEP_TIMEOUT_MS)
        self.refused_checks = page_text.RefusedChecks(self.page)
        self.page.on('requestfailed', self._page_failed)
        return {'ok': True, 'restored': self.restored}

    def credential_hosts(self):
        """The credential's sites (with their own ports), the hosts they need, and the bot check a person may have to do."""
        sites = [vault_checks.urlsplit(origin) for origin in self.credential['origins']]
        hosts = sorted({site.hostname for site in sites} | set(self.credential.get('auxiliaryHosts', [])) | BOT_CHECK_HOSTS)
        ports = sorted({f'{site.hostname}:{site.port}' for site in sites if site.port and site.port != 443})
        return hosts, ports

    def start_proxy(self, hosts, ports):
        """Only these hosts, only public addresses (sandbox/proxy.py). None when egress checks are off (tests)."""
        if os.environ.get('AEEIS_LOGIN_EGRESS') == 'off':
            return None
        self.reachable = [host.lower() for host in hosts]
        self.proxy = subprocess.Popen([sys.executable, '-I', '-u', PROXY], env={'PATH': os.environ.get('PATH', ''), 'AEEIS_EGRESS_HOSTS': ','.join(hosts),
            'AEEIS_EGRESS_HOST_PORTS': ','.join(ports), 'AEEIS_PROXY_PORT': str(PROXY_PORT)},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        wait_for_port(PROXY_PORT, self.proxy)
        return {'server': f'http://127.0.0.1:{PROXY_PORT}'}

    def narrow(self):
        """Section 5.6: the sign-up worked, so from now on only the credential's sites and helper hosts."""
        if self.proxy is None:
            return
        self.proxy.kill()
        try:
            self.proxy.wait(timeout=5)
        except Exception:
            pass
        self.start_proxy(*self.credential_hosts())

    def close(self):
        for close in (lambda: self.context and self.context.close(), lambda: self.browser and self.browser.close(), lambda: self.playwright and self.playwright.stop()):
            try:
                close()
            except Exception:
                pass
        if self.proxy:
            self.proxy.kill()

    # -- guards ---------------------------------------------------------------------------------------------------

    def _route(self, route):
        """blockedPaths (section 5.4) on every request the page makes, not only the address the model asked for."""
        request = route.request
        if self.sign_up is not None:
            host = vault_checks.urlsplit(request.url).hostname
            if host and len(self.sign_up['hosts']) < SIGN_UP_HOSTS_MAX:
                self.sign_up['hosts'].add(host.lower())
        if self.credential is None:
            route.continue_()
            return
        # Section 5.5: a link to a site this browser may not open would leave the person on an error page with no way
        # back, and lose the form they were in. Aborted like this, the page stays where it is.
        leaving = self.with_person and self._is_page(request)
        host = (vault_checks.urlsplit(request.url).hostname or '').lower()
        if leaving and not self.reaches(host):
            self.unopened = {'host': host, 'refused': True, 'at': time.monotonic()}
            route.abort('aborted')
            return
        rule = vault_checks.is_blocked(self.credential['blockedPaths'], request.url, request.method, self.credential['origins'])
        if rule:
            # A page polling a blocked address must not turn into one record and one round trip per request.
            self.blocked[rule] = self.blocked.get(rule, 0) + 1
            if self.blocked[rule] == 1:
                self.report('path_denied', f'挡住的页面：{rule}', origin=vault_checks.origin_of(request.url))
            if leaving:
                self.unopened = {'host': host, 'refused': True, 'at': time.monotonic()}
            route.abort('aborted' if leaving else 'blockedbyclient')
            return
        if leaving:
            self.unopened = None  # going somewhere else: what did not open before is no longer news
        route.continue_()

    def _is_page(self, request):
        """Whether this request opens a page in the tab the person sees (not a frame, a picture or a pop-up)."""
        try:
            return request.is_navigation_request() and request.frame == self.page.main_frame
        except Exception:
            return False

    def reaches(self, host):
        """The proxy's own rule (sandbox/proxy.py): a host on the list, or under a `*.` entry."""
        if self.reachable is None:
            return True
        host = host.rstrip('.')
        return any(host.endswith(rule[1:]) and host != rule[2:] if rule.startswith('*.') else host == rule for rule in self.reachable)

    def _page_failed(self, request):
        """A page that did not open while a person was there. A redirect to a blocked site ends here: only the proxy sees it."""
        if not self.with_person or not self._is_page(request) or 'ERR_ABORTED' in str(request.failure or ''):
            return
        self.unopened = {'host': (vault_checks.urlsplit(request.url).hostname or '').lower(), 'refused': 'TUNNEL' in str(request.failure or ''), 'at': time.monotonic()}

    def return_from_error(self):
        """Takes the person back from Chromium's error page to the page before it, else to the page they were asked to help on."""
        if not self.with_person or not self.page.url.startswith('chrome-error:') or time.monotonic() < self.return_at:
            return
        self.return_at = time.monotonic() + RETURN_RETRY_SECONDS
        unopened = self.unopened  # going back opens a page too, and must not forget why
        for go in (lambda: self.page.go_back(timeout=5000, wait_until='commit'), lambda: self.page.goto(self.human_from, timeout=5000, wait_until='commit')):
            try:
                go()
            except Exception:
                pass
            self.unopened = unopened
            if not self.page.url.startswith('chrome-error:'):
                return

    def report_blocked(self):
        for rule, count in self.blocked.items():
            if count > 1:
                self.report('path_denied', f'挡住的页面：{rule}（这一步里又挡了 {count - 1} 次）')
        self.blocked = {}

    def report(self, action, reason, **extra):
        ask({'need': 'report', 'report': {'action': action, 'reason': reason[:300], **{k: v for k, v in extra.items() if v}}})

    def recheck(self):
        answer = ask({'need': 'check'})
        if not answer.get('ok'):
            raise Refused('不能再用这条凭据了：' + answer.get('reason', ''), answer.get('reason'))

    def _find(self, selector):
        for frame in [self.page.main_frame, *[f for f in self.page.frames if f != self.page.main_frame]]:
            handle = frame.query_selector(selector)
            if handle:
                # The frame it is really in, not the one searched: a selector may step into another site's frame
                # (page_text.IN_FRAME), and a value must be judged by the site that would get it.
                return handle, handle.owner_frame()
        return None, None

    def fill(self, field, selector):
        """Checks 3 and 4, then the value from the API, typed straight into the input."""
        handle, frame = self._find(selector)
        if handle is None:
            raise Refused(f'找不到输入框：{selector[:200]}', retry=True)
        attrs = handle.evaluate(ATTRS_SCRIPT)
        attrs['visible'] = handle.is_visible()
        reason = vault_checks.check_origins(self.page.url, frame.url, self.credential['origins']) or vault_checks.check_field(field, attrs)
        if reason:
            self.report('fill_denied', reason, origin=vault_checks.origin_of(self.page.url), field=field)
            raise Refused('没填：' + reason, reason)
        if field == 'password' and self.before_login is None:
            self.before_login = self.context.cookies()
        if field == 'password':
            # From here on a retry would type the password again: that spends the hourly fills and can lock the account.
            self.password_typed = True
        answer = ask({'need': 'fill', 'field': field, 'origin': self.page.url})
        if 'value' not in answer:
            raise Refused('没填：' + answer.get('reason', '密码库拒绝了'), answer.get('reason'))
        handle.fill(answer['value'])
        del answer
        self.filled.append(handle)
        return field

    def password_box(self):
        for handle in self.page.query_selector_all('input[type=password]'):
            if handle.is_visible():
                return handle
        return None

    USER_SELECTORS = ['input[autocomplete~=username]', 'input[type=email]', 'input[name*=user i]', 'input[name*=login i]', 'input[name*=email i]', 'input[id*=user i]', 'input[id*=login i]', 'input[id*=email i]']

    def login_boxes(self):
        user = next((s for s in self.USER_SELECTORS if (h := self.page.query_selector(s)) and h.is_visible()), None)
        return self.password_box(), user

    @staticmethod
    def link_key(text, handle, order):
        """Which link was tried: its text and where it is, so a dialog's button that reads like a covered link is new."""
        try:
            box = handle.bounding_box()
        except Exception:
            box = None
        return (text, round(box['x']), round(box['y'])) if box else (text, order)

    def login_links(self, tried=()):
        """The page's visible login links and buttons, plain ones first, leaving out the ones already tried."""
        found = []
        for order, handle in enumerate(self.page.query_selector_all('a, button, [role=button]')):
            try:
                if not handle.is_visible():
                    continue
                text = ' '.join((handle.inner_text() or '').split())
                if not text or len(text) > LOGIN_LINK_MAX_CHARS or not LOGIN_LINK.search(text) or NOT_LOGIN_LINK.search(text):
                    continue
                key = self.link_key(text, handle, order)
                if key in tried:
                    continue
                href = handle.evaluate('e => e.tagName === "A" && e.getAttribute("href") ? e.href : null')
                if href and not href.lower().startswith('javascript:') and vault_checks.origin_of(href) not in self.credential['origins']:
                    continue
            except Exception:
                continue
            found.append((0 if PLAIN_LOGIN_LINK.match(text) else 1, order, key, handle))
        return [(key, handle) for _, _, key, handle in sorted(found, key=lambda item: item[:2])]

    def open_login_form(self):
        """A page without a login form: click the site's own login link or button, the way a person would. Only a link
        that stays on the credential's sites; the fill checks still decide where a value may go.

        The links are looked for again after every try: a dialog that showed up late (cn.toolkit.fun's announcement)
        covers the header's 登录 link, so that click is refused, and the dialog often has a login button of its own.
        All of it within LOGIN_LINK_BUDGET_MS."""
        deadline = min(time.monotonic() + LOGIN_LINK_BUDGET_MS / 1000, self.sign_in_deadline or float('inf'))

        def left(most):
            return int(max(0, min(most, (deadline - time.monotonic()) * 1000)))

        self.page.wait_for_timeout(left(SETTLE_MS))
        tried = set()
        for _ in range(LOGIN_LINK_TRIES):
            if left(LOGIN_FORM_WAIT_MS) < 500:
                return False
            links = self.login_links(tried)
            if not links:
                return False
            key, handle = links[0]
            tried.add(key)
            before = self.page.url
            try:
                handle.click(timeout=left(LOGIN_FORM_WAIT_MS))
            except Exception:
                continue
            try:
                self.page.wait_for_load_state('load', timeout=max(1, left(LOGIN_FORM_WAIT_MS)))
                self.page.wait_for_selector('input[type=password]:visible, ' + ', '.join(s + ':visible' for s in self.USER_SELECTORS), timeout=max(1, left(LOGIN_FORM_WAIT_MS)))
            except Exception:
                pass
            if vault_checks.origin_of(self.page.url) in self.credential['origins'] and any(self.login_boxes()):
                return True
            if self.page.url != before:
                # The click went to another page: what is left to try belongs to the one it left.
                return False
        return False

    def left(self, most):
        """Milliseconds a sign-in wait may take: at most `most`, and no more than the sign-in has left (at least 1)."""
        if self.sign_in_deadline is None:
            return most
        return int(max(1, min(most, (self.sign_in_deadline - time.monotonic()) * 1000)))

    def login_cookies_on_site(self, page_url=None):
        """Cookies on the credential's own hosts (and `page_url`'s, when given) that changed since the password went in,
        leaving out the ones every visit changes. Evidence of a login when judging one long after it was sent."""
        hosts = {vault_checks.urlsplit(origin).hostname for origin in self.credential['origins']}
        if page_url:
            hosts.add(vault_checks.urlsplit(page_url).hostname or '')
        changed = vault_checks.login_cookies(self.before_login or [], self.context.cookies())
        def on_site(domain):
            domain = str(domain or '').lstrip('.').lower()
            return any(host == domain or host.endswith('.' + domain) for host in hosts)
        return [c for c in changed if on_site(c.get('domain')) and not NOT_LOGIN_COOKIE.match(str(c.get('name', '')))]

    def form_gone(self, timeout_ms):
        """Wait until no password box shows: the site took the login (or moved on). False if it is still there."""
        try:
            self.page.wait_for_selector('input[type=password]:visible', state='hidden', timeout=timeout_ms)
        except Exception:
            pass
        return self.password_box() is None

    def send_form(self):
        """After Enter: wait for the site's answer, and only if the form is still there with the password in it (Enter
        did not send it) click its own button, once, and wait again. A slow site keeps the box up while it answers, so
        judging at once would send the password twice or call a working login a failure."""
        if self.form_gone(self.left(SEND_WAIT_MS)):
            return
        password = self.password_box()
        if not password:
            return
        try:
            # Whether the box still holds something, never what: the value does not leave the page.
            if not password.evaluate('e => e.value.length > 0'):
                return
        except Exception:
            return
        # Only the password box's own form or dialog: never a header link that also says 登录.
        try:
            box = password.evaluate_handle('e => e.closest("form, dialog, [role=dialog], [aria-modal=true]")').as_element()
        except Exception:
            box = None
        if box is None:
            return
        for handle in box.query_selector_all('button, input[type=submit], [role=button]'):
            try:
                text = ' '.join((handle.inner_text() or handle.get_attribute('value') or '').split())
                if handle.is_visible() and SUBMIT_BUTTON.match(text) and not NOT_LOGIN_LINK.search(text):
                    handle.click(timeout=self.left(LOGIN_FORM_WAIT_MS))
                    self.form_gone(self.left(SEND_WAIT_MS))
                    return
            except Exception:
                continue

    def sign_in(self):
        """Finds the boxes by autocomplete and type (section 5.2). Two-page logins: username, Enter, then password.
        All of it within SIGN_IN_BUDGET_MS."""
        self.sign_in_deadline = min(time.monotonic() + SIGN_IN_BUDGET_MS / 1000, self.call_deadline or float('inf'))
        try:
            self._sign_in()
        finally:
            self.sign_in_deadline = None

    def _sign_in(self):
        password, user = self.login_boxes()
        if not password and not user and self.open_login_form():
            password, user = self.login_boxes()
        if not password and not user:
            raise Refused('这个页面上没有登录框：先打开网站的登录页（或点它的「登录」链接），再 sign_in；也可以用 fill_credential 指定输入框', retry=True)
        if user:
            self.fill('username', user)
            if not password:
                self.page.press(user, 'Enter')
                self.page.wait_for_selector('input[type=password]', state='visible', timeout=self.left(10000))
        self.fill('password', 'input[type=password]:visible')
        self.page.press('input[type=password]:visible', 'Enter')
        self.page.wait_for_load_state('load', timeout=self.left(30000))
        self.send_form()
        if self.credential.get('hasTotp'):
            code = self.page.query_selector('input[autocomplete~=one-time-code], input[inputmode=numeric]')
            if code and code.is_visible():
                self.recheck()
                self.fill('totp', 'input[autocomplete~=one-time-code], input[inputmode=numeric]')
                self.page.press('input[autocomplete~=one-time-code], input[inputmode=numeric]', 'Enter')
                self.page.wait_for_load_state('load', timeout=self.left(30000))

    # -- one browse -----------------------------------------------------------------------------------------------

    def human(self, op, message):
        """The credential host relaying for a person (section 5.5). A failure is an error, never a crash of this browser."""
        try:
            if op == 'frame':
                return self.frame()
            if op == 'input':
                return self.human_input(message.get('events'))
            return self.finish_human()
        except Exception as error:
            return {'error': '浏览器这一步没做成：' + self.table.redact(str(error).split('\n')[0][:200])[0]}

    def browse(self, message):
        from playwright.sync_api import Error as PlaywrightError
        steps = message.get('steps', [])[:MAX_STEPS]
        url = message.get('url')
        result = {'restoredSession': False}
        password_from = None
        self.blocked = {}
        self.password_typed = False
        self.with_person = False  # the Bot is back: an address it cannot open fails as it always does
        try:
            return self._browse(message, steps, url, result, password_from, PlaywrightError)
        finally:
            self.report_blocked()

    def _browse(self, message, steps, url, result, password_from, PlaywrightError):
        self.call_deadline = time.monotonic() + CALL_BUDGET_MS / 1000
        try:
            self.recheck()
            if not url and self.page.url == 'about:blank' and not any(step.get('action') == 'ask_human' for step in steps):
                # A login browser left alone is closed, and the next call gets a new one. Waiting for a selector on its
                # empty page took 30 s and the Run's last allowed failure (run_0d8b6471).
                raise Refused('这个登录浏览器是新开的，还没有打开网页（放久了的会自动关掉，页面上做过的都没有了）。带上 url 重新打开，再做这些步骤', retry=True)
            if url:
                rule = self.credential and vault_checks.is_blocked(self.credential['blockedPaths'], url, 'GET', self.credential['origins'])
                if rule:
                    self.report('path_denied', f'挡住的页面：{rule}', origin=vault_checks.origin_of(url))
                    raise Refused(f'这个页面被挡住了（{rule}）')
                response = self.page.goto(url, wait_until='load')
                result['status'] = response.status if response else None
            # A saved login is judged once a page of the credential's own site is showing, not on about:blank.
            if self.restored and vault_checks.origin_of(self.page.url) in self.credential['origins']:
                self.restored = False
                if self.password_box():
                    # The site ended the saved login: drop it and sign in again (section 5.4).
                    ask({'need': 'drop'})
                    result['sessionExpired'] = True
                    # A person asked for is asked as it was: sessionExpired tells the Bot what it is looking at.
                    if not any(step.get('action') in ('fill_credential', 'sign_in', 'ask_human') for step in steps):
                        steps = [{'action': 'sign_in'}, *steps]
                else:
                    result['restoredSession'] = True
                    self.signed_in = True
            asking = [step for step in steps if step.get('action') == 'ask_human']
            if asking:
                return self.ask_human(steps, result)
            on_site = self.credential is not None and vault_checks.origin_of(self.page.url) in self.credential['origins']
            if self.pending_login and on_site and not self.signed_in:
                # A login sent in an earlier call that the site finished after that call ended (cn.toolkit.fun: a bot
                # check, then a redirect to /workbench). No password box on the site now: judge it again.
                # Stronger evidence than right after sending: by now the page has usually moved and analytics cookies
                # changed whatever happened, so the site's own 登录 link must be gone and a cookie of its own changed.
                # The page may still draw itself signed out for a moment (run_a57f9e91): give it time first.
                if not self.password_box() and self.signs_of_signed_out(self.call_left(SIGNED_OUT_SETTLE_MS)) is False and self.login_cookies_on_site():
                    result['loggedIn'] = self.save_if_logged_in(self.pending_login)
                self.pending_login = None
            self.check_still_signed_in()
            # Opening a saved login is asking to be signed in: do it here instead of counting on the model to add the
            # step (run_908aa7db opened the home page, saw 登录 / 注册 and took that for done).
            # Not in the browser a sign-up began in (section 5.6): the account may not exist yet, or wait on a confirmation
            # email. One opened again later has nothing else to go on than signing in.
            if on_site and not (self.sign_up is not None and self.auto_sign_in_held) and not self.signed_in and not self.auto_sign_in_tried and not any(step.get('action') in ('fill_credential', 'sign_in') for step in steps):
                self.auto_sign_in_tried = True
                asked_for = self.page.url
                try:
                    password_from = asked_for
                    self.sign_in()
                except (Refused, PlaywrightError) as error:
                    # The model never sent this step: a form not found or a page that did not behave is noted, and the
                    # model's own steps still run. A refusal from the vault, or anything once a password went in, stands.
                    if (isinstance(error, Refused) and not error.retry) or self.password_typed:
                        raise
                    password_from = None
                    result['signInError'] = (str(error) if isinstance(error, Refused) else '自动登录没做成：' + self.table.redact(str(error).split('\n')[0][:200])[0])[:300]
                    if self.page.url != asked_for:
                        # Its steps were written for the page it asked for, not the one a login link led to.
                        self.page.goto(asked_for, wait_until='load', timeout=max(LOAD_FLOOR_MS, self.call_left(30000)))
            for step in steps:
                self.recheck()
                action = step.get('action')
                if action == 'click':
                    self.page.click(step['selector'])
                elif action == 'type':
                    self.page.fill(step['selector'], step['text'])
                elif action == 'press':
                    self.page.keyboard.press(step['key'])
                elif action == 'wait':
                    self.page.wait_for_selector(step['selector']) if step.get('selector') else self.page.wait_for_timeout(min(int(step.get('ms', 500)), 10000))
                elif action in ('select', 'check'):
                    page_text.choose(self.page, step)
                elif action == 'fill_credential':
                    if self.credential is None:
                        raise Refused('还没有账号：注册用 new_credential', retry=True)
                    if step.get('field') == 'password' and password_from is None:
                        password_from = self.page.url
                    self.fill(step.get('field'), step['selector'])
                elif action == 'new_credential':
                    result['credentialId'] = self.new_credential(step)
                elif action == 'sign_in':
                    if self.credential is None:
                        raise Refused('还没有账号：注册用 new_credential', retry=True)
                    if self.signed_in and not any(self.login_boxes()):
                        # Already signed in and no login form here: clicking the site's login links now would only
                        # move the page (cn.toolkit.fun's 登录查看权益 jumps to /workbench).
                        continue
                    password_from = password_from or self.page.url
                    self.sign_in()
                else:
                    raise Refused(f'登录浏览器不认识这一步：{str(action)[:40]}', retry=True)
            try:
                self.page.wait_for_load_state('load', timeout=max(LOAD_FLOOR_MS, self.call_left(10000)))
            except PlaywrightError:
                pass
            # A check that passes by itself gets its moment before the page is judged and read.
            page_text.settled_bot_check(self.page, self.call_left(page_text.BOT_CHECK_SETTLE_MS))
            if self.sign_up is not None and self.credential is not None and not self.sign_up['from']:
                # Opened again for a sign-up not recognised yet: signing in to the account shows that it exists.
                self.sign_up['from'] = password_from or self.pending_login or (self.page.url if self.signed_in else None)
            if self.sign_up is not None and self.sign_up['from']:
                # Section 5.6: judged after every call until it shows, since a site may want a person first (an email).
                result['signedUp'] = self.judge_sign_up()
            elif password_from:
                result['loggedIn'] = self.save_if_logged_in(password_from)
                # Not done yet after a password went in: the next call looks again before anything is typed.
                self.pending_login = password_from if not result['loggedIn'] and self.password_typed else None
            self.check_still_signed_in()
            result['signedIn'] = self.signed_in
        except Refused as refused:
            retry = refused.retry and not self.password_typed
            return {'error': str(refused)[:500], 'reason': refused.reason[:300], **({'retry': True} if retry else {}), **self.made(), **self.view(False), **self.bot_check()}
        except PlaywrightError as error:
            retry = not self.password_typed
            return {'error': '浏览器这一步没做成：' + self.table.redact(str(error).split('\n')[0][:300])[0], **({'retry': True} if retry else {}), **self.made(), **self.view(False), **self.bot_check()}
        result.update(self.made())
        result.update(self.view(message.get('screenshot', True)))
        result.update(self.bot_check())
        return {'result': result}

    def bot_check(self):
        """Says when a bot check stands on the page, and how to ask the person: the check's own words are in a frame the
        page text never has, so the Bot would go on blind (toolkit.fun, 2026-12-16)."""
        refused = self.refused_checks.name() if self.refused_checks else ''
        if refused:
            return {'botCheck': page_text.refused_check_note(refused, '不要调用 ask_human。它挡住下一步时，停下来如实告诉主人是哪个验证连不上。')}
        name = page_text.bot_check(self.page)
        if not name:
            return {}
        if self.credential is None:
            next_step = '现在还没有账号，请不了人：照常填表，用 new_credential 建账号，再用它返回的 session 请人来做。'
        else:
            next_step = ('它挡住下一步时，马上单独调用一次 browser 请人来做：同一个 session，不带 url（带了会刷新掉），steps 只有一步 '
                '{"action":"ask_human","kind":"captcha","reason":"<一句话>"}。已经请人做过、它还在，就停下来如实告诉主人。')
        return {'botCheck': page_text.bot_check_note(name, next_step)}

    def made(self):
        """Section 5.6: a browser opened to sign up names the account it made in every answer, failed steps included,
        so the Bot goes on with that session and never signs up twice."""
        if not (self.opened_to_sign_up and self.credential):
            return {}
        return {'credentialId': self.credential['id'], **({'weakPassword': True} if self.weak_password else {}),
            **({'signingUp': True} if self.sign_up is not None else {})}

    def new_credential(self, step):
        """Section 5.6: the API makes the credential and a password the model never sees, then the password goes into
        the page's password box (and its confirmation box) through `fill`, like any saved one. Only https pages, only
        password boxes on the page's own origin."""
        if self.sign_up is None or self.credential is not None:
            raise Refused('new_credential 只能在 session "new" 里用一次：一个登录浏览器注册一个账号', retry=True)
        label = re.sub(r'\s+', ' ', str(step.get('label') or '')).strip()[:SIGN_UP_LABEL_MAX]
        username = str(step.get('username') or '').strip()
        selector, confirm = step.get('selector'), step.get('confirmSelector')
        if not label or not username or not isinstance(selector, str) or not selector:
            raise Refused('new_credential 要写 label、username 和密码框的 selector', retry=True)
        page_origin = vault_checks.origin_of(self.page.url)
        if not page_origin or not page_origin.startswith('https://'):
            raise Refused('先打开要注册的 https 网站（用 url），再 new_credential', retry=True)
        boxes = [selector, *([confirm] if isinstance(confirm, str) and confirm else [])]
        for box in boxes:
            handle, frame = self._find(box)
            if handle is None:
                raise Refused(f'找不到输入框：{box[:200]}', retry=True)
            attrs = handle.evaluate(ATTRS_SCRIPT)
            attrs['visible'] = handle.is_visible()
            reason = vault_checks.check_origins(self.page.url, frame.url, [page_origin]) or vault_checks.check_field('password', attrs)
            if reason:
                raise Refused('没注册：' + reason, retry=True)
        rules = step.get('rules')
        answer = ask({'need': 'new_credential', 'label': label, 'username': username, 'origin': self.page.url, **({'rules': rules} if isinstance(rules, dict) else {})})
        if 'credential' not in answer:
            raise Refused('没注册：' + answer.get('reason', '密码库没建这个账号'), answer.get('reason'), retry=True)
        self.credential = answer['credential']
        self.weak_password = bool(answer.get('weakPassword'))
        for item in answer.get('redact', []):
            self.table.add(item['label'], item['value'])
        del answer
        self.sign_up['from'] = self.page.url
        self.before_login = self.context.cookies()
        for box in boxes:
            self.fill('password', box)
        return self.credential['id']

    def judge_sign_up(self):
        """Section 5.6: once the new password went in, an account the site shows as signed in exists. Judged on stronger
        evidence than a login right after sending (no login form or 登录 link once the page settled, and a cookie of
        the site's own, or of the page it landed on, changed), since moving off the form alone also happens on a
        「请查收邮件」 page, and so does a first cookie: a page that asks to confirm the account is never enough,
        and the cookies any visitor gets do not count. Landing elsewhere only makes the account usable: the API decides whether that site is its own."""
        start = self.sign_up['from']
        cookies = self.context.cookies()
        changed = bool(vault_checks.login_cookies(self.before_login or [], cookies))
        if not vault_checks.looks_logged_in(start, self.page.url, self.password_box() is not None, len(cookies), changed):
            return False
        if self.signs_of_signed_out(self.call_left(SIGNED_OUT_SETTLE_MS)) is not False or self.waits_for_confirmation():
            return False
        if all(anonymous_cookie(cookie.get('name')) for cookie in self.login_cookies_on_site(self.page.url)):
            return False
        answer = ask({'need': 'signed_up', 'origin': self.page.url, 'hosts': sorted(self.sign_up['hosts'])})
        if not answer.get('ok'):
            return False
        self.credential = answer['credential']
        self.sign_up = None
        self.narrow()
        # Kept when the page is on the account's own sites; a site that waits for the owner's 「加上」 is not.
        self.save_if_logged_in(start)
        return True

    def waits_for_confirmation(self):
        """Whether this page asks to confirm the new account first (an email, a code). It shows a box for a code (in any
        language), its address, title or a heading says so, or it says little else: a signed-in page with a 「验证邮箱」 banner is still signed in. A page that cannot
        be read counts as waiting: it is looked at again on the next call."""
        try:
            if CONFIRM_PATH.search(vault_checks.urlsplit(self.page.url).path) or CONFIRM_WORDS.search(self.page.title() or ''):
                return True
            if self.code_box():
                return True
            for heading in self.page.query_selector_all('h1, h2, [role=heading]'):
                if heading.is_visible() and CONFIRM_WORDS.search(' '.join((heading.inner_text() or '').split())):
                    return True
            text = ' '.join((self.page.inner_text('body') or '').split())
            return len(text) <= CONFIRM_SHORT_TEXT and bool(CONFIRM_WORDS.search(text))
        except Exception:
            return True

    def ask_human(self, steps, result):
        """The Bot asks a person to do one step on this page (section 5.5). Nothing on the page changes: the credential host
        keeps this browser open for the person, and the Run waits for them."""
        if len(steps) != 1:
            raise Refused('ask_human 要单独一次调用：先做完别的步骤，再只发 ask_human 这一步', retry=True)
        if self.credential is None:
            raise Refused('还没有账号：先用 new_credential 注册，再用它给的 session 请人处理', retry=True)
        on_site = vault_checks.origin_of(self.page.url) in self.credential['origins']
        on_helper = vault_checks.urlsplit(self.page.url).hostname in self.credential.get('auxiliaryHosts', [])
        if not (on_site or on_helper):
            # A blank page, or one off the login's sites and the hosts it signs in through, gives the person nothing to do.
            raise Refused('先打开这个登录的网站（用 url），再在那一页上请人处理', retry=True)
        step = steps[0]
        kind = step.get('kind') if step.get('kind') in HUMAN_KINDS else 'other'
        reason = re.sub(r'\s+', ' ', str(step.get('reason') or '')).strip()[:HUMAN_REASON_MAX]
        self.human_from = self.page.url
        self.with_person, self.unopened, self.return_at = True, None, 0.0
        if self.before_login is None:
            self.before_login = self.context.cookies()
        result['askHuman'] = {'kind': kind, 'reason': self.table.redact(reason)[0]}
        result.update(self.view(False))
        return {'result': result}

    def frame(self):
        """One picture of the page for the person helping (section 5.5), painted over where a value is, as the model's
        screenshots are. Besides it only: whether a box for a code is still open, and a site the page could not open."""
        self.return_from_error()
        size = self.page.viewport_size or {'width': 1280, 'height': 800}
        jpeg = self.painted(lambda: self.page.screenshot(type='jpeg', quality=FRAME_QUALITY))
        url, _ = self.table.redact(self.page.url)
        result = {'frame': base64.b64encode(jpeg).decode(), 'url': url[:2000], 'width': size['width'], 'height': size['height']}
        if self.code_box_open():
            result['codeBox'] = True
        if self.unopened and self.unopened['host'] and time.monotonic() - self.unopened['at'] < LEFT_SHOWN_SECONDS:
            result['left'] = {'host': self.unopened['host'][:253], 'refused': self.unopened['refused']}
        return {'result': result}

    def code_box(self):
        """A box for a code by its own name, or a row of one-digit boxes."""
        return any(box.is_visible() for box in self.page.query_selector_all(CODE_BOXES)) or sum(box.is_visible() for box in self.page.query_selector_all(DIGIT_BOXES)) >= 4

    def code_box_open(self):
        """Whether the page still shows a box for a code, so the person is warned before they say they are done. Also a box
        with no telling name in a form or pop-up that talks about a code. A page that cannot be read is not warned about."""
        try:
            if self.code_box():
                return True
            return any(box.is_visible() and CONFIRM_WORDS.search(' '.join((box.evaluate(BOX_AROUND_SCRIPT) or '').split()))
                for box in self.page.query_selector_all(PLAIN_BOXES)[:20])
        except Exception:
            return False

    def human_input(self, events):
        """Clicks, keys and text from the person, in order. Never recorded or sent anywhere. The page's requests still go
        through the egress allowlist and blockedPaths like any other."""
        done = 0
        for event in (events or [])[:MAX_INPUT_EVENTS]:
            if not isinstance(event, dict):
                continue
            kind = event.get('type')
            try:
                if kind == 'click':
                    x, y = float(event.get('x', -1)), float(event.get('y', -1))
                    size = self.page.viewport_size or {'width': 1280, 'height': 800}
                    if 0 <= x <= size['width'] and 0 <= y <= size['height']:
                        self.page.mouse.click(x, y)
                        done += 1
                elif kind == 'key' and INPUT_KEY.match(str(event.get('key', ''))):
                    self.page.keyboard.press(' ' if event['key'] == 'Space' else event['key'])
                    done += 1
                elif kind == 'text' and isinstance(event.get('text'), str) and event['text']:
                    self.page.keyboard.type(event['text'][:INPUT_TEXT_MAX])
                    done += 1
                elif kind == 'scroll':
                    self.page.mouse.wheel(0, max(-2000, min(2000, float(event.get('dy', 0)))))
                    done += 1
            except Exception:
                # A click on a page that is navigating, say: the next frame shows the person where things are.
                continue
        self.report_blocked()
        return {'result': {'applied': done}}

    def finish_human(self):
        """The person said they are done: if the site now shows them signed in, keep the login (section 5.4)."""
        self.with_person = False
        try:
            self.page.wait_for_load_state('load', timeout=5000)
        except Exception:
            pass
        # Tried even when a saved login was restored: the site may have asked to confirm it again, and the confirmed
        # login is the one to keep.
        if self.sign_up is not None and not self.sign_up['from']:
            self.sign_up['from'] = self.human_from  # opened again, and the person signed in by themselves
        if self.sign_up is not None and self.sign_up['from']:
            # Section 5.6: what the person did (a code, a confirmation link) may be what finishes the sign-up.
            signed_up = self.judge_sign_up()
            self.human_from = None
            return {'result': {'signedIn': bool(signed_up or self.signed_in), 'signedUp': signed_up}}
        signed_in = self.save_if_logged_in(self.human_from or self.page.url) or self.signed_in
        self.human_from = None
        return {'result': {'signedIn': bool(signed_in)}}

    def painted(self, take):
        """Runs `take` (a screenshot) with every shown value and every box we typed into painted over."""
        boxes = [box for box in self.page.evaluate(TEXT_BOXES_SCRIPT) if self.table.matches(box['text'])]
        for handle in self.filled:
            try:
                rect = handle.bounding_box()
            except Exception:
                rect = None
            if rect:
                scroll = self.page.evaluate('() => [scrollX, scrollY]')
                boxes.append({'x': rect['x'] + scroll[0], 'y': rect['y'] + scroll[1], 'w': rect['width'], 'h': rect['height']})
        self.page.evaluate(PAINT_SCRIPT, [{k: b[k] for k in ('x', 'y', 'w', 'h')} for b in boxes])
        try:
            return take()
        finally:
            self.page.evaluate(UNPAINT_SCRIPT)

    def call_left(self, most):
        """Milliseconds this call may still wait: at most `most`."""
        if self.call_deadline is None:
            return most
        return int(max(0, min(most, (self.call_deadline - time.monotonic()) * 1000)))

    def signs_of_signed_out(self, settle_ms):
        """Whether the page shows a login form (a username box with the password box) or a plain 登录 link, given up to
        settle_ms to stop showing it: a signed-in page can first draw itself signed out until the site has asked its
        server who is there (run_a57f9e91). True: still showing at the end. False: not showing. None: the page could
        not be read the whole time, which says nothing either way."""
        deadline = time.monotonic() + settle_ms / 1000
        while True:
            try:
                password, user = self.login_boxes()
                signed_out = bool((password and user) or self.plain_login_link())
            except Exception:
                signed_out = None  # the page is changing under us: look again
            if signed_out is False:
                return False
            left = int((deadline - time.monotonic()) * 1000)
            if left <= 0:
                return signed_out
            try:
                self.page.wait_for_timeout(min(SIGNED_OUT_POLL_MS, left))
            except Exception:
                pass

    def check_still_signed_in(self):
        """The credential's own site still showing a login form or a plain 登录 link once it had time to catch up means
        it ended the login. A password box alone does not: signed-in pages have them too (修改密码, confirm to delete).
        The wait comes out of the call's budget, so a call that already spent it judges at once."""
        if not self.signed_in or vault_checks.origin_of(self.page.url) not in self.credential['origins']:
            return
        if self.signs_of_signed_out(self.call_left(SIGNED_OUT_SETTLE_MS)) is True:
            self.signed_in = False

    def plain_login_link(self):
        for handle in self.page.query_selector_all('a, button, [role=button]'):
            try:
                if handle.is_visible() and PLAIN_LOGIN_LINK.match(' '.join((handle.inner_text() or '').split())):
                    return True
            except Exception:
                continue
        return False

    def save_if_logged_in(self, start_url):
        cookies = self.context.cookies()
        changed = bool(vault_checks.login_cookies(self.before_login or [], cookies))
        if not vault_checks.looks_logged_in(start_url, self.page.url, self.password_box() is not None, len(cookies), changed):
            return False
        origin = vault_checks.origin_of(self.page.url)
        if origin not in self.credential['origins']:
            return False
        self.signed_in = True
        state = self.context.storage_state()
        made = vault_checks.login_cookies(self.before_login or [], state.get('cookies', []))
        self.before_login = None
        expiry = vault_checks.earliest_expiry(made, self.credential['origins'], time.time())
        session = {'origin': origin, 'state': state, 'savedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
            **({'expiresAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(expiry))} if expiry else {})}
        return bool(ask({'need': 'save', 'session': session}).get('ok'))

    def settled_text(self):
        """Title and body text. Right after a navigation fails Chromium is still swapping in its error page, and reading
        then throws "Execution context was destroyed": wait a moment and read again. All of it within READ_BUDGET_MS."""
        deadline = time.monotonic() + READ_BUDGET_MS / 1000

        def left(most):
            return int(max(0, min(most, (deadline - time.monotonic()) * 1000)))

        for attempt in range(4):
            try:
                self.page.wait_for_load_state('load', timeout=max(1, left(5000)))
            except Exception:
                pass
            try:
                return self.page.title(), self.text_once_drawn(left(EMPTY_PAGE_WAIT_MS))
            except Exception as error:
                if attempt == 3 or left(250) <= 0 or 'context was destroyed' not in str(error):
                    raise
                self.page.wait_for_timeout(left(250))

    def text_once_drawn(self, wait_ms):
        """The body text, waiting up to wait_ms while it is still empty: an empty page sends the model off to wait and
        look again (one call wasted), or to report that the page showed nothing. Only on the credential's own sites: a
        blank page (about:blank, a call with no url) or one elsewhere is read as it is."""
        origins = (self.credential or {}).get('origins') or []
        if vault_checks.origin_of(self.page.url) not in origins:
            wait_ms = 0
        deadline = time.monotonic() + wait_ms / 1000
        while True:
            text = self.page.inner_text('body') if self.page.query_selector('body') else ''
            left = int((deadline - time.monotonic()) * 1000)
            if text.strip() or left <= 0:
                return text
            self.page.wait_for_timeout(min(EMPTY_PAGE_POLL_MS, left))

    def view(self, screenshot):
        """What goes back to the model: address, title, text and a screenshot, all through the redaction table."""
        out = {}
        hits = []
        try:
            title, body, unread = *self.settled_text(), None
        except Exception as error:
            title, body, unread = '', '', error
        # The address is read once the page settled, so it names the same page as the title and text.
        out['url'], found = self.table.redact(self.page.url)
        hits.extend(found)
        try:
            if unread:
                raise unread
            out['title'], found = self.table.redact(title[:300])
            hits.extend(found)
            # Hidden first and cut after: a cut in the middle of a value would let its first half out.
            parts = []
            for part in page_text.split_dialogs(self.page, body):
                part, found = self.table.redact(part[:TEXT_LIMIT * 2])
                parts.append(part)
                hits.extend(found)
            out['text'] = page_text.compose(*parts, TEXT_LIMIT)
            form = []
            for line in page_text.form_fields(self.page):
                line, found = self.table.redact(line)
                form.append(line)
                hits.extend(found)
            if form:
                out['form'] = form
            if screenshot:
                out['screenshot'] = base64.b64encode(self.painted(lambda: self.page.screenshot(type='png'))).decode()
        except Exception as error:
            out['viewError'] = self.table.redact(str(error).split('\n')[0][:200])[0]
        for kind, action in (('value', 'leak_redacted'), ('format', 'secret_pattern_redacted')):
            found = [hit for hit in hits if hit['kind'] == kind]
            if found:
                names = ','.join(sorted({hit.get('name', hit['label']) for hit in found}))
                # A refused step leaves the browser on the page it was on: describing it again is not a new leak.
                seen = (self.page.url, action, names)
                if seen not in self.leaks_reported:
                    self.leaks_reported.add(seen)
                    self.report(action, f'返回的页面里有 {len(found)} 处被隐藏（{names}）'[:300], origin=vault_checks.origin_of(self.page.url))
        out['hidden'] = len(hits)
        return out


def main():
    browser = LoginBrowser()
    try:
        for line in sys.stdin:
            message = json.loads(line)
            op = message.get('op')
            if op == 'open':
                send(browser.open(message))
            elif op == 'browse':
                send(browser.browse(message))
            elif op in ('frame', 'input', 'finish'):
                send(browser.human(op, message))
            elif op == 'close':
                break
            else:
                send({'error': 'unknown op'})
    finally:
        browser.close()


if __name__ == '__main__':
    main()
