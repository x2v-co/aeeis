"""What the login browser checks and hides (credential vault design sections 5.3, 5.4, 8). Standard library only,
so these rules are tested without a browser. They mirror src/credential-vault.ts (blockedPaths) and
src/credential-redaction.ts (the redaction table); tests/credential-host.test.ts holds the two sides to the same cases.
"""
import base64
import json
import re
from urllib.parse import quote, unquote, urlsplit

# ---------------------------------------------------------------------------------------------------------------
# Origins


def origin_of(url):
    """`scheme://host[:port]` for http and https, lower-cased, default port dropped; None for anything else."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except (ValueError, TypeError):
        return None
    if parts.scheme not in ('http', 'https') or not parts.hostname:
        return None
    host = parts.hostname.lower()
    if ':' in host:
        host = f'[{host}]'
    default = 443 if parts.scheme == 'https' else 80
    return f'{parts.scheme}://{host}' + (f':{port}' if port and port != default else '')


def check_origins(page_url, frame_url, origins):
    """Check 3: the top-level page and the frame the input is in are both one of the credential's origins."""
    page = origin_of(page_url)
    if page not in origins:
        return f'{page or page_url[:200]} 不是这条凭据的网站'
    frame = origin_of(frame_url)
    if frame not in origins:
        return f'输入框所在的框架来自 {frame or frame_url[:200]}，不是这条凭据的网站'
    return None


# ---------------------------------------------------------------------------------------------------------------
# Check 4: which input a field may go into.

TEXT_TYPES = ('', 'text', 'email', 'tel')


def check_field(field, attrs):
    """`attrs`: tag, type, autocomplete, inputmode, maxlength, visible, editable. None when the field may go in."""
    tag = (attrs.get('tag') or '').lower()
    kind = (attrs.get('type') or '').lower()
    if tag != 'input':
        return '只能填进输入框（input）'
    if not attrs.get('visible') or not attrs.get('editable'):
        return '这个输入框看不见或者不能填'
    if field == 'password':
        return None if kind == 'password' else '密码只能填进密码框（type=password）'
    if field == 'totp':
        if kind not in TEXT_TYPES + ('number', 'password'):
            return '验证码只能填进验证码框'
        autocomplete = (attrs.get('autocomplete') or '').lower().split()
        try:
            maxlength = int(attrs.get('maxlength') or 0)
        except (TypeError, ValueError):
            maxlength = 0
        looks = 'one-time-code' in autocomplete or (attrs.get('inputmode') or '').lower() == 'numeric' or 6 <= maxlength <= 8
        return None if looks else '这个框不像验证码框（要有 autocomplete=one-time-code、inputmode=numeric 或 6–8 位的 maxlength）'
    if field == 'username':
        return None if kind in TEXT_TYPES else '用户名只能填进文字或邮箱输入框'
    return '不认识的字段'


# ---------------------------------------------------------------------------------------------------------------
# blockedPaths (design section 3): `[METHOD ][origin]path`, prefix match by segment, `*` is one segment.

BLOCKED_PATH = re.compile(r'^(?:([A-Z]+) )?(https://[^/\s]+)?(/[^\s?#]*)$')
METHODS = ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')


def path_segments(path):
    """Percent-decoded before splitting, lower-cased, empty segments dropped: `//a//b` and `/a%2Fb` are `/a/b`."""
    out = []
    for segment in path.split('/'):
        try:
            decoded = unquote(segment, errors='strict')
        except UnicodeDecodeError:
            decoded = segment
        out.extend(part for part in decoded.lower().split('/') if part)
    return out


def parse_blocked_path(text):
    match = BLOCKED_PATH.match(text.strip())
    if not match:
        return None
    method, origin, path = match.groups()
    if method and method not in METHODS:
        return None
    if origin:
        origin = origin_of(origin)
        if not origin or not origin.startswith('https://'):
            return None
    segments = path_segments(path)
    return {'method': method, 'origin': origin, 'segments': segments} if segments else None


def is_blocked(rules, url, method, credential_origins):
    """The rule that blocks this page or request, or None."""
    target = origin_of(url)
    try:
        segments = path_segments(urlsplit(url).path or '/')
    except ValueError:
        return None
    for text in rules:
        rule = parse_blocked_path(text)
        if rule is None:
            continue
        if rule['method'] and rule['method'] != method.upper():
            continue
        if (rule['origin'] != target) if rule['origin'] else (target not in credential_origins):
            continue
        wanted = rule['segments']
        if len(wanted) > len(segments):
            continue
        last = len(wanted) - 1
        if all(want == '*' or (segments[i].startswith(want) if i == last else segments[i] == want) for i, want in enumerate(wanted)):
            return text
    return None


# ---------------------------------------------------------------------------------------------------------------
# Redaction (design sections 5.4, 8)

SECRET_FORMATS = [
    ('github', re.compile(r'\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})', re.ASCII)),
    ('gitlab', re.compile(r'\bglpat-[A-Za-z0-9_-]{20,}', re.ASCII)),
    ('api-key', re.compile(r'\bsk-[A-Za-z0-9_-]{16,}', re.ASCII)),
    ('slack', re.compile(r'\bxox[abp]-[A-Za-z0-9-]{10,}', re.ASCII)),
    ('aws', re.compile(r'\bAKIA[0-9A-Z]{16}\b', re.ASCII)),
    ('jwt', re.compile(r'\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}', re.ASCII)),
    ('private-key', re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*$)', re.ASCII)),
]
FORMAT_LABEL = '疑似密钥'
MIN_FORM = 8


