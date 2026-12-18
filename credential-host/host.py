"""The credential host (credential vault design section 5.1): a separate machine that runs the login browsers, so no
value is ever on a sandbox host. Standard library only.

One request: `POST /browse` from a sandbox host's forwarder, with the Run's pass in `X-Aeeis-Run-Pass` and
`{"session": "cred_...", "url": ..., "steps": [...]}`. Before anything happens:

  1. the pass is signed by the API (Ed25519, public key only here) and not expired;
  2. the request comes from the sandbox host the pass names (its Tailscale addresses, AEEIS_SANDBOX_HOSTS);
  3. the API says the Run is still running (cached a few seconds).

Then the login browser for this Run and credential is opened if it is not yet (the API runs checks 1 and 2 and hands
over a saved login), and the steps go to it. Everything the browser asks for during the steps (a re-check before each
step, a value after checks 3 and 4, a report, a login to save) is answered by calling the API with the same pass.

When the Bot asks a person to do one step on the site (`ask_human`, section 5.5), that browser is kept for up to a day
and its picture goes to the API's `/credential-host/live` about once a second (more often while the person is looking).
The API's answer carries the person's clicks and keys, which go to the page, a fresh pass (the Run's lasts 15 minutes,
a person may take hours), and in the end whether the person finished or gave up. Only this host calls the API, as for
everything else: the API never needs a way in here.

`{"session": "new", ...}` starts a login browser for signing up (section 5.6): no credential yet, so it reaches the hosts
the Run's own computer may reach (the API says which). At `new_credential` the API makes the credential and its
password; from then on the browser is that credential's, under its id, which the result names in `credentialId`.

`POST /close` with `{"session": ...}` closes that login browser. Browsers idle for AEEIS_LOGIN_BROWSER_IDLE_SECONDS
close on their own.

`GET|POST|... /key/<cred_id>/<path>` is one request with an API key (section 6): the same three checks, then the API
decides about this method and path and hands over the value, and key_relay.py makes the request.
`/git/<cred_id>/<owner>/<repo>.git/...` is the same for git (section 6.2): only the repos the owner chose, git's own
answer types passed on as they are.

Settings (environment; `NAME_FILE` reads NAME from a file):
  AEEIS_RUN_PASS_PUBLIC_KEY      base64 of the API's 32-byte Ed25519 public key (scripts/run-pass-key.mjs)
  AEEIS_CREDENTIAL_HOST_TOKEN    the token the API expects from this host
  AEEIS_API_URL                  where the API is, e.g. http://aeeis-sg:8080
  AEEIS_SANDBOX_HOSTS            JSON: {"aeeis-sandbox-2": ["100.64.0.12"]}, each sandbox host's addresses
  AEEIS_LOGIN_BROWSER_COMMAND    JSON argv that starts one login browser (default: login_browser.py here; production
                                 runs each in its own container, see credential-host/README.md)
  AEEIS_CREDENTIAL_HOST_BIND / _PORT   default 0.0.0.0:8743 (bind to the Tailscale address in production)
"""
import base64
import binascii
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ed25519  # noqa: E402
import key_relay  # noqa: E402

PASS_PREFIX = 'aeeis-pass.1'
PASS_HEADER = 'X-Aeeis-Run-Pass'
CREDENTIAL_ID = re.compile(r'^cred_[a-f0-9]{32}$')
# A browser for signing up (section 5.6), under this name until the account exists.
NEW_SESSION = 'new'
MAX_BODY = 64 * 1024
ALIVE_SECONDS = 5
BROWSE_SECONDS = 180
OPEN_SECONDS = 60
CLOCK_SKEW = 60
PASS_TTL = 15 * 60
# A person doing one step the site wants (section 5.5): how long this browser is kept for them, and how often its
# picture goes to the API when the API says nothing (a person looking is told by the API).
HOLD_SECONDS = 24 * 60 * 60
RELAY_WAIT_MS = (100, 5000)
# Requests with API keys at once, over all Runs: each may hold a request and a whole answer in memory.
KEY_CALLS = 16
# The API's answer when the pass names a Run that is finished or not this requester's (src/credential-host-api.ts).
RUN_ENDED = '这个 Run 已经结束了'


