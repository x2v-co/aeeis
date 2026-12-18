"""The API key relay (credential vault design section 6). Standard library only.

A command in a Run's container asks `http://aeeis-proxy:3130/key/<cred_id>/<path>`; the Run's proxy forwards it here with
the Run's pass. For every request the API says whether this Run may use the key now, for this method and path, and hands
over the value; it goes into one fixed header of a TLS request to the key's own host, and nowhere else.

What comes back is text only, and goes through the redaction rules before it leaves: the key itself in every form, and
anything that looks like a secret. An answer that arrives in pieces is passed on in pieces; only an end that could still
be the beginning of a secret is held until the next piece (it is never let go because time passed).
"""
import http.client
import ipaddress
import json
import re
import socket
import ssl
import time
import zlib

from vault_checks import FORMAT_LABEL, SECRET_FORMATS, placeholder, value_forms

KEY_PATH = re.compile(r'^/key/(cred_[a-f0-9]{32})(?=[/?]|$)(.*)$', re.DOTALL)
# Section 6.2: the same key used by git, `/git/<cred_id>/<owner>/<repo>.git/...`, for the repos the owner chose.
GIT_PATH = re.compile(r'^/git/(cred_[a-f0-9]{32})(?=[/?]|$)(.*)$', re.DOTALL)
METHODS = ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')
MAX_REQUEST = 5 * 1024 * 1024
MAX_WHOLE = 10 * 1024 * 1024
MAX_HELD = 64 * 1024
CONNECT_SECONDS = 15
IDLE_SECONDS = 120
# How long the container may leave a piece of the answer unread (or its request unfinished).
CLIENT_SECONDS = 120
# One answer at most this long: a stream must not outlive the owner taking the permission back for ever.
MAX_SECONDS = 15 * 60

# Request headers that never go on: hop by hop, who is asking, how the answer is packed or cut, and ways to say another
# method or address than the one that was checked.
DROP_REQUEST = re.compile(r'^(?:host|connection|keep-alive|te|trailer|transfer-encoding|upgrade|expect|content-length|accept-encoding|authorization|x-api-key|cookie|range|if-range|forwarded|via|proxy-.*|x-forwarded-.*|x-real-ip|x-http-method.*|x-method-override|x-original-.*|x-rewrite-.*|x-aeeis-.*)$')
DROP_RESPONSE = re.compile(r'^(?:connection|keep-alive|te|trailer|transfer-encoding|upgrade|content-length|content-encoding|set-cookie2?|alt-svc|proxy-.*)$')
TEXT_TYPE = re.compile(r'^(?:text/[\w.+-]+|application/(?:json|xml|javascript|x-www-form-urlencoded|x-ndjson|ndjson|jsonl|json-seq|yaml|x-yaml|graphql|[\w.-]+\+(?:json|xml|yaml)))$')
# Section 6.2: answers passed on as they are, without the search. git's own types only for a git request; other types only
# when the owner named them on the key.
GIT_TYPE = re.compile(r'^application/x-git-[\w.+-]+$')
MAX_GIT = 1024 * 1024 * 1024
MAX_PASSED = 50 * 1024 * 1024
# Encodings in which ASCII is ASCII: in any other the forms looked for would not match.
CHARSET = re.compile(r'^(?:utf-?8|us-ascii|ascii|iso-8859-\d+|latin-?1|windows-125\d)$')


class RelayRefusal(Exception):
    """The answer (or the request) is not passed on."""


# ---------------------------------------------------------------------------------------------------------------
# Redaction over bytes, read as latin-1: every byte is one character, so no cut falls inside a character, and an
# answer in any ASCII-compatible encoding is searched the same way.


def as_bytes_text(text):
    return text.encode('utf-8').decode('latin-1')


def _started(literal, then):
    """A regex for the beginnings of `literal`, or all of it with `then` after it."""
    out = re.escape(literal[-1]) + then
    for char in reversed(literal[:-1]):
        out = re.escape(char) + f'(?:{out})?'
    return out


_JWT_PART = r'[A-Za-z0-9_-]*'
# What the end of a piece may look like when a secret of each format in SECRET_FORMATS began in it.
STARTED = {name: re.compile(pattern + r'\Z', re.ASCII) for name, pattern in {
    'github': r'\b(?:' + _started('gh', r'(?:[pousr](?:_[A-Za-z0-9]*)?)?') + '|' + _started('github_pat_', r'[A-Za-z0-9_]*') + ')',
    'gitlab': r'\b' + _started('glpat-', r'[A-Za-z0-9_-]*'),
    'api-key': r'\b' + _started('sk-', r'[A-Za-z0-9_-]*'),
    'slack': r'\b' + _started('xox', r'(?:[abp](?:-[A-Za-z0-9-]*)?)?'),
    'aws': r'\b' + _started('AKIA', r'[0-9A-Z]{0,16}'),
    'jwt': r'\b' + _started('eyJ', _JWT_PART + r'(?:\.(?:' + _started('eyJ', _JWT_PART + r'(?:\.' + _JWT_PART + ')?') + r')?)?'),
    'private-key': r'(?:' + _started('-----BEGIN ', r'[A-Z0-9 ]*-{0,5}') + r'|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?!-----END [A-Z0-9 ]*PRIVATE KEY-----)[\s\S])*)',
}.items()}