def placeholder(label):
    return '[已隐藏：' + re.sub(r'[\[\]]', '', label) + ']'


def _base64_cores(value):
    data = value.encode('utf-8')
    cores = []
    for offset in (0, 1, 2):
        padded = bytes(offset) + data
        encoded = base64.b64encode(padded).decode()
        start = 0 if offset == 0 else offset + 1
        end = (len(padded) // 3) * 4
        core = encoded[start:end]
        cores.extend([core, core.replace('+', '-').replace('/', '_')])
    if len(data) % 3:
        cores.extend([base64.b64encode(data).decode(), base64.urlsafe_b64encode(data).decode().rstrip('=')])
    return cores


def _js_json(value):
    """JSON.stringify(value).slice(1, -1): quotes, backslashes and control characters escaped, the rest as is."""
    return json.dumps(value, ensure_ascii=False)[1:-1]


def _ascii_escape(text):
    out = []
    for char in text:
        code = ord(char)
        if code < 0x7f:
            out.append(char)
        elif code <= 0xffff:
            out.append('\\u%04x' % code)
        else:
            code -= 0x10000
            out.append('\\u%04x\\u%04x' % (0xd800 + (code >> 10), 0xdc00 + (code & 0x3ff)))
    return ''.join(out)


def value_forms(value):
    """The forms one value is looked for in: as typed, JSON-escaped, URL-encoded, HTML-escaped, base64 at any alignment."""
    js = _js_json(value)
    ascii_json = _ascii_escape(js)
    url = quote(value, safe="-_.!~*'()")
    html = value.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;').replace("'", '&#39;')
    forms = [
        value, js, ascii_json, re.sub(r'\\u([0-9a-f]{4})', lambda m: '\\u' + m.group(1).upper(), ascii_json), js.replace('/', '\\/'),
        url, url.replace('%20', '+'), re.sub(r'%[0-9A-F]{2}', lambda m: m.group(0).lower(), url), html,
        *_base64_cores(value),
    ]
    seen, out = set(), []
    for form in forms:
        if form not in seen and len(form) >= MIN_FORM:
            seen.add(form)
            out.append(form)
    return out


class RedactionTable:
    """One per login browser, in memory only: the values its Run used, in every form, each under its credential's label."""

    def __init__(self):
        self.entries = {}
        self._pattern = None

    def add(self, label, value):
        for form in value_forms(value):
            self.entries.setdefault(form, label)
        self._pattern = None

    def _compiled(self):
        if not self.entries:
            return None
        if self._pattern is None:
            self._pattern = re.compile('|'.join(re.escape(form) for form in sorted(self.entries, key=len, reverse=True)))
        return self._pattern

    def redact(self, text):
        """(text, hits); each hit is {label, kind: value|format, name?}."""
        hits = []
        pattern = self._compiled()
        if pattern is not None:
            def value_hit(match):
                label = self.entries[match.group(0)]
                hits.append({'label': label, 'kind': 'value'})
                return placeholder(label)
            text = pattern.sub(value_hit, text)
        for name, regex in SECRET_FORMATS:
            def format_hit(match, name=name):
                hits.append({'label': FORMAT_LABEL, 'kind': 'format', 'name': name})
                return placeholder(FORMAT_LABEL)
            text = regex.sub(format_hit, text)
        return text, hits

    def matches(self, text):
        """Whether anything in `text` would be hidden: the screenshot masks such elements."""
        pattern = self._compiled()
        return bool((pattern is not None and pattern.search(text)) or any(regex.search(text) for _, regex in SECRET_FORMATS))


# ---------------------------------------------------------------------------------------------------------------
# Saved logins (design section 5.4)


SHORT_COOKIE_SECONDS = 3600


def cookie_key(cookie):
    return (cookie.get('name'), str(cookie.get('domain', '')).lower(), cookie.get('path'))


def login_cookies(before, after):
    """The cookies the login set: new ones, and ones whose value changed since the password was typed."""
    old = {cookie_key(cookie): cookie.get('value') for cookie in before}
    return [cookie for cookie in after if old.get(cookie_key(cookie), object()) != cookie.get('value')]


def earliest_expiry(cookies, origins, now):
    """When a saved login stops working (section 5.4: the site decides, not us). `cookies` are the ones the login set.

    The earliest expiry among them on the credential's hosts, ignoring ones that last under an hour (CSRF and bot-check
    cookies are reissued on every visit and say nothing about the login). If every one of them is that short, the
    login really is: the latest of them. None when they are all session cookies.
    """
    hosts = {urlsplit(origin).hostname for origin in origins}
    times = []
    for cookie in cookies:
        domain = str(cookie.get('domain', '')).lstrip('.').lower()
        expires = cookie.get('expires')
        if not domain or isinstance(expires, bool) or not isinstance(expires, (int, float)) or expires <= 0:
            continue
        if any(host == domain or host.endswith('.' + domain) for host in hosts):
            times.append(expires)
    lasting = [value for value in times if value >= now + SHORT_COOKIE_SECONDS]
    if lasting:
        return min(lasting)
    return max(times) if times else None


def looks_logged_in(start_url, current_url, password_visible, cookie_count, cookies_changed=False):
    """After a password was typed: no password box is showing, cookies exist, and either the page moved off the login
    page or the login set cookies (single-page apps often sign in without leaving the address)."""
    try:
        moved = urlsplit(start_url)[:3] != urlsplit(current_url)[:3]
    except ValueError:
        moved = False
    return (moved or cookies_changed) and not password_visible and cookie_count > 0