def setting(name, default=None):
    path = os.environ.get(name + '_FILE')
    if path:
        with open(path, encoding='utf-8') as stream:
            return stream.read().strip()
    return os.environ.get(name, default)


class BrowserFailed(Exception):
    """The login browser a person was helping in failed; it has been ended."""


class Refusal(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status, self.extra = status, extra


# ---------------------------------------------------------------------------------------------------------------
# Passes


def b64url(text):
    return base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))


def verify_pass(token, public_key, now=None):
    """The claims of a pass the API signed, or Refusal. Mirrors verifyRunPass in src/run-pass.ts."""
    now = time.time() if now is None else now
    if not isinstance(token, str) or len(token) > 4096 or not token.startswith(PASS_PREFIX + '.'):
        raise Refusal(403, '通行证格式不对')
    rest = token[len(PASS_PREFIX) + 1:]
    parts = rest.split('.')
    if len(parts) != 2 or not re.fullmatch(r'[A-Za-z0-9_-]+', parts[0]) or not re.fullmatch(r'[A-Za-z0-9_-]{86}', parts[1]):
        raise Refusal(403, '通行证格式不对')
    try:
        signature = b64url(parts[1])
        claims = json.loads(b64url(parts[0]).decode('utf-8'))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        raise Refusal(403, '通行证格式不对')
    if not ed25519.verify(public_key, f'{PASS_PREFIX}.{parts[0]}'.encode(), signature):
        raise Refusal(403, '通行证签名不对')
    required = ('runId', 'tenantId', 'botId', 'botOwner', 'requester', 'host', 'iat', 'exp')
    if not isinstance(claims, dict) or any(key not in claims for key in required):
        raise Refusal(403, '通行证内容不对')
    if not isinstance(claims['exp'], int) or not isinstance(claims['iat'], int) or claims['exp'] <= now:
        raise Refusal(403, '通行证过期了')
    if claims['iat'] > now + CLOCK_SKEW or claims['exp'] <= claims['iat'] or claims['exp'] - claims['iat'] > PASS_TTL:
        raise Refusal(403, '通行证时间不对')
    return claims


# ---------------------------------------------------------------------------------------------------------------
# The API


class Api:
    def __init__(self, url, token):
        self.url, self.token = url.rstrip('/'), token

    def call(self, path, run_pass, body):
        request = urllib.request.Request(self.url + '/credential-host/' + path, data=json.dumps(body).encode(), method='POST',
            headers={'Content-Type': 'application/json', 'Authorization': 'Bearer ' + self.token, PASS_HEADER: run_pass})
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                return json.loads(response.read(2 * 1024 * 1024))
        except urllib.error.HTTPError as error:
            try:
                detail = json.loads(error.read(64 * 1024)).get('error', '')
            except (ValueError, AttributeError):
                detail = ''
            raise Refusal(403 if error.code in (401, 403) else 502, detail or f'密码库拒绝了（{error.code}）', api_status=error.code,
                run_ended=error.code == 403 and detail == RUN_ENDED)
        except (urllib.error.URLError, OSError, ValueError):
            raise Refusal(502, '连不上 AEEIS')


# ---------------------------------------------------------------------------------------------------------------
# Login browsers