class Stage:
    """One rule over a stream: what it matches becomes `label`; an end that may still become a match waits."""

    def __init__(self, pattern, label, started):
        self.pattern, self.label, self.started = pattern, label, started
        self.held, self.hits = '', 0
        # Stands for the last character passed on, since a format starts only at a word boundary: a word character or a
        # line break, neither of which begins anything that is looked for.
        self.before = ''

    def _emit(self, text):
        if not text:
            return ''
        out, hits = self.pattern.subn(lambda _: self.label, self.before + text)
        self.hits += hits
        out = out[len(self.before):]
        self.before = '0' if re.match(r'\w', text[-1], re.ASCII) else '\n'
        return out

    def feed(self, text):
        text = self.held + text
        whole = self.before + text
        cut = min(self.started(whole), len(whole))
        # Never through a match. The unfinished private key block matches to the end of what there is: it waits too.
        for match in self.pattern.finditer(whole):
            if match.start() >= cut:
                break
            if match.end() > cut:
                cut = match.start()
                break
        cut = max(0, cut - len(self.before))
        self.held = text[cut:]
        if len(self.held) > MAX_HELD:
            raise RelayRefusal('响应里有一段太长的、像秘密的内容')
        return self._emit(text[:cut])

    def finish(self):
        text, self.held = self.held, ''
        return self._emit(text)


class ValueStage(Stage):
    """The key itself in every form. It has no word boundaries, so nothing stands for the character before."""

    def _emit(self, text):
        out, hits = self.pattern.subn(lambda _: self.label, text)
        self.hits += hits
        return out


class Redactor:
    """Hides the values and the secret formats in an answer, whole or piece by piece: one stage after the other, in the
    same order, so both ways give the same text."""

    def __init__(self, label, values):
        forms = sorted({as_bytes_text(form) for value in values for form in value_forms(value)}, key=len, reverse=True)

        def value_started(text):
            cut = len(text)
            for form in forms:
                for size in range(min(len(form) - 1, len(text)), 0, -1):
                    if text.endswith(form[:size]):
                        cut = min(cut, len(text) - size)
                        break
            return cut

        def format_started(regex):
            def started(text):
                match = regex.search(text)
                return match.start() if match else len(text)
            return started
        hidden = as_bytes_text(placeholder(FORMAT_LABEL))
        self.values = ValueStage(re.compile('|'.join(re.escape(form) for form in forms)), as_bytes_text(placeholder(label)), value_started)
        self.formats = [Stage(regex, hidden, format_started(STARTED[name])) for name, regex in SECRET_FORMATS]
        self.stages = [self.values, *self.formats]

    @property
    def value_hits(self):
        return self.values.hits

    @property
    def format_hits(self):
        return sum(stage.hits for stage in self.formats)

    def redact(self, text):
        """A whole text of its own: a header, an event, a complete answer."""
        for stage in self.stages:
            text, hits = stage.pattern.subn(lambda _: stage.label, text)
            stage.hits += hits
        return text

    def feed(self, text):
        for stage in self.stages:
            if not text:
                break
            text = stage.feed(text)
        return text

    def finish(self):
        text = ''
        for stage in self.stages:
            text = (stage.feed(text) if text else '') + stage.finish()
        return text


EVENT_END = re.compile(r'\r\n\r\n|\n\n|\r\r')


def redact_stream(pieces, redactor, events):
    """The answer's pieces (latin-1 text), redacted. `events`: text/event-stream, one whole event at a time."""
    if not events:
        for piece in pieces:
            out = redactor.feed(piece)
            if out:
                yield out
        out = redactor.finish()
        if out:
            yield out
        return
    waiting = ''
    for piece in pieces:
        waiting += piece
        while True:
            # A lone \r at the end may be half of \r\n: the next piece tells.
            end = EVENT_END.search(waiting)
            if not end:
                break
            event, waiting = waiting[:end.end()], waiting[end.end():]
            if len(event) > MAX_HELD:
                raise RelayRefusal('响应里的一个事件太大')
            yield redactor.redact(event)
        if len(waiting) > MAX_HELD:
            raise RelayRefusal('响应里的一个事件太大')
    if waiting:
        yield redactor.redact(waiting)