class Browser:
    """One login browser process: one Run, one credential. One browse at a time."""

    def __init__(self, command, key):
        self.key = key
        self.lock = threading.Lock()
        self.used = time.monotonic()
        self.credential_version = 1
        # The credential this browser is for; None while a sign-up has not made one yet (section 5.6).
        self.credential_id = key[2] if len(key) > 2 and key[2] != NEW_SESSION else None
        self.held_until = 0.0  # time.monotonic() until which a person may still come (section 5.5); not closed as idle
        self.relaying = False
        self.holds = 0  # asks for a person so far; the relay carries on while a newer one is waiting
        self.hold_token = None
        self.hold_asked = 0  # when the latest ask began, in ms since the epoch: the API waits for the Run to record it
        self.child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, bufsize=1)
        # Lines are read on their own thread, so a deadline can end a wait on a browser that stopped answering.
        self.lines = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.child.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def send(self, message):
        try:
            self.child.stdin.write(json.dumps(message, ensure_ascii=False) + '\n')
            self.child.stdin.flush()
        except (OSError, ValueError):
            # The browser died (or its pipe was closed) since it was last seen alive.
            raise Refusal(502, '登录浏览器停了')

    def receive(self, deadline):
        try:
            line = self.lines.get(timeout=max(0.0, deadline - time.monotonic()))
        except queue.Empty:
            raise Refusal(504, '登录浏览器太久没做完')
        if line is None:
            raise Refusal(502, '登录浏览器停了')
        try:
            message = json.loads(line)
        except ValueError:
            raise Refusal(502, '登录浏览器说了看不懂的话')
        if not isinstance(message, dict):
            raise Refusal(502, '登录浏览器说了看不懂的话')
        return message

    def kill(self):
        self.child.kill()
        try:
            self.child.wait(timeout=5)
        except Exception:
            pass

    def close(self):
        try:
            self.send({'op': 'close'})
            self.child.wait(timeout=10)
        except Exception:
            self.child.kill()
            try:
                self.child.wait(timeout=5)
            except Exception:
                pass


class Host:
    def __init__(self, public_key, api, sandbox_hosts, command, idle_seconds=300, max_browsers=8, clock=time.time, browse_seconds=BROWSE_SECONDS, hold_seconds=HOLD_SECONDS):
        self.public_key, self.api, self.sandbox_hosts, self.command = public_key, api, sandbox_hosts, command
        self.browse_seconds = browse_seconds
        self.hold_seconds, self.relay_pause = hold_seconds, 5
        self.idle_seconds, self.max_browsers, self.clock = idle_seconds, max_browsers, clock
        self.browsers = {}
        self.opening = {}  # key -> lock held while that browser is being opened
        self.lock = threading.Lock()
        self.verified = {}
        self.alive = {}
        self.key_calls = threading.BoundedSemaphore(KEY_CALLS)

    # -- the three checks before anything (section 5.1) ---------------------------------------------------------

    def admit(self, token, address):
        claims = self.verified.get(token)
        if claims is None:
            claims = verify_pass(token, self.public_key, self.clock())
            if len(self.verified) > 2000:
                self.verified.clear()
                self.alive.clear()
            self.verified[token] = claims
        elif claims['exp'] <= self.clock():
            raise Refusal(403, '通行证过期了')
        if address not in self.sandbox_hosts.get(claims['host'], ()):
            raise Refusal(403, '请求不是从通行证上写的那台沙箱主机来的', claims=claims)
        seen = self.alive.get(token)
        if seen is None or self.clock() - seen > ALIVE_SECONDS:
            try:
                self.api.call('alive', token, {})
            except Refusal as refusal:
                # The Run ended (or is not this requester's): its signed-in browsers go now, not at the idle sweep. A
                # wrong host token or an untrusted API hostname is this host's configuration, not the Run's end.
                if refusal.extra.get('run_ended'):
                    self.end_run(claims['tenantId'], claims['runId'])
                raise
            self.alive[token] = self.clock()
        return claims

    def deny(self, token, credential_id, reason):
        """A refusal after the pass checked out is recorded as use_denied (section 5.1)."""
        try:
            self.api.call('report', token, {'credentialId': credential_id, 'report': {'action': 'use_denied', 'reason': reason[:300]}})
        except Refusal:
            pass

    # -- browsing -------------------------------------------------------------------------------------------------

    def browse(self, token, address, body):
        credential_id = body.get('session')
        signing_up = credential_id == NEW_SESSION
        if not isinstance(credential_id, str) or not (signing_up or CREDENTIAL_ID.match(credential_id)):
            raise Refusal(400, 'session 要写凭据代号（cred_…），注册新账号写 "new"')
        if signing_up and any(isinstance(step, dict) and step.get('action') == 'ask_human' for step in body.get('steps') or []):
            raise Refusal(400, '请人处理要用 new_credential 给的 session（cred_…），不能用 "new"', retry=True)
        try:
            claims = self.admit(token, address)
        except Refusal as refusal:
            if 'claims' in refusal.extra and not signing_up:
                self.deny(token, credential_id, str(refusal))
            raise
        key = (claims['tenantId'], claims['runId'], credential_id)
        for _ in range(3):
            browser = self.browser_for(key, token, credential_id)
            with browser.lock:
                # While this request waited for the lock, the browser may have failed, been closed or been replaced.
                with self.lock:
                    current = self.browsers.get(key) is browser and browser.child.poll() is None
                if not current:
                    continue
                browser.used = time.monotonic()
                try:
                    answer = self.run(browser, token, credential_id, {'op': 'browse', 'url': body.get('url'), 'steps': body.get('steps') or [], 'screenshot': body.get('screenshot', True)})
                except BaseException:
                    # Whatever stopped this browse, the browser may be mid-conversation: it cannot be trusted with the
                    # next one, and there is nothing to wait for.
                    self.discard(key, browser, kill=True)
                    raise
                # A refused re-check means the owner took the permission back, or the credential is frozen or gone:
                # the login browser closes (section 5.3).
                if answer.get('revoked'):
                    self.discard(key, browser)
                elif (answer.get('result') or {}).get('askHuman'):
                    self.hold(key, browser, token, credential_id)
                elif signing_up and browser.credential_id:
                    # The account exists now: the browser is that credential's, and the Bot goes on with its id.
                    self.rekey(key, browser, (key[0], key[1], browser.credential_id))
                return answer
        raise Refusal(503, '登录浏览器一直在换，稍后再试')

    def browser_for(self, key, token, credential_id):
        """The Run's open browser for this credential, or a new one. Only the lookup holds the host-wide lock; the API
        call and the start hold a lock of this key alone, so a slow open stalls no other Run."""
        with self.lock:
            browser = self.browsers.get(key)
            if browser and browser.child.poll() is None:
                return browser
            self.browsers.pop(key, None)
            if key not in self.opening and len(self.browsers) + len(self.opening) >= self.max_browsers:
                raise Refusal(503, '登录浏览器都在用，稍后再试')
            gate = self.opening.setdefault(key, threading.Lock())
        with gate:
            with self.lock:
                browser = self.browsers.get(key)
                if browser and browser.child.poll() is None:
                    return browser
            try:
                browser = self.start(token, credential_id, key)
                with self.lock:
                    self.browsers[key] = browser
                return browser
            finally:
                with self.lock:
                    if self.opening.get(key) is gate:
                        del self.opening[key]

    def rekey(self, key, browser, new_key):
        with self.lock:
            if self.browsers.get(key) is browser:
                del self.browsers[key]
            replaced = self.browsers.get(new_key)
            self.browsers[new_key] = browser
            browser.key = new_key
        if replaced is not None and replaced is not browser:
            replaced.kill()

    def start(self, token, credential_id, key):
        if credential_id == NEW_SESSION:
            return self.start_sign_up(token, key)
        opened = self.api.call('open', token, {'credentialId': credential_id})
        if not opened.get('ok'):
            raise Refusal(409 if opened.get('needsApproval') else 403, opened.get('reason', '不能用这条凭据'), needsApproval=bool(opened.get('needsApproval')))
        browser = Browser(self.command, key)
        # A login is saved under the version it was made with; a password changed meanwhile drops it (API side).
        browser.credential_version = opened['credential']['version']
        try:
            browser.send({'op': 'open', 'credential': opened['credential'], 'session': opened.get('session'), 'redact': opened.get('redact', []),
                # Still signing up (section 5.6): the browser that started it closed before the sign-up was recognised.
                **({'signUp': opened['signUp']} if isinstance(opened.get('signUp'), dict) else {})})
            if not browser.receive(time.monotonic() + OPEN_SECONDS).get('ok'):
                raise Refusal(502, '登录浏览器没打开')
        except BaseException:
            browser.kill()
            raise
        return browser

    def start_sign_up(self, token, key):
        """A login browser with no credential yet (section 5.6): it reaches what the Run's own computer may reach."""
        opened = self.api.call('signup/open', token, {})
        if not opened.get('ok'):
            raise Refusal(403, opened.get('reason', '这个 Run 不能注册账号'))
        browser = Browser(self.command, key)
        try:
            browser.send({'op': 'open', 'signUp': {'egress': opened['egress']}})
            if not browser.receive(time.monotonic() + OPEN_SECONDS).get('ok'):
                raise Refusal(502, '登录浏览器没打开')
        except BaseException:
            browser.kill()
            raise
        return browser

    def run(self, browser, token, credential_id, message):
        """Sends one browse and answers what the browser asks until it is done. A sign-up's browser gets its
        credential partway through: every need is answered for the credential it has at that moment."""
        browser.send(message)
        deadline = time.monotonic() + self.browse_seconds
        revoked = False
        while True:
            line = browser.receive(deadline)
            need = line.get('need')
            if need is None:
                if 'result' in line:
                    return {'result': line['result']}
                # retry: a step the Bot can change (section 5.2), never once the credential was revoked mid-browse.
                return {'error': line.get('error', '登录浏览器没做成'), **({'reason': line['reason']} if line.get('reason') else {}),
                    **({'retry': True} if line.get('retry') is True and not revoked else {}),
                    **{k: line[k] for k in ('url', 'title', 'text', 'screenshot', 'hidden', 'credentialId', 'weakPassword', 'signingUp', 'botCheck') if k in line}, **({'revoked': True} if revoked else {})}
            credential_id = browser.credential_id
            if credential_id is None and need in ('check', 'report'):
                # A sign-up before its account exists: nothing to check (the pass and the Run were) or record against.
                browser.send({'ok': True} if need == 'check' else {})
                continue
            if need == 'new_credential':
                browser.send(self.new_credential(browser, token, line, message.get('url')))
                continue
            if need == 'signed_up':
                done = self.quietly('signup/done', token, {'credentialId': credential_id, 'origin': str(line.get('origin', ''))[:2000],
                    'hosts': [str(h)[:253] for h in (line.get('hosts') or [])][:200]})
                browser.send({'ok': True, 'credential': done['credential'], **({'suggested': done['suggested']} if done.get('suggested') else {})} if done.get('ok') else {'reason': done.get('reason', '没记上')})
                continue
            if credential_id is None:
                browser.send({'error': '还没有凭据'})
                continue
            if need == 'check':
                decision = self.api.call('check', token, {'credentialId': credential_id})
                revoked = revoked or not decision.get('ok')
                browser.send({'ok': bool(decision.get('ok')), **({'reason': decision.get('reason', '')} if not decision.get('ok') else {})})
            elif need == 'fill':
                filled = self.api.call('fill', token, {'credentialId': credential_id, 'field': line.get('field'), 'origin': str(line.get('origin', ''))[:2000]})
                browser.send({'value': filled['value']} if filled.get('ok') else {'reason': filled.get('reason', '密码库拒绝了')})
                del filled
            # A record, a saved login or dropping one that fails is not a reason to fail the step: the login worked.
            elif need == 'report':
                self.quietly('report', token, {'credentialId': credential_id, 'report': line.get('report')})
                browser.send({})
            elif need == 'save':
                saved = self.quietly('session', token, {'credentialId': credential_id, 'version': browser.credential_version, 'session': line.get('session')})
                browser.send({'ok': bool(saved.get('ok'))})
            elif need == 'drop':
                self.quietly('session/drop', token, {'credentialId': credential_id})
                browser.send({})
            else:
                browser.send({'error': 'unknown need'})

    def new_credential(self, browser, token, line, asked=None):
        """The API makes the credential and its password (section 5.6). The password comes back only for this browser's
        redaction table; the page gets it through `fill`, like any saved one."""
        if browser.credential_id is not None:
            return {'reason': '这个登录浏览器已经注册过一个账号了：再注册一个，用新的 session "new"'}
        try:
            made = self.api.call('signup/create', token, {'label': str(line.get('label', ''))[:200], 'username': str(line.get('username', ''))[:400],
                'origin': str(line.get('origin', ''))[:2000], **({'asked': asked[:2000]} if isinstance(asked, str) and asked else {}),
                **({'rules': line['rules']} if isinstance(line.get('rules'), dict) else {})})
        except Refusal as refusal:
            return {'reason': str(refusal)}
        if not made.get('ok'):
            return {'reason': made.get('reason', '没能建这个账号')}
        browser.credential_id = made['credential']['id']
        browser.credential_version = made['credential']['version']
        return {'credential': made['credential'], 'redact': made.get('redact', []), **({'weakPassword': True} if made.get('weakPassword') else {})}

    def quietly(self, path, token, body):
        try:
            return self.api.call(path, token, body)
        except Refusal as refusal:
            print(json.dumps({'protocol': 'aeeis-credential-host/1', 'warning': f'{path} failed', 'status': refusal.status}), flush=True)
            return {}

    def discard(self, key, browser, kill=False):
        """Ends this browser, and forgets it only if it is still the one stored for the key: a newer browser another
        request opened meanwhile is left alone."""
        with self.lock:
            if self.browsers.get(key) is browser:
                del self.browsers[key]
        browser.kill() if kill else browser.close()

    def close_idle(self, key, browser, older_than=None):
        """Closes a browser only while no browse holds it: the close never lands in the middle of a conversation."""
        if older_than is not None and browser.held_until > time.monotonic():
            return
        if not browser.lock.acquire(blocking=older_than is None):
            return
        try:
            if older_than is not None and time.monotonic() - browser.used <= older_than:
                return
            self.discard(key, browser)
        finally:
            browser.lock.release()

    def end_run(self, tenant_id, run_id):
        with self.lock:
            ending = [(key, browser) for key, browser in self.browsers.items() if key[0] == tenant_id and key[1] == run_id]
        for key, browser in ending:
            # A browse of this Run may hold the lock; it is ending anyway, so kill rather than wait.
            self.discard(key, browser, kill=True)

    def close_session(self, token, address, body):
        credential_id = body.get('session')
        claims = self.admit(token, address)
        key = (claims['tenantId'], claims['runId'], credential_id)
        with self.lock:
            browser = self.browsers.get(key)
        if browser:
            self.close_idle(key, browser)
        return {'closed': True}

    # -- a person doing one step (section 5.5) ---------------------------------------------------------------------

    def hold(self, key, browser, token, credential_id):
        with self.lock:
            browser.held_until = time.monotonic() + self.hold_seconds
            browser.hold_token = token
            browser.hold_asked = int(time.time() * 1000)
            browser.holds += 1
            if browser.relaying:
                return
            browser.relaying = True
        threading.Thread(target=self.relay, args=(key, browser, credential_id), daemon=True).start()

    def relay(self, key, browser, credential_id):
        """One thread per held browser. A newer ask that comes in while the last one is ending is carried on here,
        never dropped: the hold is only let go once no ask is newer than the last one the API was waiting on."""
        let_go = False
        try:
            while True:
                with self.lock:
                    token = browser.hold_token
                served, run_ended = self.relay_hold(key, browser, token, credential_id)
                with self.lock:
                    if not run_ended and browser.holds != served and browser.held_until > time.monotonic() and browser.child.poll() is None:
                        continue
                    self.let_go(browser)
                    let_go = True
                    return
        finally:
            # Whatever stopped the relay, the browser is not left marked as relayed, or no later ask would get one.
            if not let_go:
                with self.lock:
                    self.let_go(browser)

    @staticmethod
    def let_go(browser):
        browser.held_until = 0.0
        browser.used = time.monotonic()
        browser.relaying = False

    def relay_hold(self, key, browser, token, credential_id):
        """Sends the page's picture to the API and plays back what the person did, until they finish, give up, the
        Run ends, or the day is over. Each exchange holds the browser's lock, as a browse does. Returns the hold count
        the API last answered for, and whether this browser is done for (the Run ended, or the browser failed)."""
        with self.lock:
            served = browser.holds
        step = None
        failures = 0

        def in_browser(message):
            # The login browser failing (hung, gone, talking nonsense) is not the API being away: end it as a browse does.
            try:
                with browser.lock:
                    return self.run(browser, token, credential_id, message).get('result') or {}
            except Refusal:
                self.discard(key, browser, kill=True)
                raise BrowserFailed()

        try:
            while browser.held_until > time.monotonic() and browser.child.poll() is None:
                with self.lock:
                    holds, asked = browser.holds, browser.hold_asked
                shot = in_browser({'op': 'frame'})
                try:
                    answer = self.api.call('live', token, {'credentialId': credential_id, 'asked': asked, **{k: shot[k] for k in ('frame', 'url', 'width', 'height', 'codeBox', 'left') if k in shot}})
                    if not isinstance(answer, dict):
                        raise Refusal(502, 'AEEIS 的回答看不懂')
                except Refusal as refusal:
                    if refusal.extra.get('run_ended'):
                        self.end_run(key[0], key[1])
                        return served, True
                    if refusal.extra.get('api_status') in (400, 401, 403, 404):
                        # The pass or the request is refused for good: nothing to wait for.
                        return served, False
                    # The API is away (a restart, a deploy): keep the browser and try again, less often the longer it lasts.
                    failures += 1
                    time.sleep(min(self.relay_pause * 2 ** min(failures - 1, 6), 60))
                    continue
                failures = 0
                token = answer.get('pass') if isinstance(answer.get('pass'), str) else token
                events = answer.get('events')
                if isinstance(events, list) and events:
                    in_browser({'op': 'input', 'events': events})
                end = answer.get('end')
                if end == 'done':
                    finished = in_browser({'op': 'finish'})
                    self.quietly('live', token, {'credentialId': credential_id, 'finished': {'signedIn': bool(finished.get('signedIn'))}})
                    return served, False
                if end:
                    return served, False
                if answer.get('step') is not None:
                    served = holds
                    if step is not None and answer['step'] != step:
                        # The person finished one step and the Bot asked for another before this saw the first one
                        # end: keep the login from the first before going on with the second.
                        in_browser({'op': 'finish'})
                    step = answer['step']
                wait = answer.get('waitMs') if isinstance(answer.get('waitMs'), (int, float)) else 1000
                time.sleep(min(max(wait, RELAY_WAIT_MS[0]), RELAY_WAIT_MS[1]) / 1000)
        except BrowserFailed:
            return served, True
        return served, False

    # -- API keys (section 6) -------------------------------------------------------------------------------------

    def key_request(self, token, address, credential_id, method, path, headers, read_body, write, git=False):
        """One request with an API key. Nothing is written before the answer may be passed on (or its first piece)."""
        if not self.key_calls.acquire(blocking=False):
            raise Refusal(429, 'API Key 的请求太多了，稍后再试')
        try:
            try:
                self.admit(token, address)
            except Refusal as refusal:
                if 'claims' in refusal.extra:
                    self.deny(token, credential_id, str(refusal))
                raise
            body = read_body()
            use = self.api.call('key', token, {'credentialId': credential_id, 'method': method, 'path': path if path.startswith('/') else '/' + path, **({'git': True} if git else {})})
            if not use.get('ok'):
                hint = f'。在 shell 或 python 调用里加上 "keys": ["{credential_id}"]，主人会收到卡片' if use.get('needsApproval') else ''
                raise Refusal(403, str(use.get('reason') or '不能用这条 Key') + hint)
            redactor = key_relay.relay(write, use, credential_id, method, headers, body, '/git/' if git else '/key/')
        finally:
            self.key_calls.release()
        if redactor.value_hits or redactor.format_hits:
            reason = '对方的响应里有这条 Key，已隐藏' if redactor.value_hits else '响应里有像秘密的内容，已隐藏'
            try:
                self.api.call('report', token, {'credentialId': credential_id, 'report': {'action': 'secret_pattern_redacted', 'reason': reason, 'origin': use['origin']}})
            except Refusal:
                pass

    def reap(self):
        with self.lock:
            browsers = list(self.browsers.items())
        for key, browser in browsers:
            self.close_idle(key, browser, older_than=self.idle_seconds)