# ---------------------------------------------------------------------------------------------------------------
# The request to the key's host


def public_address(host, port):
    """The address to connect to: resolved once, and never a private one, whatever DNS says."""
    try:
        ipaddress.ip_address(host.strip('[]'))
    except ValueError:
        pass
    else:
        raise RelayRefusal('API Key 的主机要写域名，不能是 IP 地址')
    try:
        addresses = [info[4][0] for info in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)]
    except OSError:
        raise RelayRefusal(f'找不到主机 {host}')
    if not addresses or not all(ipaddress.ip_address(address.split('%')[0]).is_global for address in addresses):
        raise RelayRefusal(f'{host} 指向内网地址')
    return addresses[0]


def connect(origin):
    """A TLS connection to the origin's host, at the address that was checked."""
    host, _, port = origin[len('https://'):].partition(':')
    port = int(port or 443)
    address = public_address(host, port)
    connection = http.client.HTTPSConnection(host, port, timeout=IDLE_SECONDS)
    try:
        raw = socket.create_connection((address, port), CONNECT_SECONDS)
        connection.sock = ssl.create_default_context().wrap_socket(raw, server_hostname=host)
        connection.sock.settimeout(IDLE_SECONDS)
    except OSError:
        raise RelayRefusal(f'连不上 {host}')
    return connection


def ask(origin, method, target, headers, secret_header, body):
    """Sends the request and returns (connection, response). `headers`: the container's, as (name, value) pairs."""
    connection = connect(origin)
    name, value = secret_header
    try:
        connection.putrequest(method, target, skip_host=True, skip_accept_encoding=True)
        connection.putheader('Host', origin[len('https://'):])
        connection.putheader('Accept-Encoding', 'identity')
        connection.putheader('Connection', 'close')
        sent = {name.lower()}
        for key, text in headers:
            low = key.lower()
            if low in sent or DROP_REQUEST.match(low) or not re.fullmatch(r"[\w!#$%&'*+.^`|~-]+", key, re.ASCII) or re.search(r'[\r\n\0]', text):
                continue
            connection.putheader(key, text.encode('latin-1', 'replace'))
            if low == 'user-agent':
                sent.add(low)
        if 'user-agent' not in sent:
            connection.putheader('User-Agent', 'aeeis')
        if body or method in ('POST', 'PUT', 'PATCH'):
            connection.putheader('Content-Length', str(len(body)))
        connection.putheader(name, value)
        connection.endheaders(body or None)
        return connection, connection.getresponse()
    except (OSError, http.client.HTTPException, ValueError):
        connection.close()
        raise RelayRefusal('对方主机没有正常回答')


# ---------------------------------------------------------------------------------------------------------------
# The answer


def check_type(response):
    """Whether the answer is text/event-stream. Refuses what cannot be searched."""
    content_type = response.headers.get('Content-Type') or ''
    kind, _, rest = content_type.partition(';')
    kind = kind.strip().lower()
    if not TEXT_TYPE.match(kind):
        raise RelayRefusal(f'只放行文本类的响应，对方回的是 {kind[:80] or "没写类型的内容"}')
    charset = re.search(r'charset\s*=\s*"?([^\s;"]+)', rest, re.IGNORECASE)
    if charset and not CHARSET.match(charset.group(1).lower()):
        raise RelayRefusal(f'对方用了 {charset.group(1)[:40]} 编码，没法检查里面有没有秘密')
    return kind == 'text/event-stream'


def passed_limit(response, passes):
    """How much of an answer passed on as it is may come through, or None when it is searched like any other."""
    kind = (response.headers.get('Content-Type') or '').partition(';')[0].strip().lower()
    if 'git' in passes:
        return MAX_GIT if GIT_TYPE.match(kind) else None
    return MAX_PASSED if kind and kind in passes else None


def unpacked(response, deadline):
    """The answer's body in pieces of bytes, unpacked. A host may pack it although it was asked not to."""
    encoding = (response.headers.get('Content-Encoding') or 'identity').strip().lower()
    if encoding not in ('identity', 'gzip', 'x-gzip', 'deflate', ''):
        raise RelayRefusal(f'对方用了 {encoding[:40]} 压缩，没法检查')
    unpack = zlib.decompressobj(47) if encoding not in ('identity', '') else None  # 47: gzip or zlib, by its header
    while True:
        if time.monotonic() > deadline:
            raise RelayRefusal('响应太久没完')
        try:
            data = response.read1(65536)
        except (OSError, http.client.HTTPException, ValueError):
            raise RelayRefusal('对方的响应断了')
        if not data:
            break
        while data:
            if unpack is None:
                piece, data = data, b''
            else:
                try:
                    piece = unpack.decompress(data, 65536)
                except zlib.error:
                    raise RelayRefusal('对方的压缩内容解不开')
                data = unpack.unconsumed_tail
            if piece:
                yield piece
    if unpack is not None and not unpack.eof:
        raise RelayRefusal('对方的压缩内容不完整')