def handler_for(host):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, body):
            data = json.dumps(body, ensure_ascii=False).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def key(self):
            """`/key/<cred_id>/<path>` (section 6), or `/git/<cred_id>/<repo>.git/...` (6.2). True when this was such a request."""
            match = key_relay.KEY_PATH.match(self.path)
            git = match is None and key_relay.GIT_PATH.match(self.path)
            match = match or git
            if not match:
                return False
            started = []

            def write(data):
                started.append(True)
                self.wfile.write(data)
                self.wfile.flush()

            def read_body():
                length = self.headers.get('Content-Length') or '0'
                if self.headers.get('Transfer-Encoding') or not length.isdigit() or int(length) > key_relay.MAX_REQUEST:
                    raise Refusal(413, '请求体最多 5 MB，要写 Content-Length')
                data = self.rfile.read(int(length))
                if len(data) != int(length):
                    raise Refusal(400, '请求体不完整')
                return data
            self.close_connection = True
            # A container that stops reading its answer must not keep one of the KEY_CALLS places.
            self.connection.settimeout(key_relay.CLIENT_SECONDS)
            try:
                host.key_request(self.headers.get(PASS_HEADER, ''), self.client_address[0], match.group(1), self.command, match.group(2) or '/', list(self.headers.items()), read_body, write, git=bool(git))
            except (Refusal, key_relay.RelayRefusal) as refusal:
                # Once part of the answer is out, it just ends without its last chunk: the client sees it was cut.
                if not started:
                    write(key_relay.error_bytes(getattr(refusal, 'status', 502), str(refusal), text=bool(git)))
            except OSError:
                pass  # the container went away
            return True

        def other(self):
            if not self.key():
                self.reply(404, {'error': 'not found'})
        do_GET = do_HEAD = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = other

        def do_POST(self):
            if self.key():
                return
            try:
                length = int(self.headers.get('Content-Length') or 0)
                if length <= 0 or length > MAX_BODY:
                    raise Refusal(400, '请求太大或者是空的')
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise Refusal(400, '请求要是一个 JSON 对象')
                token = self.headers.get(PASS_HEADER, '')
                if self.path == '/browse':
                    self.reply(200, host.browse(token, self.client_address[0], body))
                elif self.path == '/close':
                    self.reply(200, host.close_session(token, self.client_address[0], body))
                else:
                    self.reply(404, {'error': 'not found'})
            except Refusal as refusal:
                self.reply(refusal.status, {'error': str(refusal), **{k: v for k, v in refusal.extra.items() if k not in ('claims', 'api_status', 'run_ended')}})
            except (ValueError, KeyError):
                self.reply(400, {'error': '请求写得不对'})
    return Handler