def plain_pieces(response, deadline):
    """The answer's body as latin-1 text, unpacked."""
    for piece in unpacked(response, deadline):
        if b'\0' in piece:
            raise RelayRefusal('响应里有二进制内容')
        yield piece.decode('latin-1')


def pass_through(write, response, deadline, limit):
    """An answer of a type passed on as it is (section 6.2): unpacked, cut off past its limit, not searched."""
    size = 0
    for piece in unpacked(response, deadline):
        size += len(piece)
        if size > limit:
            raise RelayRefusal(f'响应超过 {limit // (1024 * 1024)} MB')
        write(f'{len(piece):x}\r\n'.encode() + piece + b'\r\n')
    write(b'0\r\n\r\n')


def answer_headers(response, redactor, origin, base):
    """The headers to pass on, redacted. A redirect within the host points back at the relay."""
    out = []
    for name, value in response.getheaders():
        if DROP_RESPONSE.match(name.lower()):
            continue
        value = re.sub(r'[\r\n\0]+', ' ', value)
        if name.lower() == 'location':
            if value.startswith('/') and not value.startswith('//'):
                value = base + value
            elif value == origin or value.startswith(origin + '/'):
                value = base + value[len(origin):]
        out.append((name, redactor.redact(value)))
    return out


def head_bytes(status, reason, headers):
    lines = [f'HTTP/1.1 {status} {re.sub(r"[^ -~]", "", reason or "") or "OK"}', *(f'{name}: {value}' for name, value in headers), 'Connection: close', '', '']
    return '\r\n'.join(lines).encode('latin-1', 'replace')


def relay(write, use, credential_id, method, headers, body, prefix='/key/'):
    """One request. `use` is the API's answer (checked, with the value). Returns the redactor, for what it hid.

    RelayRefusal before anything was written becomes an error answer (host.py knows whether it was). After that the
    answer simply ends without its last chunk, so the client sees it is cut short.
    """
    redactor = Redactor(use['label'], use['redact'])
    connection, response = ask(use['origin'], method, use['target'], headers, (use['header']['name'], use['header']['value']), body)
    deadline = time.monotonic() + MAX_SECONDS
    try:
        passed = answer_headers(response, redactor, use['origin'], f'{prefix}{credential_id}')
        status, reason = response.status, redactor.redact(response.reason or '')
        if method == 'HEAD' or status in (204, 304) or status < 200 or response.length == 0:
            write(head_bytes(status, reason, passed + ([] if status in (204, 304) or method == 'HEAD' else [('Content-Length', '0')])))
            return redactor
        limit = passed_limit(response, use.get('pass') or [])
        if limit is not None:
            write(head_bytes(status, reason, passed + [('Transfer-Encoding', 'chunked')]))
            pass_through(write, response, deadline, limit)
            return redactor
        events = check_type(response)
        pieces = plain_pieces(response, deadline)
        if response.length is not None and not events:
            whole, size = [], 0
            for piece in pieces:
                size += len(piece)
                if size > MAX_WHOLE:
                    raise RelayRefusal('响应超过 10 MB')
                whole.append(piece)
            data = redactor.redact(''.join(whole)).encode('latin-1')
            write(head_bytes(status, reason, passed + [('Content-Length', str(len(data)))]) + data)
            return redactor
        write(head_bytes(status, reason, passed + [('Transfer-Encoding', 'chunked')]))
        for text in redact_stream(pieces, redactor, events):
            data = text.encode('latin-1')
            write(f'{len(data):x}\r\n'.encode() + data + b'\r\n')
        write(b'0\r\n\r\n')
        return redactor
    finally:
        connection.close()


def error_bytes(status, message, text=False):
    """A refusal. `text` for git (section 6.2): git prints a text/plain body as `remote: ...`, and nothing of JSON."""
    if text:
        data = (message.strip() + '\n').encode()
        return head_bytes(status, 'Refused', [('Content-Type', 'text/plain; charset=utf-8'), ('Content-Length', str(len(data)))]) + data
    data = json.dumps({'error': message}, ensure_ascii=False).encode()
    return head_bytes(status, 'Refused', [('Content-Type', 'application/json; charset=utf-8'), ('Content-Length', str(len(data)))]) + data