def main():
    public_key = base64.b64decode(setting('AEEIS_RUN_PASS_PUBLIC_KEY', ''))
    if len(public_key) != 32:
        sys.exit('AEEIS_RUN_PASS_PUBLIC_KEY must be the 32-byte public key in base64 (node scripts/run-pass-key.mjs)')
    token = setting('AEEIS_CREDENTIAL_HOST_TOKEN')
    api_url = setting('AEEIS_API_URL')
    if not token or not api_url:
        sys.exit('AEEIS_CREDENTIAL_HOST_TOKEN and AEEIS_API_URL are required')
    sandbox_hosts = json.loads(setting('AEEIS_SANDBOX_HOSTS', '{}'))
    default_command = [sys.executable, '-I', '-u', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'login_browser.py')]
    command = json.loads(setting('AEEIS_LOGIN_BROWSER_COMMAND', 'null')) or default_command
    host = Host(public_key, Api(api_url, token), sandbox_hosts, command, int(setting('AEEIS_LOGIN_BROWSER_IDLE_SECONDS', '300')), int(setting('AEEIS_LOGIN_BROWSERS_MAX', '8')),
        browse_seconds=int(setting('AEEIS_LOGIN_BROWSE_SECONDS', str(BROWSE_SECONDS))), hold_seconds=int(setting('AEEIS_LOGIN_HOLD_SECONDS', str(HOLD_SECONDS))))
    host.relay_pause = float(setting('AEEIS_LOGIN_RELAY_PAUSE_SECONDS', '5'))

    def reaper():
        while True:
            time.sleep(15)
            host.reap()
    threading.Thread(target=reaper, daemon=True).start()
    server = ThreadingHTTPServer((setting('AEEIS_CREDENTIAL_HOST_BIND', '0.0.0.0'), int(setting('AEEIS_CREDENTIAL_HOST_PORT', '8743'))), handler_for(host))
    print(json.dumps({'protocol': 'aeeis-credential-host/1', 'ready': True, 'port': server.server_address[1], 'sandboxHosts': sorted(sandbox_hosts)}), flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
