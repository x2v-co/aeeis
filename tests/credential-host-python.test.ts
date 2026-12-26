import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { valueForms, RedactionTable } from '../src/credential-redaction.js';
import { DEFAULT_BLOCKED_PATHS, isBlocked } from '../src/credential-vault.js';
import { RunPassSigner, type RunPassSubject } from '../src/run-pass.js';
import { RUN_ENDED_ERROR } from '../src/credential-host-api.js';

/**
 * The credential host is Python with the standard library only (credential vault design §5.1), so it is tested here
 * without a browser or Docker: its rules against the TypeScript ones, the pass check against the API's signer, and
 * host.py and the Run proxy's forwarder end to end with a stub login browser.
 */
const HOST_DIR = join(process.cwd(), 'credential-host');
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function py(code: string, input: unknown): any {
  const result = spawnSync('python3', ['-I', '-c', `import json, sys\nsys.path.insert(0, ${JSON.stringify(HOST_DIR)})\n${code}`], { input: JSON.stringify(input), encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return JSON.parse(result.stdout);
}
const subject = (extra: Partial<RunPassSubject> = {}): RunPassSubject => ({ runId: 'run-1', tenantId: 'team-a', botId: 'bot-a', botOwner: 'alice', requester: 'alice', host: 'sandbox-a', ...extra });

describe('the login browser’s rules match the API’s (§3, §5.3, §8)', () => {
  it('blocks the same pages as the TypeScript matcher', () => {
    const origins = ['https://github.com'];
    const rules = [...DEFAULT_BLOCKED_PATHS, 'DELETE /repos/*/*', 'https://api.github.com/user/keys', 'bad rule', 'GET /'];
    const cases = [
      ['https://github.com/settings/tokens', 'GET'], ['https://github.com/settings/tokens/new', 'GET'], ['https://GitHub.com/Settings//Tokens', 'GET'],
      ['https://github.com/settings%2Ftokens', 'GET'], ['https://github.com/settings/profile', 'GET'], ['https://gitlab.com/settings/tokens', 'GET'],
      ['https://github.com/app/installations/12/access_tokens', 'POST'], ['https://github.com/app/installations/12/access_tokens', 'GET'],
      ['https://github.com/repos/a/b', 'DELETE'], ['https://github.com/repos/a/b', 'GET'], ['https://api.github.com/user/keys/1', 'GET'],
      ['https://github.com/-/profile/personal_access_tokens', 'GET'], ['https://github.com/%E0%A4%A/x', 'GET'], ['https://github.com/', 'GET'],
    ] as const;
    const python = py('from vault_checks import is_blocked\nv = json.load(sys.stdin)\nprint(json.dumps([is_blocked(v["rules"], u, m, v["origins"]) for u, m in v["cases"]]))', { rules, origins, cases });
    expect(python).toEqual(cases.map(([url, method]) => isBlocked(rules, new URL(url), method, origins) ?? null));
    expect(python.filter(Boolean)).toHaveLength(8);
  });

  it('looks for a value in the same forms and hides the same secret formats', () => {
    const values = ['Sup3r-Secret-Pa55', 'pässwörd "quoted" & <tag>', 'emoji 😀 / slash+plus=', 'abc defgh'];
    const python = py('from vault_checks import value_forms\nprint(json.dumps([value_forms(v) for v in json.load(sys.stdin)]))', values);
    expect(python).toEqual(values.map(valueForms));
    const text = 'token ghp_abcdefghijklmnopqrstuvwxyz0123 and Sup3r-Secret-Pa55 as U3VwM3ItU2VjcmV0LVBhNTU= and AKIAABCDEFGHIJKLMNOP and -----BEGIN RSA PRIVATE KEY-----\nabc';
    const table = new RedactionTable();
    table.add('GitHub 工作号', 'Sup3r-Secret-Pa55');
    const redacted = py('from vault_checks import RedactionTable\nt = RedactionTable()\nt.add("GitHub 工作号", "Sup3r-Secret-Pa55")\ntext, hits = t.redact(json.load(sys.stdin))\nprint(json.dumps({"text": text, "hits": hits}, ensure_ascii=False))', text);
    expect(redacted).toEqual(table.redact(text));
    expect(redacted.text).not.toContain('Sup3r');
  });

  it('checks the page and frame origins, and which input each field may go into (checks 3 and 4)', () => {
    const origins = ['https://github.com'];
    const result = py(`from vault_checks import check_origins, check_field, origin_of
v = json.load(sys.stdin)
print(json.dumps({
  "origins": [check_origins(p, f, v["origins"]) is None for p, f in v["pages"]],
  "fields": [check_field(field, attrs) is None for field, attrs in v["fields"]],
  "origin": [origin_of(u) for u in ["https://GitHub.com:443/x", "http://a.test:8080/", "javascript:alert(1)", "https://[::1]:8443/"]],
}))`, {
      origins,
      pages: [['https://github.com/login', 'https://github.com/login'], ['https://github.com.evil.test/login', 'https://github.com/'], ['https://github.com/login', 'https://evil.test/frame'], ['http://github.com/login', 'http://github.com/login']],
      fields: [
        ['password', { tag: 'INPUT', type: 'password', visible: true, editable: true }],
        ['password', { tag: 'INPUT', type: 'text', visible: true, editable: true }],
        ['password', { tag: 'TEXTAREA', type: '', visible: true, editable: true }],
        ['password', { tag: 'INPUT', type: 'password', visible: false, editable: true }],
        ['totp', { tag: 'INPUT', type: 'text', autocomplete: 'one-time-code', visible: true, editable: true }],
        ['totp', { tag: 'INPUT', type: 'text', maxlength: '6', visible: true, editable: true }],
        ['totp', { tag: 'INPUT', type: 'text', visible: true, editable: true }],
        ['username', { tag: 'INPUT', type: 'email', visible: true, editable: true }],
        ['username', { tag: 'INPUT', type: 'hidden', visible: true, editable: true }],
        ['username', { tag: 'INPUT', type: 'text', visible: true, editable: false }],
      ],
    });
    expect(result).toEqual({
      origins: [true, false, false, false],
      fields: [true, false, false, false, true, true, false, true, false, false],
      origin: ['https://github.com', 'http://a.test:8080', null, 'https://[::1]:8443'],
    });
  });

  it('keeps a login as long as the cookies the login set say, not a short-lived bot-check cookie, and knows when a login worked', () => {
    const now = 1_800_000_000;
    const result = py(`from vault_checks import earliest_expiry, login_cookies, looks_logged_in
v = json.load(sys.stdin)
now = v["now"]
made = login_cookies(v["before"], v["after"])
print(json.dumps([sorted(c["name"] for c in made), earliest_expiry(made, ["https://github.com"], now), earliest_expiry(v["after"], ["https://github.com"], now),
  earliest_expiry([v["after"][0]], ["https://github.com"], now), earliest_expiry([v["after"][1]], ["https://github.com"], now),
  looks_logged_in("https://github.com/login", "https://github.com/", False, 3), looks_logged_in("https://github.com/login", "https://github.com/login?x=1", False, 3),
  looks_logged_in("https://github.com/login", "https://github.com/", True, 3), looks_logged_in("https://github.com/login", "https://github.com/", False, 0),
  looks_logged_in("https://app.example.com/", "https://app.example.com/", False, 3, True), looks_logged_in("https://app.example.com/", "https://app.example.com/", False, 3, False)]))`, {
      now,
      before: [{ name: '_octo', domain: '.github.com', path: '/', value: 'a', expires: now + 30_000_000 }, { name: 'user_session', domain: 'github.com', path: '/', value: 'anon', expires: -1 }],
      after: [
        { name: 'user_session', domain: 'github.com', path: '/', value: 'signed-in', expires: -1 },
        { name: '__cf_bm', domain: '.github.com', path: '/', value: 'b', expires: now + 1800 },
        { name: 'logged_in', domain: '.github.com', path: '/', value: 'yes', expires: now + 20_000_000 },
        { name: '_octo', domain: '.github.com', path: '/', value: 'a', expires: now + 30_000_000 },
        { name: 'tracker', domain: 'evil.test', path: '/', value: 'x', expires: now + 100 },
      ],
    });
    expect(result).toEqual([
      ['__cf_bm', 'logged_in', 'tracker', 'user_session'],
      // The 30-minute bot-check cookie is ignored; the login cookie decides.
      now + 20_000_000, now + 20_000_000,
      // Only session cookies: no end. Only short ones: the login really is short.
      null, now + 1800,
      true, false, false, false,
      // A single-page app that stays on its address: the cookies the login set say it worked.
      true, false,
    ]);
  });
});

describe('passes on the credential host (§5.1)', () => {
  it('accepts what the API signed and nothing else, with only the public key', () => {
    const now = Date.parse('2026-12-07T10:00:00Z');
    const signer = new RunPassSigner(randomBytes(32), () => now);
    const good = signer.sign(subject());
    const [a, b, body, signature] = good.split('.');
    const forged = [a, b, Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), runId: 'run-2' })).toString('base64url'), signature].join('.');
    const result = py(`import base64, host
v = json.load(sys.stdin)
key = base64.b64decode(v["key"])
out = []
for token, now in v["cases"]:
    try:
        out.append(host.verify_pass(token, key, now)["runId"])
    except host.Refusal as refusal:
        out.append(str(refusal))
print(json.dumps(out, ensure_ascii=False))`, {
      key: signer.publicKeyBase64(),
      cases: [[good, now / 1000], [forged, now / 1000], [good, now / 1000 + 15 * 60], [good.slice(0, -1), now / 1000], ['not a pass', now / 1000], [new RunPassSigner(randomBytes(32), () => now).sign(subject()), now / 1000]],
    });
    expect(result).toEqual(['run-1', '通行证签名不对', '通行证过期了', '通行证格式不对', '通行证格式不对', '通行证签名不对']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// host.py and the forwarder, end to end

const STUB_BROWSER = `
import json, sys
def say(m):
    sys.stdout.write(json.dumps(m) + "\\n"); sys.stdout.flush()
def ask(m):
    say(m); return json.loads(sys.stdin.readline())
for line in sys.stdin:
    m = json.loads(line)
    if m["op"] == "open":
        say({"ok": True, "restored": bool(m.get("session"))}); opened = m
    elif m["op"] == "close":
        break
    elif m["op"] == "frame":
        say({"result": {"frame": "SlBFRw==", "url": "https://github.com/login", "width": 1280, "height": 800}})
    elif m["op"] == "input":
        inputs = m["events"]
        if any(e.get("text") == "garble" for e in inputs):
            sys.stdout.write("this is not a reply\\n"); sys.stdout.flush()
        else:
            say({"result": {"applied": len(inputs)}})
    elif m["op"] == "finish":
        saved = ask({"need": "save", "session": {"origin": "https://github.com", "state": {"cookies": [], "origins": []}, "savedAt": "2026-12-15T10:00:00Z"}})
        say({"result": {"signedIn": True, "saved": saved.get("ok"), "inputs": inputs}})
    elif any(step.get("action") == "ask_human" for step in m.get("steps") or []):
        inputs = []
        ask({"need": "check"})
        say({"result": {"askHuman": {"kind": "sms", "reason": "短信验证码"}, "url": m.get("url") or "https://github.com/login"}})
    elif any(step.get("action") == "new_credential" for step in m.get("steps") or []):
        # A sign-up (section 5.6): nothing to check or record before the account exists; then the API makes it.
        before = ask({"need": "check"})
        ask({"need": "report", "report": {"action": "path_denied", "reason": "挡住的页面：/x"}})
        made = ask({"need": "new_credential", "label": "Example", "username": "bot-demo@example.org", "origin": m["url"], "rules": {"maxLength": 12}})
        if "credential" not in made:
            say({"error": "没注册：" + made.get("reason", ""), "retry": True}); continue
        got = ask({"need": "fill", "field": "password", "origin": m["url"]})
        again = ask({"need": "new_credential", "label": "Second", "username": "x@example.org", "origin": m["url"]})
        done = ask({"need": "signed_up", "origin": "https://app.example.com/", "hosts": ["static.example.com"]})
        say({"result": {"credentialId": made["credential"]["id"], "checkedBefore": before.get("ok"), "egress": opened.get("signUp"), "typedLength": len(got.get("value", "")),
            "weak": made.get("weakPassword"), "redactLabels": [r["label"] for r in made.get("redact", [])], "again": again.get("reason"), "signedUp": done.get("ok")}})
    elif "/resumed" in (m.get("url") or ""):
        say({"result": {"signUp": opened.get("signUp"), "credential": opened["credential"]["id"]}})
    elif "hang" in m["url"]:
        import time; time.sleep(60)
    elif "garbage" in m["url"]:
        sys.stdout.write("not json\\n"); sys.stdout.flush()
    elif "noform" in m["url"]:
        ask({"need": "check"})
        say({"error": "这个页面上没有登录框", "retry": True, "botCheck": "这一页上有人机验证", "url": m["url"]})
    else:
        check = ask({"need": "check"})
        if not check.get("ok"):
            say({"error": "不能再用这条凭据了：" + check.get("reason", ""), "reason": check.get("reason")}); continue
        got = ask({"need": "fill", "field": "password", "origin": m["url"]})
        ask({"need": "report", "report": {"action": "path_denied", "reason": "挡住的页面：/settings/tokens"}})
        saved = ask({"need": "save", "session": {"origin": "https://github.com", "state": {"cookies": [], "origins": []}, "savedAt": "2026-12-07T10:00:00Z"}})
        say({"result": {"url": m["url"], "typedLength": len(got.get("value", "")), "fillRefused": got.get("reason"), "saved": saved.get("ok"), "redactLabels": [r["label"] for r in opened.get("redact", [])], "steps": len(m["steps"])}})
`;

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => server.close());
  return (server.address() as AddressInfo).port;
}
const readBody = (request: IncomingMessage) => new Promise<string>(resolve => { let data = ''; request.on('data', chunk => { data += chunk; }); request.on('end', () => resolve(data)); });
function post(port: number, path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, response => {
      readBody(response).then(text => resolve({ status: response.statusCode!, body: text ? JSON.parse(text) : undefined }), reject);
    });
    request.on('error', reject);
    request.end(data);
  });
}
async function started(child: ChildProcess, pattern: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let seen = '';
    child.stdout!.on('data', chunk => { seen += chunk; if (seen.includes(pattern)) resolve(); });
    child.once('exit', code => reject(new Error(`exited ${code}`)));
  });
}

describe('host.py (§5.1, §5.3)', () => {
  async function harness(checkOk: () => boolean = () => true, sessionStatus = 200, live?: (body: any, n: number) => unknown, env: Record<string, string> = {}) {
    const calls: Array<{ path: string; body: any; pass: string | undefined; token: string | undefined }> = [];
    const api = createServer(async (request, response) => {
      const body = JSON.parse(await readBody(request) || '{}');
      const path = request.url!.replace('/credential-host/', '');
      calls.push({ path, body, pass: request.headers['x-aeeis-run-pass'] as string | undefined, token: request.headers.authorization });
      const answers: Record<string, unknown> = {
        alive: { alive: true }, check: checkOk() ? { ok: true, via: 'auto' } : { ok: false, needsApproval: false, reason: '主人撤回了允许' },
        open: body.credentialId === `cred_${'0'.repeat(32)}` ? { ok: false, needsApproval: true, reason: '这个 Bot 第一次用这条凭据，要主人允许' }
          : { ok: true, credential: { id: body.credentialId, label: 'GitHub 工作号', origins: ['https://github.com'], auxiliaryHosts: [], blockedPaths: [], hasTotp: false, version: 3 }, ...(body.credentialId === `cred_${'6'.repeat(32)}` ? { signUp: { egress: { hosts: ['*.example.com'] } } } : {}), redact: [{ label: 'GitHub 工作号', value: 'Sup3r-Secret-Pa55' }] },
        fill: { ok: true, value: 'Sup3r-Secret-Pa55' }, report: { ok: true }, session: { ok: true }, 'session/drop': { ok: true },
        'signup/open': { ok: true, egress: { hosts: ['signup.example.com', '*.example.com'] } },
        'signup/create': { ok: true, weakPassword: true, credential: { id: `cred_${'5'.repeat(32)}`, label: 'Example', origins: ['https://signup.example.com'], auxiliaryHosts: [], blockedPaths: [], hasTotp: false, version: 1 }, redact: [{ label: 'Example', value: 'Gen3rated-Pw' }] },
        'signup/done': { ok: true, credential: { id: `cred_${'5'.repeat(32)}`, label: 'Example', origins: ['https://signup.example.com', 'https://app.example.com'], auxiliaryHosts: ['static.example.com'], blockedPaths: [], hasTotp: false, version: 1 } },
      };
      response.setHeader('content-type', 'application/json');
      if (path === 'live' && live) {
        // An answer may be late (a promise) or an HTTP error ({ status }): the API restarting, say.
        const answer = await live(body, calls.filter(call => call.path === 'live').length) as any;
        if (answer?.status) { response.statusCode = answer.status; response.end(JSON.stringify({ error: 'unavailable' })); return; }
        response.end(JSON.stringify(answer)); return;
      }
      if (path === 'session' && sessionStatus !== 200) { response.statusCode = sessionStatus; response.end(JSON.stringify({ error: 'A saved login is at most 512 KB' })); return; }
      response.end(JSON.stringify(answers[path] ?? {}));
    });
    const apiPort = await listen(api);
    const dir = mkdtempSync(join(tmpdir(), 'aeeis-credential-host-'));
    writeFileSync(join(dir, 'stub_browser.py'), STUB_BROWSER);
    const signer = new RunPassSigner(randomBytes(32));
    const port = 20000 + Math.floor(Math.random() * 12000);
    const child = spawn('python3', ['-I', '-u', join(HOST_DIR, 'host.py')], {
      env: {
        PATH: process.env.PATH!, AEEIS_RUN_PASS_PUBLIC_KEY: signer.publicKeyBase64(), AEEIS_CREDENTIAL_HOST_TOKEN: 'host-token-123', AEEIS_API_URL: `http://127.0.0.1:${apiPort}`,
        AEEIS_SANDBOX_HOSTS: JSON.stringify({ 'sandbox-a': ['127.0.0.1'], 'sandbox-b': ['100.64.0.99'] }), AEEIS_LOGIN_BROWSER_COMMAND: JSON.stringify(['python3', '-I', '-u', join(dir, 'stub_browser.py')]),
        AEEIS_CREDENTIAL_HOST_BIND: '127.0.0.1', AEEIS_CREDENTIAL_HOST_PORT: String(port), AEEIS_LOGIN_BROWSE_SECONDS: '2', AEEIS_LOGIN_RELAY_PAUSE_SECONDS: '0.1', ...env,
      }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    cleanup.push(() => child.kill());
    await started(child, '"ready": true');
    return { calls, port, signer };
  }
  const credential = `cred_${'a'.repeat(32)}`;

  it('checks the pass, the machine and the Run, then drives the login browser with the API’s answers', async () => {
    const { calls, port, signer } = await harness();
    const pass = signer.sign(subject());
    const first = await post(port, '/browse', { session: credential, url: 'https://github.com/login', steps: [{ action: 'sign_in' }] }, { 'x-aeeis-run-pass': pass });
    expect(first).toEqual({ status: 200, body: { result: { url: 'https://github.com/login', typedLength: 17, fillRefused: null, saved: true, redactLabels: ['GitHub 工作号'], steps: 1 } } });
    expect(JSON.stringify(first.body)).not.toContain('Sup3r');
    expect(calls.map(call => call.path)).toEqual(['alive', 'open', 'check', 'fill', 'report', 'session']);
    expect(calls.every(call => call.pass === pass && call.token === 'Bearer host-token-123')).toBe(true);
    expect(calls.find(call => call.path === 'fill')!.body).toEqual({ credentialId: credential, field: 'password', origin: 'https://github.com/login' });
    expect(calls.find(call => call.path === 'session')!.body).toMatchObject({ credentialId: credential, version: 3 });

    // The same Run again: the browser stays open, and the Run's liveness is cached for a few seconds.
    await post(port, '/browse', { session: credential, url: 'https://github.com/', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(calls.filter(call => call.path === 'open')).toHaveLength(1);
    expect(calls.filter(call => call.path === 'alive')).toHaveLength(1);
  });

  it('signs up in a browser of its own (§5.6): the Run computer\'s allowlist, the API\'s new account, then that account\'s id', async () => {
    const { calls, port, signer } = await harness();
    const pass = signer.sign(subject());
    const made = `cred_${'5'.repeat(32)}`;
    const signUp = await post(port, '/browse', { session: 'new', url: 'https://signup.example.com/join', steps: [{ action: 'new_credential' }] }, { 'x-aeeis-run-pass': pass });
    expect(signUp).toEqual({ status: 200, body: { result: { credentialId: made, checkedBefore: true, egress: { egress: { hosts: ['signup.example.com', '*.example.com'] } }, typedLength: 17,
      weak: true, redactLabels: ['Example'], again: expect.stringContaining('已经注册过一个账号'), signedUp: true } } });
    // Nothing asked of the API about a credential before there was one; the fill went to the new account.
    expect(calls.map(call => call.path)).toEqual(['alive', 'signup/open', 'signup/create', 'fill', 'signup/done']);
    expect(calls.find(call => call.path === 'signup/create')!.body).toEqual({ label: 'Example', username: 'bot-demo@example.org', origin: 'https://signup.example.com/join', asked: 'https://signup.example.com/join', rules: { maxLength: 12 } });
    expect(calls.find(call => call.path === 'fill')!.body).toMatchObject({ credentialId: made });
    expect(calls.find(call => call.path === 'signup/done')!.body).toEqual({ credentialId: made, origin: 'https://app.example.com/', hosts: ['static.example.com'] });
    expect(JSON.stringify(signUp.body)).not.toContain('Gen3rated');

    // The Bot goes on with the account's id: the same browser, no second open.
    const next = await post(port, '/browse', { session: made, url: 'https://signup.example.com/home', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(next.body.result).toMatchObject({ url: 'https://signup.example.com/home', redactLabels: [] });
    expect(calls.filter(call => call.path === 'open' || call.path === 'signup/open')).toHaveLength(1);
    // "new" again is a new browser; asking a person needs the account's id.
    await post(port, '/browse', { session: 'new', url: 'https://signup.example.com/join', steps: [{ action: 'new_credential' }] }, { 'x-aeeis-run-pass': pass });
    expect(calls.filter(call => call.path === 'signup/open')).toHaveLength(2);
    const asked = await post(port, '/browse', { session: 'new', url: 'https://signup.example.com/join', steps: [{ action: 'ask_human', kind: 'email' }] }, { 'x-aeeis-run-pass': pass });
    expect(asked).toMatchObject({ status: 400, body: { error: expect.stringContaining('new_credential 给的 session'), retry: true } });
  });

  it('opens a browser again for an account still signing up as a sign-up, with the account and the Run computer\'s allowlist (§5.6)', async () => {
    const { port, signer } = await harness();
    const still = `cred_${'6'.repeat(32)}`;
    const pass = signer.sign(subject());
    const resumed = await post(port, '/browse', { session: still, url: 'https://github.com/resumed', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(resumed.body.result).toEqual({ credential: still, signUp: { egress: { hosts: ['*.example.com'] } } });
    const ordinary = await post(port, '/browse', { session: credential, url: 'https://github.com/resumed', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(ordinary.body.result).toEqual({ credential, signUp: null });

    const reached = py(`
import types, login_browser
sys.modules['playwright'] = types.ModuleType('playwright')
api = types.ModuleType('playwright.sync_api'); api.sync_playwright = None; sys.modules['playwright.sync_api'] = api
class Stop(Exception): pass
NEW = {'id': 'cred_1', 'origins': ['https://signup.example.com'], 'auxiliaryHosts': ['static.example.net'], 'blockedPaths': []}
def opened(message):
    b = login_browser.LoginBrowser()
    def proxy(hosts, ports):
        b.reached = hosts
        raise Stop()
    b.start_proxy = proxy
    try: b.open(message)
    except Stop: pass
    return {'hosts': b.reached, 'signUp': b.sign_up is not None, 'held': b.auto_sign_in_held, 'credential': bool(b.credential)}
egress = {'egress': {'hosts': ['*.Example.com']}}
print(json.dumps([opened({'signUp': egress}), opened({'signUp': egress, 'credential': NEW}), opened({'credential': NEW})]), file=login_browser.PROTOCOL_OUT)
`, null);
    expect(reached).toEqual([
      { hosts: ['*.example.com'], signUp: true, held: true, credential: false },
      { hosts: ['*.example.com', 'challenges.cloudflare.com', 'signup.example.com', 'static.example.net'], signUp: true, held: false, credential: true },
      { hosts: ['challenges.cloudflare.com', 'signup.example.com', 'static.example.net'], signUp: false, held: false, credential: true },
    ]);
  });

  it('keeps the browser for a person the Bot asked for, relays the page and their clicks with a fresh pass, and keeps the login they made (§5.5)', async () => {
    const signer2 = new RunPassSigner(randomBytes(32));
    const fresh = signer2.sign(subject());
    const { calls, port, signer } = await harness(() => true, 200, (body, n) => n === 1 ? { pass: fresh, events: [{ type: 'click', x: 10, y: 20 }, { type: 'text', text: '123456' }], waitMs: 100 }
      : body.finished ? { ok: true } : { pass: fresh, end: 'done' });
    const pass = signer.sign(subject());
    const asked = await post(port, '/browse', { session: credential, steps: [{ action: 'ask_human', kind: 'sms', reason: '短信验证码' }] }, { 'x-aeeis-run-pass': pass });
    expect(asked.body.result.askHuman).toEqual({ kind: 'sms', reason: '短信验证码' });
    const deadline = Date.now() + 10_000;
    while (!calls.some(call => call.path === 'live' && call.body.finished) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    const relayed = calls.filter(call => call.path === 'live' || call.path === 'session');
    // The picture goes out with the Run's pass first, then with the fresh one the API handed back.
    expect(relayed[0]).toMatchObject({ path: 'live', pass, body: { credentialId: credential, frame: 'SlBFRw==', url: 'https://github.com/login', width: 1280, height: 800 } });
    expect(relayed[1]).toMatchObject({ path: 'live', pass: fresh });
    // Done: the login the person made is saved with the fresh pass, and the API hears whether it worked.
    expect(relayed[2]).toMatchObject({ path: 'session', pass: fresh, body: { credentialId: credential, version: 3 } });
    expect(relayed[3]).toMatchObject({ path: 'live', pass: fresh, body: { credentialId: credential, finished: { signedIn: true } } });
    expect(relayed).toHaveLength(4);
    // The person's input reached the page, and nothing of it was sent to the API.
    expect(JSON.stringify(calls)).not.toContain('123456');
  });

  const waitFor = async (check: () => boolean, ms = 10_000) => {
    const deadline = Date.now() + ms;
    while (!check() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  };

  it('keeps the browser through an API restart, keeps the first login when the Bot asks again, and carries a new ask that comes while one ends (§5.5)', async () => {
    let releaseFinished: () => void = () => undefined;
    const finishedHeld = new Promise<void>(resolve => { releaseFinished = resolve; });
    let phase = 'first';
    const { calls, port, signer } = await harness(() => true, 200, async (body, n) => {
      if (body.finished) { if (phase === 'first') { phase = 'second'; await finishedHeld; } return { ok: true }; }
      if (phase === 'first') {
        if (n <= 3) return { status: 503 };  // the API is away for a moment
        if (n === 4) return { step: 'A', waitMs: 100 };
        if (n === 5) return { step: 'B', waitMs: 100 };  // the Bot asked again before this saw A end
        return { end: 'done' };
      }
      return phase === 'second' ? { step: 'C', waitMs: 100 } : { end: 'done' };
    });
    const ask = () => post(port, '/browse', { session: credential, steps: [{ action: 'ask_human', kind: 'sms', reason: 'code' }] }, { 'x-aeeis-run-pass': signer.sign(subject()) });
    await ask();
    await waitFor(() => phase === 'second' && calls.some(call => call.path === 'live' && call.body.finished));
    const saves = () => calls.filter(call => call.path === 'session').length;
    // Three refused sends did not end the relay; the switch from A to B kept A's login, and done kept B's.
    expect(calls.filter(call => call.path === 'live' && call.body.frame).length).toBeGreaterThanOrEqual(6);
    expect(saves()).toBe(2);
    // While the relay reports B finished, the Bot asks again: that ask must still get pictures.
    await ask();
    releaseFinished();
    await waitFor(() => calls.some(call => call.path === 'live' && call.body.frame && phase === 'second' && calls.indexOf(call) > calls.findIndex(c => c.body?.finished)));
    const afterFinished = calls.slice(calls.findIndex(call => call.body?.finished) + 1);
    expect(afterFinished.some(call => call.path === 'live' && call.body.frame)).toBe(true);
    phase = 'third';
    await waitFor(() => calls.filter(call => call.path === 'live' && call.body.finished).length === 2);
    expect(calls.filter(call => call.path === 'live' && call.body.finished)).toHaveLength(2);
  });

  it('says when the ask began, rides out an answer it cannot read, and ends a login browser that fails (§5.5)', async () => {
    const before = Date.now();
    const { calls, port, signer } = await harness(() => true, 200, (_body, n) => n === 1 ? ['not', 'an', 'object']
      : n === 2 ? { step: 'A', waitMs: 100, events: [{ type: 'text', text: 'garble' }] } : { step: 'A', waitMs: 100 });
    const ask = () => post(port, '/browse', { session: credential, steps: [{ action: 'ask_human', kind: 'sms', reason: 'code' }] }, { 'x-aeeis-run-pass': signer.sign(subject()) });
    await ask();
    await waitFor(() => calls.filter(call => call.path === 'live').length >= 2);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const lives = calls.filter(call => call.path === 'live');
    // The API waits for the Run to record the ask that began at `asked`.
    expect(lives[0]!.body.asked).toBeGreaterThanOrEqual(before - 1000);
    expect(lives[0]!.body.asked).toBeLessThanOrEqual(Date.now());
    // The unreadable answer was retried; the browser that answered nonsense was ended, so nothing more was sent.
    expect(lives).toHaveLength(2);
    // The next call opens a new login browser, and a new ask gets pictures again.
    const opens = calls.filter(call => call.path === 'open').length;
    await ask();
    expect(calls.filter(call => call.path === 'open').length).toBe(opens + 1);
    await waitFor(() => calls.filter(call => call.path === 'live').length >= 3);
    expect(calls.filter(call => call.path === 'live').length).toBeGreaterThanOrEqual(3);
  });

  it('lets a person go without finishing: the relay stops when the API says so, and the browser closes as idle later (§5.5)', async () => {
    const { calls, port, signer } = await harness(() => true, 200, () => ({ end: 'declined' }));
    await post(port, '/browse', { session: credential, steps: [{ action: 'ask_human', kind: 'captcha', reason: '' }] }, { 'x-aeeis-run-pass': signer.sign(subject()) });
    const deadline = Date.now() + 5_000;
    while (!calls.some(call => call.path === 'live') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(calls.filter(call => call.path === 'live')).toHaveLength(1);
    expect(calls.some(call => call.path === 'session')).toBe(false);
  });

  it('refuses a forged pass, a pass for another machine, a missing permission and a bad session', async () => {
    const { calls, port, signer } = await harness();
    const forged = new RunPassSigner(randomBytes(32)).sign(subject());
    expect(await post(port, '/browse', { session: credential, url: 'https://github.com/' }, { 'x-aeeis-run-pass': forged })).toEqual({ status: 403, body: { error: '通行证签名不对' } });
    const elsewhere = signer.sign(subject({ host: 'sandbox-b' }));
    expect(await post(port, '/browse', { session: credential, url: 'https://github.com/' }, { 'x-aeeis-run-pass': elsewhere })).toEqual({ status: 403, body: { error: '请求不是从通行证上写的那台沙箱主机来的' } });
    expect(calls).toEqual([expect.objectContaining({ path: 'report', body: { credentialId: credential, report: { action: 'use_denied', reason: '请求不是从通行证上写的那台沙箱主机来的' } } })]);
    const asks = await post(port, '/browse', { session: `cred_${'0'.repeat(32)}`, url: 'https://github.com/' }, { 'x-aeeis-run-pass': signer.sign(subject()) });
    expect(asks).toEqual({ status: 409, body: { error: '这个 Bot 第一次用这条凭据，要主人允许', needsApproval: true } });
    expect((await post(port, '/browse', { session: '../etc', url: 'x' }, { 'x-aeeis-run-pass': signer.sign(subject()) })).status).toBe(400);
  });

  it('keeps a login that worked when saving it is refused, and closes a browser that hangs or talks nonsense', async () => {
    const { calls, port, signer } = await harness(() => true, 400);
    const pass = signer.sign(subject());
    const worked = await post(port, '/browse', { session: credential, url: 'https://github.com/', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(worked).toMatchObject({ status: 200, body: { result: { saved: false, typedLength: 17 } } });
    const started = Date.now();
    expect(await post(port, '/browse', { session: credential, url: 'https://github.com/hang', steps: [] }, { 'x-aeeis-run-pass': pass })).toEqual({ status: 504, body: { error: '登录浏览器太久没做完' } });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(await post(port, '/browse', { session: credential, url: 'https://github.com/garbage', steps: [] }, { 'x-aeeis-run-pass': pass })).toEqual({ status: 502, body: { error: '登录浏览器说了看不懂的话' } });
    // The hang reused the first browser and closed it, so the next browse opened a second one; the nonsense closed that.
    expect(calls.filter(call => call.path === 'open')).toHaveLength(2);
    await post(port, '/browse', { session: credential, url: 'https://github.com/', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(calls.filter(call => call.path === 'open')).toHaveLength(3);
  });

  it('closes the login browser when a re-check fails, so the next step opens a new one after the checks (§5.3)', async () => {
    let allowed = true;
    const { calls, port, signer } = await harness(() => allowed);
    const pass = signer.sign(subject());
    expect((await post(port, '/browse', { session: credential, url: 'https://github.com/', steps: [] }, { 'x-aeeis-run-pass': pass })).body).toHaveProperty('result');
    allowed = false;
    const stopped = await post(port, '/browse', { session: credential, url: 'https://github.com/', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(stopped.body).toMatchObject({ error: '不能再用这条凭据了：主人撤回了允许', revoked: true });
    allowed = true;
    await post(port, '/browse', { session: credential, url: 'https://github.com/', steps: [] }, { 'x-aeeis-run-pass': pass });
    expect(calls.filter(call => call.path === 'open')).toHaveLength(2);
  });

  it('passes on a step the Bot may correct, but not once the owner revoked the login mid-browse (§5.2, §5.3)', async () => {
    let allowed = true;
    const { port, signer } = await harness(() => allowed);
    const pass = signer.sign(subject());
    const misfit = await post(port, '/browse', { session: credential, url: 'https://github.com/noform', steps: [{ action: 'sign_in' }] }, { 'x-aeeis-run-pass': pass });
    expect(misfit).toEqual({ status: 200, body: { error: '这个页面上没有登录框', retry: true, url: 'https://github.com/noform', botCheck: '这一页上有人机验证' } });
    allowed = false;
    const revoked = await post(port, '/browse', { session: credential, url: 'https://github.com/noform', steps: [{ action: 'sign_in' }] }, { 'x-aeeis-run-pass': pass });
    expect(revoked.body).toMatchObject({ error: '这个页面上没有登录框', revoked: true });
    expect(revoked.body).not.toHaveProperty('retry');
  });
});

describe('what the login browser sends back (§5.4, §8)', () => {
  // Found trying it live in Chromium: a refused step re-described the page it stayed on, and a failed navigation lost the address.
  it('records a leak on a page once, and reads the page again while a failed navigation settles, keeping the address if it never does', () => {
    const out = py(`
import login_browser
reports = []
login_browser.ask = lambda m: reports.append(m['report']) or {'ok': True}
class Body: pass
class Page:
    url = 'https://site.test/leak'
    broken = 0
    arriving = None
    blank = 0
    def wait_for_load_state(self, *a, **k):
        if self.arriving: self.url, self.arriving = self.arriving, None
    def wait_for_timeout(self, ms):
        if self.blank: self.blank -= 1
    def title(self):
        if self.broken:
            self.broken -= 1
            raise Exception('Page.title: Execution context was destroyed')
        return 'Leak'
    def query_selector(self, s): return Body()
    def inner_text(self, s): return '' if self.blank else 'your password is hunter2-secret'
b = login_browser.LoginBrowser()
b.table.add('Test site', 'hunter2-secret')
b.page = Page()
first = b.view(False)
again = b.view(False)
b.page.url = 'https://site.test/leak?again'
moved = b.view(False)
b.page.broken = 2
settled = b.view(False)
b.page.broken = 10
failed = b.view(False)
b.page.broken = 0
b.page.arriving = 'https://site.test/after'
arrived = b.view(False)
# run_038a9ce8: loaded, but the page draws its text a moment later. It is read once there is some.
b.credential = {'origins': ['https://site.test'], 'blockedPaths': [], 'hasTotp': False}
b.page.blank = 3
drawn = b.view(False)
# A blank page, or one off the credential's sites, is read as it is: no wait.
b.page.url, b.page.blank = 'about:blank', 3
blank = [b.view(False)['text'], b.page.blank]
b.page.url, b.page.blank = 'https://elsewhere.test/', 3
elsewhere = [b.view(False)['text'], b.page.blank]
b.page.url, b.page.blank = 'https://site.test/after', 0
# A page that stays empty is read as empty once the wait is over.
login_browser.EMPTY_PAGE_WAIT_MS = 20
b.page.blank = 10 ** 9
empty = b.view(False)
# Reading keeps to its budget, however long the page stays empty.
login_browser.EMPTY_PAGE_WAIT_MS, login_browser.READ_BUDGET_MS = 10 ** 6, 30
started = __import__('time').monotonic()
b.view(False)
read_seconds = __import__('time').monotonic() - started
login_browser.PROTOCOL_OUT.write(json.dumps({'blank': blank, 'elsewhere': elsewhere, 'readSeconds': read_seconds, 'drawn': drawn['text'], 'empty': empty['text'], 'arrived': arrived['url'], 'reports': [r['action'] for r in reports], 'first': first, 'again': again, 'settled': settled, 'failed': failed}))
`, null);
    expect(out.first.text).toBe('your password is [已隐藏：Test site]');
    expect(out.again.hidden).toBe(1);
    expect(out.reports).toEqual(['leak_redacted', 'leak_redacted', 'leak_redacted']);
    expect(out.settled).toMatchObject({ url: 'https://site.test/leak?again', title: 'Leak' });
    expect(out.settled.viewError).toBeUndefined();
    expect(out.failed.url).toBe('https://site.test/leak?again');
    expect(out.failed.viewError).toContain('Execution context was destroyed');
    // A navigation finishing while the page settles: the address names the page the title and text came from.
    expect(out.arrived).toBe('https://site.test/after');
    expect(out.drawn).toBe('your password is [已隐藏：Test site]');
    expect(out.empty).toBe('');
    expect(out.blank).toEqual(['', 3]);
    expect(out.elsewhere).toEqual(['', 3]);
    expect(out.readSeconds).toBeLessThan(1);
  });
});

describe('a bot check on the page (§5.5)', () => {
  it('names one that shows and is not passed, and leaves passed, hidden and look-alike ones alone', () => {
    const out = py(`
import login_browser, page_text
class Element:
    def __init__(self, src, visible, box): self.src, self.visible, self.box = src, visible, box
    def get_attribute(self, name): return self.src
    def is_visible(self): return self.visible
    def bounding_box(self): return {'x': 0, 'y': 0, 'width': self.box[0], 'height': self.box[1]}
class Frame:
    def __init__(self, url, src=None, visible=True, box=(304, 78)): self.url, self.element = url, Element(src, visible, box)
    def frame_element(self): return self.element
class Page:
    main_frame = 'main'
    def __init__(self, *frames, passed=(), empty=False, clears=None):
        self.frames, self.passed, self.empty, self.clears, self.waited = ['main', *frames], passed, empty, clears, 0
    def evaluate(self, script, name=None): return list(self.passed) if name else self.empty
    def wait_for_timeout(self, ms):
        self.waited += 1
        if self.clears and self.waited >= self.clears: self.frames = ['main']
CF, RC = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/x', 'https://www.google.com/recaptcha/api2/'
check = page_text.bot_check
clears, stays = Page(Frame(CF), clears=2), Page(Frame(CF))
b = login_browser.LoginBrowser()
b.page = stays
without = b.bot_check()
b.credential = {'id': 'cred_x', 'origins': []}
asks = b.bot_check()
b.page = Page()
login_browser.PROTOCOL_OUT.write(json.dumps({
    'shown': [check(Page(Frame(CF))), check(Page(Frame(RC + 'anchor?k=x&size=normal'))), check(Page(Frame(RC + 'bframe?k=x'))),
        check(Page(Frame('https://newassets.hcaptcha.com/c'))), check(Page(Frame('chrome-error://chromewebdata/', RC + 'anchor?k=x'))), check(Page(empty=True)), check(Page(Frame(CF), passed=[False]))],
    'not': [check(Page(Frame(CF), passed=[True])), check(Page(Frame(CF, visible=False))), check(Page(Frame(CF, box=(0, 0)))), check(Page(Frame(RC + 'anchor?k=x&size=invisible'))),
        check(Page(Frame('https://challenges.cloudflare.com.evil.test/'))), check(Page(Frame('https://evil.test/?https://challenges.cloudflare.com/'))), check(object()), check(Page())],
    'cleared': page_text.settled_bot_check(clears), 'stays': page_text.settled_bot_check(stays, 0), 'without': without['botCheck'], 'asks': asks['botCheck'], 'none': b.bot_check()}))
`, null);
    expect(out.shown).toEqual(['Cloudflare', 'reCAPTCHA', 'reCAPTCHA', 'hCaptcha', 'reCAPTCHA', 'Cloudflare', 'Cloudflare']);
    expect(out.not).toEqual(['', '', '', '', '', '', '', '']);
    expect(out.cleared).toBe('');
    expect(out.stays).toBe('Cloudflare');
    // Nobody can be asked before the account exists; after that the Bot is given the call to make.
    expect(out.without).toContain('new_credential');
    expect(out.without).not.toContain('ask_human');
    expect(out.asks).toContain('{"action":"ask_human","kind":"captcha"');
    expect(out.asks).toContain('不要点它');
    expect(out.none).toEqual({});
  });
});

describe('a bot check that cannot be reached (§5.5)', () => {
  it('is named instead of asking a person, until it loads or another page opens', () => {
    const out = py(`
import login_browser, page_text
class Page:
    main_frame, url = 'main', 'https://site.test/'
    def __init__(self): self.frames, self.on_ = ['main'], {}
    def on(self, name, call): self.on_[name] = call
    def evaluate(self, script, name=None): return False
class Request:
    def __init__(self, url, kind='script', failure='net::ERR_TUNNEL_CONNECTION_FAILED', frame='main'): self.url, self.resource_type, self.failure, self.frame = url, kind, failure, frame
    def is_navigation_request(self): return self.resource_type == 'document'
CF = 'https://challenges.cloudflare.com/turnstile/v0/api.js'
def after(*events):
    page = Page()
    refused = page_text.RefusedChecks(page)
    for name, request in events: page.on_[name](request)
    return refused.name()
b = login_browser.LoginBrowser()
b.credential = {'id': 'cred_x', 'origins': ['https://site.test', 'https://site.test:8443'], 'auxiliaryHosts': ['cdn.test']}
b.page = Page()
before = b.bot_check()
b.refused_checks = page_text.RefusedChecks(b.page)
b.page.on_['requestfailed'](Request('https://js.hcaptcha.com/1/api.js'))
login_browser.PROTOCOL_OUT.write(json.dumps({
    'named': [after(('requestfailed', Request(CF))), after(('requestfailed', Request('https://www.google.com/recaptcha/api2/anchor?k=x', 'document', frame='child')))],
    'not': [after(('requestfailed', Request(CF, failure='net::ERR_ABORTED'))), after(('requestfailed', Request(CF, 'image'))), after(('requestfailed', Request('https://challenges.cloudflare.com.evil.test/a.js'))),
        after(('requestfailed', Request(CF)), ('requestfinished', Request(CF))), after(('requestfailed', Request(CF)), ('request', Request('https://site.test/next', 'document')))],
    'kept': after(('requestfailed', Request(CF)), ('request', Request('https://ads.test/', 'document', frame='child'))),
    'before': before, 'note': b.bot_check()['botCheck'], 'hosts': b.credential_hosts()}))
`, null);
    expect(out.named).toEqual(['Cloudflare', 'reCAPTCHA']);
    expect(out.not).toEqual(['', '', '', '', '']);
    expect(out.kept).toBe('Cloudflare');
    expect(out.before).toEqual({});
    expect(out.note).toContain('hCaptcha');
    expect(out.note).toContain('不要调用 ask_human');
    // Every saved login reaches Cloudflare's check, and no other host is added.
    expect(out.hosts).toEqual([['cdn.test', 'challenges.cloudflare.com', 'site.test'], ['site.test:8443']]);
  });

  it('says at once that a new login browser has no page open, instead of waiting for a selector on it', () => {
    const out = py(`
import login_browser
class Page:
    url = 'about:blank'
    def click(self, selector): raise AssertionError('clicked')
b = login_browser.LoginBrowser()
b.page = Page()
b.recheck = lambda: None
b.made = lambda: {}
b.view = lambda screenshot: {}
b.bot_check = lambda: {}
class PlaywrightError(Exception): pass
b.blocked, b.password_typed = {}, False
steps = [{'action': 'click', 'selector': '#go'}]
login_browser.PROTOCOL_OUT.write(json.dumps(b._browse({'steps': steps}, steps, None, {}, None, PlaywrightError)))
`, null);
    expect(out).toMatchObject({ retry: true });
    expect(out.error).toContain('带上 url');
  });
});

describe('a selector that steps into a frame', () => {
  it('is judged by the site of that frame: no password goes to another site inside the credential\'s own page', () => {
    const out = py(`
import login_browser
asked, typed = [], []
login_browser.ask = lambda m: asked.append(m['need']) or {'value': 'secret'}
class Frame:
    def __init__(self, url): self.url = url
class Box:
    def __init__(self, frame): self.frame = frame
    def evaluate(self, script): return {'tag': 'INPUT', 'type': 'password', 'autocomplete': '', 'editable': True}
    def is_visible(self): return True
    def owner_frame(self): return self.frame
    def fill(self, value): typed.append(self.frame.url)
class Page:
    url = 'https://site.test/login'
    def __init__(self, inside): self.inside = inside
    @property
    def main_frame(self): return self
    @property
    def frames(self): return [self]
    def query_selector(self, s): return Box(Frame(self.inside))
class Context:
    def cookies(self): return []
def fill(inside):
    del asked[:]
    b = login_browser.LoginBrowser()
    b.page, b.context = Page(inside), Context()
    b.credential = {'origins': ['https://site.test'], 'blockedPaths': [], 'hasTotp': False}
    try: return [b.fill('password', 'iframe >> internal:control=enter-frame >> #pw'), asked[:]]
    except login_browser.Refused as error: return ['refused', asked[:]]
login_browser.PROTOCOL_OUT.write(json.dumps({'other': fill('https://evil.test/box'), 'own': fill('https://site.test/box'), 'typed': typed}))
`, null);
    expect(out).toEqual({ other: ['refused', ['report']], own: ['password', ['fill']], typed: ['https://site.test/box'] });
  });
});

describe('open pop-ups come first in the text of a long page', () => {
  it('keeps a pop-up at the end of a long page, gives it at most half, and leaves pages without one alone', () => {
    const out = py(`
import login_browser
from page_text import compose, split_dialogs
class Page:
    def __init__(self, answer): self.answer = answer
    def evaluate(self, script):
        if isinstance(self.answer, Exception): raise self.answer
        return self.answer
def text(answer, body, limit=4000): return compose(*split_dialogs(Page(answer), body), limit)
long = 'x' * 9000
login_browser.PROTOCOL_OUT.write(json.dumps({
    'login': text(['Log in or create an account'], long + 'Log in or create an account'),
    'short': text(['Log in'], 'Home Log in'),
    'alone': text(['Log in'], 'Log in'),
    'banner': text(['c' * 9000], 'home ' * 1000 + 'c' * 9000),
    'longOnShort': text(['c' * 3000], 'home' + 'c' * 3000),
    'none': text([], long), 'odd': text(None, long), 'gone': text(Exception('Execution context was destroyed'), 'body')}))
`, null);
    expect(out.login).toMatch(/^\[页面上打开着的弹窗\]\nLog in or create an account\n\[弹窗后面的页面\]\nx+$/);
    expect(out.login).toHaveLength(4000);
    expect(out.short).toBe('[页面上打开着的弹窗]\nLog in\n[弹窗后面的页面]\nHome ');
    expect(out.alone).toBe('[页面上打开着的弹窗]\nLog in');
    // A long cookie banner does not push the page out.
    expect(out.banner).toHaveLength(4000);
    expect(out.banner.split('[弹窗后面的页面]\n')[1].length).toBeGreaterThan(1900);
    expect(out.longOnShort).toContain('c'.repeat(3000));
    expect(out.none).toBe('x'.repeat(4000));
    expect(out.odd).toBe('x'.repeat(4000));
    expect(out.gone).toBe('body');
  });

  it('hides a value in a pop-up before the cut, so no half of it gets out, and counts it once', () => {
    const out = py(`
import login_browser
reports = []
login_browser.ask = lambda m: reports.append(m['report']) or {'ok': True}
secret = 'hunter2-secret-value'
class Page:
    url = 'https://site.test/'
    dialog = ''
    def wait_for_load_state(self, *a, **k): pass
    def wait_for_timeout(self, ms): pass
    def title(self): return 'Site'
    def query_selector(self, s): return object()
    def inner_text(self, s): return 'page ' * 2000 + self.dialog
    def evaluate(self, script): return [self.dialog]
b = login_browser.LoginBrowser()
b.table.add('Test site', secret)
b.page = Page()
views = []
# The value starts just before the place where the pop-up's half ends, at every offset.
for before in range(1950, 2000):
    b.page.dialog = 'd' * before + secret + 'd' * 3000
    views.append(b.view(False))
login_browser.PROTOCOL_OUT.write(json.dumps({'leaks': sum('hunter2' in v['text'] for v in views), 'hidden': sorted({v['hidden'] for v in views}), 'long': max(len(v['text']) for v in views)}))
`, null);
    expect(out).toEqual({ leaks: 0, hidden: [1], long: 4000 });
  });
});

describe('the login browser says which failed steps the Bot may correct (§5.2)', () => {
  it('marks a page with no login form, a missing box and a browser error for retry, never a refusal from the vault, nor anything after a password went in', () => {
    const out = py(`
import login_browser
login_browser.EMPTY_PAGE_WAIT_MS = 0  # these fake pages have no body to draw
class PlaywrightError(Exception): pass
checks = []
def ask(m):
    if m['need'] == 'check': return checks.pop(0) if checks else {'ok': True}
    if m['need'] == 'fill': return {'value': 'not-a-real-secret'}
    return {'ok': True}
login_browser.ask = ask
class Box:
    def evaluate(self, script): return {'tag': 'INPUT', 'type': 'password', 'editable': True}
    def owner_frame(self): return b.page
    def is_visible(self): return True
    def fill(self, value): pass
class Page:
    url = 'https://site.test/'
    def query_selector_all(self, s): return []
    def query_selector(self, s): return Box() if s == '#real-pw' else None
    def wait_for_load_state(self, *a, **k): pass
    def wait_for_timeout(self, ms): pass
    def title(self): return 'Home'
    def inner_text(self, s): return 'Welcome'
    def click(self, s): raise PlaywrightError('Timeout 30000ms exceeded waiting for ' + s)
    @property
    def main_frame(self): return self
    @property
    def frames(self): return [self]
b = login_browser.LoginBrowser()
b.page = Page()
b.credential = {'origins': ['https://site.test'], 'blockedPaths': [], 'hasTotp': False}
b.restored = False
class Context:
    def cookies(self): return []
b.context = Context()
def run(steps):
    b.blocked = {}
    b.password_typed = False
    return b._browse({'steps': steps}, steps, None, {}, None, PlaywrightError)
no_form = run([{'action': 'sign_in'}])
no_box = run([{'action': 'fill_credential', 'field': 'password', 'selector': '#pw'}])
error = run([{'action': 'click', 'selector': '#login'}])
unknown = run([{'action': 'dance'}])
checks.append({'ok': False, 'reason': 'revoked'})
revoked = run([{'action': 'sign_in'}])
after_password = run([{'action': 'fill_credential', 'field': 'password', 'selector': '#real-pw'}, {'action': 'click', 'selector': '#login'}])
missing_after_password = run([{'action': 'fill_credential', 'field': 'password', 'selector': '#real-pw'}, {'action': 'fill_credential', 'field': 'totp', 'selector': '#code'}])
login_browser.PROTOCOL_OUT.write(json.dumps({k: {'error': v['error'], 'retry': v.get('retry')} for k, v in
    {'no_form': no_form, 'no_box': no_box, 'error': error, 'unknown': unknown, 'revoked': revoked,
     'after_password': after_password, 'missing_after_password': missing_after_password}.items()}))
`, null);
    expect(out.no_form).toEqual({ error: expect.stringContaining('先打开网站的登录页'), retry: true });
    expect(out.no_box).toEqual({ error: '找不到输入框：#pw', retry: true });
    expect(out.error).toEqual({ error: expect.stringContaining('浏览器这一步没做成：Timeout'), retry: true });
    expect(out.unknown.retry).toBe(true);
    expect(out.revoked).toEqual({ error: '不能再用这条凭据了：revoked', retry: null });
    // Once a password was typed, another try would type it again: those failures end the step for good.
    expect(out.after_password).toEqual({ error: expect.stringContaining('浏览器这一步没做成：Timeout'), retry: null });
    expect(out.missing_after_password).toEqual({ error: '找不到输入框：#code', retry: null });
  });
});

describe('a person doing one step on the site (§5.5)', () => {
  it('keeps the person on the page when a link goes to a site out of reach, goes back from an error page, and says where it was', () => {
    const out = py(`
import login_browser
class Page:
    url, main_frame, went = 'https://site.test/join', 'main', []
    def go_back(self, **k): self.went.append('back')
    def goto(self, url, **k): self.went.append(url); self.url = url
class Request:
    method, failure = 'GET', None
    def __init__(self, url, page=True, frame='main', failure=None): self.url, self.page, self.frame, self.failure = url, page, frame, failure
    def is_navigation_request(self): return self.page
class Route:
    def __init__(self, request): self.request, self.did = request, None
    def abort(self, why): self.did = why
    def continue_(self): self.did = 'continue'
login_browser.ask = lambda m: {'ok': True}
b = login_browser.LoginBrowser()
b.page, b.human_from = Page(), 'https://site.test/join'
b.credential = {'origins': ['https://site.test'], 'blockedPaths': ['/settings/tokens'], 'hasTotp': False}
b.reachable = ['site.test', '*.help.test']
def route(url, **k):
    b.unopened, r = None, Route(Request(url, **k))
    b._route(r)
    return [r.did, b.unopened and b.unopened['host']]
bot = [route('https://other.test/'), route('https://site.test/settings/tokens')]
b.with_person = True
person = [route('https://other.test/'), route('https://site.test/settings/tokens'), route('https://site.test/next'), route('https://a.help.test/'), route('https://help.test/'),
    route('https://other.test/x.png', page=False), route('https://other.test/', frame='child')]
def failed(url, failure):
    b.unopened = None
    b._page_failed(Request(url, failure=failure))
    return b.unopened and [b.unopened['host'], b.unopened['refused']]
fails = [failed('https://other.test/o', 'net::ERR_TUNNEL_CONNECTION_FAILED'), failed('https://site.test/', 'net::ERR_CONNECTION_RESET'), failed('https://other.test/', 'net::ERR_ABORTED')]
b.unopened = {'host': 'other.test', 'refused': True, 'at': 0}
route_kept = b.unopened
b.page.go_back = lambda **k: (b.page.went.append('back'), b._route(Route(Request('https://site.test/join'))))
b.page.url = 'chrome-error://chromewebdata/'
b.return_from_error()
kept = b.unopened is route_kept
b._route(Route(Request('https://site.test/next')))
cleared = b.unopened is None
b.page.url = 'chrome-error://chromewebdata/'
b.return_from_error()
login_browser.PROTOCOL_OUT.write(json.dumps({'bot': bot, 'person': person, 'fails': fails, 'kept': kept, 'cleared': cleared, 'went': b.page.went}))
`, null);
    // The Bot's own browsing fails as before: it learns from the error.
    expect(out.bot).toEqual([['continue', null], ['blockedbyclient', null]]);
    expect(out.person).toEqual([['aborted', 'other.test'], ['aborted', 'site.test'], ['continue', null], ['continue', null], ['aborted', 'help.test'], ['continue', null], ['continue', null]]);
    expect(out.fails).toEqual([['other.test', true], ['site.test', false], null]);
    // Going back keeps saying why; opening another page ends it.
    expect(out).toMatchObject({ kept: true, cleared: true });
    // Back first, then the page they were asked to help on; a site that stays down is not tried on every picture.
    expect(out.went).toEqual(['back', 'https://site.test/join']);
  });

  it('says a code box is still open, by its name, as a row of digits, or by the words of the form around it', () => {
    const out = py(`
import login_browser
class Box:
    def __init__(self, around='', visible=True): self.around, self.visible = around, visible
    def is_visible(self): return self.visible
    def evaluate(self, script): return self.around
def open_(named=(), digits=(), plain=()):
    b = login_browser.LoginBrowser()
    class Page:
        def query_selector_all(self, s): return list({login_browser.CODE_BOXES: named, login_browser.DIGIT_BOXES: digits, login_browser.PLAIN_BOXES: plain}[s])
    b.page = Page()
    return b.code_box_open()
gone = login_browser.LoginBrowser()
login_browser.PROTOCOL_OUT.write(json.dumps([open_([Box()]), open_([Box(visible=False)]), open_((), [Box()] * 6), open_((), [Box()] * 2),
    open_(plain=[Box('Enter the code we sent')]), open_(plain=[Box('请输入邮箱验证码')]), open_(plain=[Box('Search our catalogue')]), open_(plain=[Box('Enter the code we sent', False)]), gone.code_box_open()]))
`, null);
    expect(out).toEqual([true, false, true, false, true, true, false, false, false]);
  });

  it('asks for a person only in a call of its own, without touching the page, and relays painted frames and checked input', () => {
    const out = py(`
import login_browser
login_browser.EMPTY_PAGE_WAIT_MS = 0
class PlaywrightError(Exception): pass
login_browser.ask = lambda m: {'ok': True}
class Mouse:
    def __init__(self): self.done = []
    def click(self, x, y): self.done.append(['click', x, y])
    def wheel(self, dx, dy): self.done.append(['wheel', dy])
class Keyboard:
    def __init__(self, mouse): self.mouse = mouse
    def press(self, key): self.mouse.done.append(['press', key])
    def type(self, text): self.mouse.done.append(['type', text])
class Page:
    url = 'https://site.test/verify'
    viewport_size = {'width': 1280, 'height': 800}
    def __init__(self): self.mouse = Mouse(); self.keyboard = Keyboard(self.mouse); self.painted = []; self.clicked = []
    def query_selector_all(self, s): return []
    def query_selector(self, s): return None
    def wait_for_load_state(self, *a, **k): pass
    def wait_for_timeout(self, ms): pass
    def title(self): return 'Verify'
    def inner_text(self, s): return 'Enter the code'
    def click(self, s): self.clicked.append(s)
    def evaluate(self, script, arg=None):
        if arg is not None: self.painted.append(len(arg))
        return []
    def screenshot(self, **k): return b'JPEG' if k.get('type') == 'jpeg' else b'PNG'
    @property
    def main_frame(self): return self
    @property
    def frames(self): return [self]
b = login_browser.LoginBrowser()
b.page = Page()
b.credential = {'origins': ['https://site.test'], 'blockedPaths': [], 'hasTotp': False}
b.restored = False
class Context:
    def cookies(self): return [{'name': 'x', 'value': '1', 'domain': 'site.test'}]
b.context = Context()
def run(steps):
    b.blocked = {}
    b.password_typed = False
    return b._browse({'steps': steps}, steps, None, {}, None, PlaywrightError)
mixed = run([{'action': 'click', 'selector': '#a'}, {'action': 'ask_human', 'kind': 'sms', 'reason': 'x'}])
b.page.url = 'about:blank'
blank = run([{'action': 'ask_human', 'kind': 'sms', 'reason': ''}])
# A host the login signs in through (single sign-on, say) is a place to ask a person; another site is not.
b.credential = {**b.credential, 'auxiliaryHosts': ['sso.example.test']}
b.page.url = 'https://sso.example.test/verify'
helper = run([{'action': 'ask_human', 'kind': 'sms', 'reason': ''}])
b.page.url = 'https://elsewhere.test/'
elsewhere = run([{'action': 'ask_human', 'kind': 'sms', 'reason': ''}])
b.page.url = 'https://site.test/verify'
asked = run([{'action': 'ask_human', 'kind': 'teleport', 'reason': '  请输入   短信验证码 ' + 'x' * 200}])
frame = b.human('frame', {})
events = [{'type': 'click', 'x': 10, 'y': 20}, {'type': 'click', 'x': 99999, 'y': 1}, {'type': 'key', 'key': 'Enter'}, {'type': 'key', 'key': 'Control+W'},
    {'type': 'text', 'text': '123456'}, {'type': 'scroll', 'dy': 99999}, {'type': 'navigate', 'url': 'https://evil.test'}, 'nonsense']
applied = b.human('input', {'events': events})
# A restored login the site asks to confirm again: what the person confirmed is still kept.
saved_from = []
b.signed_in = True
b.save_if_logged_in = lambda start: saved_from.append(start) or True
finished = b.human('finish', {})
# A restored login that turns out expired: the person is still asked, not a sign-in put in front of it.
b.signed_in, b.restored = False, True
b.password_box = lambda: object()
expired = run([{'action': 'ask_human', 'kind': 'captcha', 'reason': ''}])
login_browser.PROTOCOL_OUT.write(json.dumps({'blank': blank, 'helper': helper.get('result', helper).get('askHuman'), 'elsewhere': elsewhere, 'mixed': mixed, 'asked': asked['result']['askHuman'], 'clicked': b.page.clicked, 'from': b.human_from,
    'frame': frame, 'applied': applied, 'done': b.page.mouse.done, 'painted': b.page.painted, 'finished': finished, 'savedFrom': saved_from,
    'expired': {k: expired.get('result', {}).get(k) for k in ('askHuman', 'sessionExpired')} if 'result' in expired else expired}))
`, null);
    expect(out.mixed).toMatchObject({ error: expect.stringContaining('ask_human 要单独一次调用'), retry: true });
    // A blank page gives the person nothing to do: the Bot opens the site first.
    expect(out.blank).toMatchObject({ error: expect.stringContaining('先打开这个登录的网站'), retry: true });
    expect(out.helper).toEqual({ kind: 'sms', reason: '' });
    expect(out.elsewhere).toMatchObject({ error: expect.stringContaining('先打开这个登录的网站'), retry: true });
    // Nothing on the page moved, and the kind and reason are what the card may show: a known kind, 80 characters at most.
    expect(out.clicked).toEqual([]);
    expect(out.asked.kind).toBe('other');
    expect(out.asked.reason).toBe(`请输入 短信验证码 ${'x'.repeat(70)}`);
    expect(out.from).toBe('https://site.test/verify');
    expect(out.frame).toEqual({ result: { frame: Buffer.from('JPEG').toString('base64'), url: 'https://site.test/verify', width: 1280, height: 800 } });
    expect(out.painted.length).toBeGreaterThan(0);
    // Off-screen clicks, keys outside the list and anything that is not a click, key, text or scroll are dropped.
    expect(out.applied).toEqual({ result: { applied: 4 } });
    expect(out.done).toEqual([['click', 10, 20], ['press', 'Enter'], ['type', '123456'], ['wheel', 2000]]);
    expect(out.finished).toEqual({ result: { signedIn: true } });
    expect(out.savedFrom).toEqual(['https://site.test/verify']);
    expect(out.expired).toEqual({ askHuman: { kind: 'captcha', reason: '' }, sessionExpired: true });
  });
});

describe('a Bot signing up in the login browser (§5.6)', () => {
  it('types a password it never sees into password boxes on the page\'s own https site, and says when the account works', () => {
    const out = py(`
import login_browser
login_browser.EMPTY_PAGE_WAIT_MS = 0
login_browser.SETTLE_MS = 0
class PlaywrightError(Exception): pass
asked = []
NEW = {'id': 'cred_' + '5' * 32, 'label': 'Example', 'origins': ['https://signup.example.com'], 'auxiliaryHosts': [], 'blockedPaths': [], 'hasTotp': False, 'version': 1}
def ask(m):
    asked.append({k: v for k, v in m.items() if k != 'session'})
    need = m['need']
    if need == 'new_credential': return {'credential': NEW, 'redact': [{'label': 'Example', 'value': 'Gen3rated-Pw'}], 'weakPassword': True}
    if need == 'fill': return {'value': 'Gen3rated-Pw'}
    if need == 'signed_up': return {'ok': True, 'credential': {**NEW, 'origins': NEW['origins'] + ['https://app.example.com'], 'auxiliaryHosts': ['static.example.com']}}
    return {'ok': True}
login_browser.ask = ask
class Handle:
    def __init__(self, kind): self.kind = kind; self.value = None
    def evaluate(self, script): return {'tag': 'input', 'type': self.kind, 'editable': True}
    def owner_frame(self): return self.owner
    def is_visible(self): return True
    def fill(self, value): self.value = value
    def bounding_box(self): return None
class Page:
    def __init__(self, url): self.url = url; self.boxes = {'#password': Handle('password'), '#password2': Handle('password'), '#email': Handle('email')}; self.typed = {}
    def query_selector_all(self, s): return [h for h in self.boxes.values() if h.kind == 'password'] if s == 'input[type=password]' else []
    def query_selector(self, s):
        box = self.boxes.get(s)
        if box: box.owner = self
        return box
    def wait_for_load_state(self, *a, **k): pass
    def wait_for_timeout(self, ms): pass
    def wait_for_selector(self, *a, **k): pass
    def title(self): return 'Join'
    def inner_text(self, s): return 'Welcome'
    def fill(self, s, text): self.typed[s] = text
    def click(self, s):
        if s == '#missing': raise PlaywrightError('Timeout: #missing')
        if s == '#submit':
            self.url = self.after
            self.boxes = {}
            context.jar = context.jar + self.cookies
    def evaluate(self, script, arg=None): return []
    def screenshot(self, **k): return b'PNG'
    @property
    def main_frame(self): return self
    @property
    def frames(self): return [self]
class Context:
    jar = [{'name': '_ga', 'value': '1', 'domain': '.example.com'}]
    def cookies(self): return list(self.jar)
    def storage_state(self): return {'cookies': list(self.jar), 'origins': []}
context = Context()
def fresh(url, after, cookies):
    b = login_browser.LoginBrowser()
    b.page = Page(url); b.page.after = after; b.page.cookies = cookies
    b.context = context; context.jar = [{'name': '_ga', 'value': '1', 'domain': '.example.com'}]
    b.sign_up = {'from': None, 'hosts': {'signup.example.com', 'static.example.com'}}; b.opened_to_sign_up = True
    return b
def run(b, steps):
    b.blocked = {}; b.password_typed = False
    return b._browse({'steps': steps, 'screenshot': False}, steps, None, {}, None, PlaywrightError)
STEP = {'action': 'new_credential', 'label': 'Example', 'username': 'bot-demo@example.org', 'selector': '#password', 'confirmSelector': '#password2', 'rules': {'maxLength': 12}}
SIGN_UP = [{'action': 'type', 'selector': '#email', 'text': 'bot-demo@example.org'}, STEP, {'action': 'click', 'selector': '#submit'}]

b = fresh('https://signup.example.com/join', 'https://app.example.com/welcome', [{'name': 'sid', 'value': 'abc', 'domain': '.example.com'}])
worked = run(b, SIGN_UP)
worked_state = {'credential': b.credential['origins'], 'signUp': b.sign_up, 'typed': [b.page.boxes.get('#password')], 'asked': asked[:]}
del asked[:]
# The cookie belongs to the page it landed on alone, a sibling of the sign-up page's host: that is a login too.
b = fresh('https://signup.example.com/join', 'https://app.example.com/welcome', [{'name': 'sid', 'value': 'abc', 'domain': 'app.example.com'}])
sibling = run(b, SIGN_UP)
# A cookie of neither (a tracker's) is not.
b = fresh('https://signup.example.com/join', 'https://app.example.com/welcome', [{'name': 'sid', 'value': 'abc', 'domain': 'tracker.test'}])
tracked = run(b, SIGN_UP)
# A first visit to another host sets cookies for anyone. A page that waits for a confirmation is not a login whatever it
# sets, and cookies any visitor gets prove nothing; a signed-in page with a 「verify your email」 banner is one.
SESSION = {'name': 'PHPSESSID', 'value': 'anon', 'domain': 'www.example.com'}
CSRF = {'name': 'csrftoken', 'value': 'x', 'domain': 'www.example.com'}
def landed(path, cookies, title='Home', body='Welcome', headings=(), code_boxes=0, digit_boxes=0):
    b = fresh('https://signup.example.com/join', 'https://www.example.com' + path, cookies)
    class Heading:
        def __init__(self, text): self.text = text
        def is_visible(self): return True
        def inner_text(self): return self.text
    find = b.page.query_selector_all
    b.page.title = lambda: title
    b.page.inner_text = lambda s: body
    found = {login_browser.CODE_BOXES: code_boxes, login_browser.DIGIT_BOXES: digit_boxes}
    b.page.query_selector_all = lambda s: [Heading(h) for h in headings] if s.startswith('h1') else [Handle('text')] * found[s] if s in found else find(s)
    out = run(b, SIGN_UP)
    return out['result']['signedUp']
long = 'Projects and settings. ' * 40
confirming = {
    'address': landed('/check-your-email', [SESSION, CSRF]),
    'title': landed('/next', [SESSION], title='Verify your email'),
    'heading': landed('/next', [SESSION], body=long, headings=['请查收邮件']),
    'words': landed('/next', [SESSION], body='We sent you a link. Open it to finish.'),
    'chinese': landed('/next', [SESSION], body='验证码已发送到你的邮箱'),
    'codeBox': landed('/next', [SESSION], body='Código', code_boxes=1),
    'sixBoxes': landed('/next', [SESSION], body='Código', digit_boxes=6),
    'ownHost': run(fresh('https://signup.example.com/join', 'https://signup.example.com/signup/verify', [{'name': 'sid', 'value': 'new', 'domain': 'signup.example.com'}]), SIGN_UP)['result']['signedUp'],
    'ownCsrf': run(fresh('https://signup.example.com/join', 'https://signup.example.com/register/success', [{'name': n, 'value': 'new', 'domain': 'signup.example.com'} for n in ('XSRF-TOKEN', 'locale')]), SIGN_UP)['result']['signedUp'],
    'ownSession': run(fresh('https://signup.example.com/join', 'https://signup.example.com/home', [{'name': n, 'value': 'new', 'domain': 'signup.example.com'} for n in ('XSRF-TOKEN', 'sid')]), SIGN_UP)['result']['signedUp'],
    'namedLikeASetting': landed('/home', [{'name': 'langfuse_session', 'value': 'v', 'domain': 'www.example.com'}]),
    'csrfOnly': landed('/home', [CSRF]),
    'banner': landed('/home', [SESSION], body=long + 'Please verify your email.', headings=['Projects']),
    'home': landed('/home', [SESSION, CSRF]),
}
# The first browser closed before the sign-up was recognised. A new one, opened for the account still signing up, looks
# only once it has signed in: opening a page that sets a cookie proves nothing.
def reopened():
    b = fresh('https://signup.example.com/join', 'https://signup.example.com/home', [{'name': 'sid', 'value': 'abc', 'domain': 'signup.example.com'}])
    b.credential = dict(NEW)
    return b
del asked[:]
b = reopened(); b.auto_sign_in_tried = True
looked = run(b, [{'action': 'click', 'selector': '#submit'}])
looked_asked = [m['need'] for m in asked]
del asked[:]
b = reopened(); b.auto_sign_in_tried = True
resumed = run(b, [{'action': 'fill_credential', 'field': 'password', 'selector': '#password'}, {'action': 'click', 'selector': '#submit'}])
resumed_asked = [m['need'] for m in asked]
# By itself: only the browser the sign-up began in holds back from signing in unasked.
tried = []
for held in (True, False):
    b = reopened(); b.auto_sign_in_held = held
    b.sign_in = lambda held=held: tried.append(held)
    run(b, [])
del asked[:]
# A 「请查收邮件」 page: off the form, but no cookie of the site's own changed. Not yet; looked at again next call.
b = fresh('https://signup.example.com/join', 'https://signup.example.com/check-email', [])
pending = run(b, SIGN_UP)
pending_asked = [m['need'] for m in asked]
again = run(b, [STEP])
del asked[:]
# A step after the password fails: the account exists, so the answer still names it, and nothing may be retried.
b = fresh('https://signup.example.com/join', '', [])
failed = run(b, [STEP, {'action': 'click', 'selector': '#missing'}])
del asked[:]
# Refused before anything is made: not a sign-up browser, not https, no box, not a password box, no username.
plain = login_browser.LoginBrowser(); plain.page = Page('https://signup.example.com/join'); plain.context = context; plain.credential = dict(NEW)
plain_out = run(plain, [STEP])
b = fresh('http://signup.example.com/join', '', [])
http = run(b, [STEP])
b = fresh('https://signup.example.com/join', '', [])
nobox = run(b, [{**STEP, 'selector': '#nope'}])
wrongbox = run(b, [{**STEP, 'selector': '#email', 'confirmSelector': None}])
nameless = run(b, [{**STEP, 'username': ' '}])
fill_first = run(b, [{'action': 'fill_credential', 'field': 'password', 'selector': '#password'}])
human_first = run(b, [{'action': 'ask_human', 'kind': 'email', 'reason': ''}])
refused_needs = [m['need'] for m in asked if m['need'] != 'check']
login_browser.PROTOCOL_OUT.write(json.dumps({'confirming': confirming, 'sibling': sibling, 'tracked': tracked, 'looked': looked, 'lookedAsked': looked_asked, 'resumed': resumed, 'resumedAsked': resumed_asked, 'tried': tried, 'worked': worked, 'workedState': {**worked_state, 'typed': None}, 'pending': pending, 'pendingAsked': pending_asked, 'again': again,
    'failed': failed, 'plain': plain_out, 'http': http, 'nobox': nobox, 'wrongbox': wrongbox, 'nameless': nameless, 'fillFirst': fill_first, 'humanFirst': human_first, 'refusedNeeds': refused_needs}))
`, null);
    expect(out.worked.result).toMatchObject({ credentialId: `cred_${'5'.repeat(32)}`, weakPassword: true, signedUp: true, signedIn: true });
    expect(out.worked.result.signingUp).toBeUndefined();
    expect(JSON.stringify(out.worked)).not.toContain('Gen3rated');
    const needs = out.workedState.asked.map((m: any) => m.need);
    expect(needs.filter((need: string) => need !== 'check' && need !== 'report')).toEqual(['new_credential', 'fill', 'fill', 'signed_up', 'save']);
    expect(out.workedState.asked.find((m: any) => m.need === 'new_credential')).toEqual({ need: 'new_credential', label: 'Example', username: 'bot-demo@example.org', origin: 'https://signup.example.com/join', rules: { maxLength: 12 } });
    expect(out.workedState.asked.find((m: any) => m.need === 'signed_up')).toEqual({ need: 'signed_up', origin: 'https://app.example.com/welcome', hosts: ['signup.example.com', 'static.example.com'] });
    // From now on the browser is the account's, with the sites the API settled on.
    expect(out.workedState.credential).toEqual(['https://signup.example.com', 'https://app.example.com']);
    expect(out.workedState.signUp).toBeNull();

    expect(out.sibling.result).toMatchObject({ signedUp: true, signedIn: true });
    expect(out.confirming).toEqual({ address: false, title: false, heading: false, words: false, chinese: false, codeBox: false, sixBoxes: false, ownHost: false, ownCsrf: false, ownSession: true, namedLikeASetting: true, csrfOnly: false, banner: true, home: true });
    expect(out.tracked.result).toMatchObject({ signedUp: false, signingUp: true });
    expect(out.looked.result).toMatchObject({ signedIn: false, signingUp: true });
    expect(out.looked.result.signedUp).toBeUndefined();
    expect(out.lookedAsked).not.toContain('signed_up');
    expect(out.resumed.result).toMatchObject({ signedUp: true, signedIn: true });
    expect(out.resumedAsked).toContain('signed_up');
    expect(out.tried).toEqual([false]);

    expect(out.pending.result).toMatchObject({ credentialId: `cred_${'5'.repeat(32)}`, signedUp: false, signingUp: true });
    expect(out.pendingAsked).not.toContain('signed_up');
    // A second account in the same browser is refused; the Bot opens session "new" again for that.
    expect(out.again).toMatchObject({ error: expect.stringContaining('只能在 session "new" 里用一次'), credentialId: `cred_${'5'.repeat(32)}`, retry: true });

    expect(out.failed).toMatchObject({ error: expect.stringContaining('浏览器这一步没做成'), credentialId: `cred_${'5'.repeat(32)}`, signingUp: true });
    expect(out.failed.retry).toBeUndefined();

    expect(out.plain).toMatchObject({ error: expect.stringContaining('只能在 session "new" 里用一次') });
    expect(out.plain.credentialId).toBeUndefined();
    expect(out.http).toMatchObject({ error: expect.stringContaining('https 网站'), retry: true });
    expect(out.nobox).toMatchObject({ error: expect.stringContaining('找不到输入框'), retry: true });
    expect(out.wrongbox).toMatchObject({ error: expect.stringContaining('密码只能填进密码框'), retry: true });
    expect(out.nameless).toMatchObject({ error: expect.stringContaining('要写 label、username'), retry: true });
    expect(out.fillFirst).toMatchObject({ error: expect.stringContaining('还没有账号'), retry: true });
    expect(out.humanFirst).toMatchObject({ error: expect.stringContaining('还没有账号'), retry: true });
    expect(out.refusedNeeds).toEqual([]);
  });
});

describe('what a finished sign-up looks like (§5.6)', () => {
  const judge = (kind: string, values: string[]) => {
    const found = py(`import login_browser as lb
v = json.load(sys.stdin)
test = {'words': lambda t: bool(lb.CONFIRM_WORDS.search(t)), 'path': lambda t: bool(lb.CONFIRM_PATH.search(t)), 'cookie': lb.anonymous_cookie}[v['kind']]
print(json.dumps([test(t) for t in v['values']]), file=lb.PROTOCOL_OUT)`, { kind, values }) as boolean[];
    return values.filter((_, index) => found[index]);
  };

  it('knows the usual words of a page waiting for a confirmation, and leaves signed-in pages alone', () => {
    const waiting = ['Check your email', "We've sent a confirmation email to a@b.co", 'Verify email', 'Verify your email address', 'Enter the code we sent to a@b.co', 'A confirmation email has been sent to a@b.co',
      'An email has been sent to you', 'Enter confirmation code', 'Enter the 6-digit code', 'Please confirm your registration', 'Confirm email address', 'Verify your phone number', 'We emailed a link to a@b.co',
      'We sent a 6-digit code to a@b.co', 'Please verify your account', '请到邮箱查收', '请输入验证码', '我们已向 a@b.co 发送了一封邮件', '请前往邮箱完成验证', '激活邮件已发送', '请查收验证邮件', '邮箱验证', '验证手机号'];
    expect(judge('words', waiting)).toEqual(waiting);
    expect(judge('words', ['Your email is verified', 'Welcome to Acme', 'Account settings', '查看邮件', 'Account confirmed', 'Enter promo code', 'Enter your invite code', 'Enter ZIP code', 'Enter your postal code', 'Enter country code', 'Your message was sent', 'We sent an invite to Bob', 'Check account balance', 'Confirm account deletion', '绑定到邮箱', '邮箱验证成功', '验证邮箱成功', '邮箱已验证', '项目 设置 退出登录'])).toEqual([]);
  });

  it('knows the usual addresses of one', () => {
    const waiting = ['/verify-email', '/email/verify', '/signup/verify', '/verify', '/confirm', '/users/confirmation', '/account_verifications', '/check-inbox'];
    expect(judge('path', waiting)).toEqual(waiting);
    expect(judge('path', ['/', '/home', '/dashboard', '/settings/account', '/confirmed', '/inbox', '/verified-users', '/apps/verify/dashboard'])).toEqual([]);
  });

  it('ignores cookies any visitor gets by whole parts of their name, never a login\'s', () => {
    const anyone = ['csrftoken', 'XSRF-TOKEN', '__Host-next-auth.csrf-token', 'anonymous_id', 'visitorId', 'anon_session', 'cookieconsent_status', 'locale', 'ui-theme', 'device_id'];
    expect(judge('cookie', anyone)).toEqual(anyone);
    expect(judge('cookie', ['langfuse_session', 'canonical_sid', 'device_session', '__Secure-next-auth.session-token', 'sid', 'JSESSIONID', 'themeforest_session', 'remember_device', 'PHPSESSID'])).toEqual([]);
  });
});

describe('opening a saved login signs in (§5.2)', () => {
  // run_908aa7db opened cn.toolkit.fun's home page with its saved login, saw 登录 / 注册 and took that for signed in.
  it('signs in by itself on the site, clicking its own plain login link and nothing else, and says whether it worked', () => {
    const out = py(`
import login_browser
class PlaywrightError(Exception): pass
fills = []
def ask(m):
    if m['need'] == 'fill':
        fills.append(m['field'])
        return {'value': 'not-a-real-secret'}
    return {'ok': True}
login_browser.ask = ask
class Box:
    def __init__(self, kind, page=None): self.kind, self.page = kind, page
    def evaluate(self, script): return {'tag': 'INPUT', 'type': self.kind, 'editable': True}
    def owner_frame(self): return self.owner
    def evaluate_handle(self, script): return self
    def as_element(self): return self.page if self.page and getattr(self.page, 'dialog', False) else None
    def is_visible(self): return True
    def fill(self, value): pass
class Link:
    def __init__(self, page, text, href, to, at=None): self.page, self.text, self.href, self.to, self.at = page, text, href, to, at
    def bounding_box(self): return {'x': self.at[0], 'y': self.at[1], 'width': 60, 'height': 20} if self.at else None
    def is_visible(self): return True
    def inner_text(self): return self.text
    def evaluate(self, script): return self.href
    def click(self, **k):
        self.page.clicked.append(self.text)
        self.page.state, self.page.url = self.to, self.href or self.page.url
class Page:
    def __init__(self, links, slow_password=False):
        self.url, self.state, self.clicked, self.cookies, self.went = 'https://site.test/', 'home', [], [], []
        self.links, self.slow_password = [Link(self, *link) for link in links], slow_password
    def query_selector(self, s):
        if s == 'body': return object()
        if self.state in ('form', 'change-password') and 'password' in s: found = Box('password')
        elif self.state in ('form', 'user-first') and s.startswith('input[type=email]'): found = Box('email')
        else: return None
        found.owner = self
        return found
    def query_selector_all(self, s):
        if s == 'input[type=password]': return [Box('password', self)] if self.state in ('form', 'change-password') else []
        if s == 'a, button, [role=button]' and self.state == 'home': return self.links
        return []
    def press(self, s, key):
        if 'password' in s: self.state, self.url, self.cookies = 'done', 'https://site.test/dashboard', [{'name': 'sid', 'value': 'v', 'domain': 'site.test', 'path': '/'}]
    def goto(self, url, **k):
        self.went.append(url)
        self.url, self.state = url, 'home'
    def wait_for_load_state(self, *a, **k): pass
    def wait_for_selector(self, s, **k):
        if self.slow_password and k.get('state') == 'visible': raise PlaywrightError('Timeout 10000ms exceeded waiting for ' + s)
    def wait_for_timeout(self, ms): pass
    def title(self): return self.state
    def inner_text(self, s): return '登录 / 注册' if self.state == 'home' else 'Welcome'
    @property
    def main_frame(self): return self
    @property
    def frames(self): return [self]
class Context:
    def __init__(self, page): self.page = page
    def cookies(self): return list(self.page.cookies)
    def storage_state(self): return {'cookies': list(self.page.cookies)}
class Covered(Link):
    def click(self, **k):
        self.page.clicked.append(self.text)
        raise PlaywrightError('<div class="notice-mask"></div> intercepts pointer events')
class SendButton:
    def __init__(self, page): self.page = page
    def inner_text(self): return '继续 →'
    def is_visible(self): return True
    def click(self, **k):
        self.page.sent += 1
        self.page.press('input[type=password]', 'Enter', really=True)
class NoticePage(Page):
    # cn.toolkit.fun: an announcement shows up after load and covers the header's 登录 / 注册; its own 登录查看权益 opens
    # the form, and Enter in the password box does not send it (its 继续 → button does).
    dialog = True
    def __init__(self, dialog_button='登录查看权益', slow_site=False):
        super().__init__([])
        self.looks, self.sent, self.dialog_button, self.slow_site, self.entered = 0, 0, dialog_button, slow_site, False
    def query_selector_all(self, s):
        if s == 'a, button, [role=button]' and self.state == 'home':
            self.looks += 1
            return [Covered(self, '登录 / 注册', 'https://site.test/#', 'home', (900, 20))] + ([Link(self, self.dialog_button, None, 'form', (500, 400))] if self.looks > 1 else [])
        if s == 'button, input[type=submit], [role=button]': return [SendButton(self)]
        return super().query_selector_all(s)
    def press(self, s, key, really=False):
        # A slow site: Enter did send the form, the answer comes while the network settles.
        if really: super().press(s, key)
        elif self.slow_site and 'password' in s: self.entered = True
    def wait_for_selector(self, s, **k):
        # The site's answer arrives while the browser waits for the form to go away.
        if k.get('state') == 'hidden' and self.entered: super().press('input[type=password]', 'Enter')
def browser(links, page=None, **k):
    b = login_browser.LoginBrowser()
    b.page = page or Page(links, **k)
    b.context = Context(b.page)
    b.credential = {'origins': ['https://site.test'], 'blockedPaths': [], 'hasTotp': False}
    b.restored = False
    return b
def browse(b, steps=[]):
    b.blocked = {}
    b.password_typed = False
    return b._browse({'steps': steps, 'screenshot': False}, steps, None, {}, None, PlaywrightError)
out = {}
# The fake pages never redraw by themselves and their waits take no time: a short settle keeps the loops brief.
login_browser.SIGNED_OUT_SETTLE_MS = 200
# Ahead of the plain link in page order: a log-out, another site's sign-in button (no href), a teaser and a phone login.
site = browser([('退出登录', None, 'out'), ('Sign in with Google', None, 'elsewhere'), ('登录后查看更多', 'https://site.test/more', 'more'),
    ('手机号登录', None, 'sms'), ('登录 / 注册', 'https://site.test/login', 'form')])
out['first'] = browse(site)
out['again'] = browse(site)
out['clicked'], out['fills'] = site.page.clicked, list(fills)
# A signed-in page with a password box of its own is still signed in.
site.page.state, site.page.url = 'change-password', 'https://site.test/settings/password'
out['changePassword'] = browse(site)['result']['signedIn']
# The site ends the login: a login form on its own page again.
site.page.state, site.page.url = 'form', 'https://site.test/login'
out['ended'] = browse(site)['result']['signedIn']
fills.clear()
bare = browser([('注册', 'https://site.test/signup', 'elsewhere')])
out['none'] = browse(bare)
out['noneAgain'] = browse(bare)
asked = browse(bare, [{'action': 'sign_in'}])
out['asked'] = {'error': asked.get('error'), 'retry': asked.get('retry')}
out['bareClicked'], out['bareFills'] = bare.page.clicked, list(fills)
# Login links that open nothing: only two are tried, the call has a time limit.
dead = browser([('登录', None, 'home'), ('Log in', None, 'home'), ('Sign in', None, 'home')])
out['dead'] = browse(dead)['result']
out['deadClicked'] = dead.page.clicked
# Username first and the password page never comes: noted, the page asked for comes back, the model's steps run.
fills.clear()
slow = browser([('登录', 'https://site.test/login', 'user-first')], slow_password=True)
out['slow'] = browse(slow, [{'action': 'wait', 'ms': 10}])
out['slowWent'], out['slowFills'] = slow.page.went, list(fills)
fills.clear()
notice = browser([], page=NoticePage())
out['notice'] = browse(notice)['result']
out['noticeClicked'], out['noticeFills'], out['noticeSent'] = notice.page.clicked, list(fills), notice.page.sent
# The dialog's own button reads just like the covered header link: it is somewhere else, so it is tried.
same = browser([], page=NoticePage(dialog_button='登录 / 注册'))
out['same'] = browse(same)['result']['signedIn']
out['sameClicked'] = same.page.clicked
# A slow site: the box is still up right after Enter, but the login was on its way; no second send.
slow_site = browser([], page=NoticePage(slow_site=True))
out['slowSite'] = browse(slow_site)['result']['signedIn']
out['slowSiteSent'] = slow_site.page.sent
# cn.toolkit.fun, run_e03d7b41: the login is still being checked when the call ends; the site finishes it afterwards
# and moves to /workbench. The next call sees no login form, judges it again and keeps it, without typing again.
class LatePage(Page):
    def press(self, s, key): pass
fills.clear()
late_login = browser([('登录 / 注册', 'https://site.test/login', 'form')], page=LatePage([('登录 / 注册', 'https://site.test/login', 'form')]))
out['lateLoginFirst'] = browse(late_login)['result']
late_login.page.state, late_login.page.url, late_login.page.cookies = 'done', 'https://site.test/workbench', [{'name': 'sid', 'value': 'v', 'domain': 'site.test', 'path': '/'}]
out['lateLoginNext'] = browse(late_login)['result']
out['lateLoginFills'] = list(fills)
# Signed in already and no form on the page: a sign_in the model asks for changes nothing.
clicks_before = len(late_login.page.clicked)
out['signInAgain'] = browse(late_login, [{'action': 'sign_in'}])['result']['signedIn']
out['signInAgainClicks'], out['signInAgainFills'] = len(late_login.page.clicked) - clicks_before, list(fills)
# run_a57f9e91: signed in, the next call's page first shows 登录 / 注册 until the site has asked its server; that is
# not the end of the login, and nothing is clicked or typed. A page that keeps showing it for the whole wait is.
class SlowHeaderPage(LatePage):
    redraw_after = 3
    def wait_for_timeout(self, ms):
        self.redraw_after -= 1
        if self.redraw_after == 0: self.state = 'done'
fills.clear()
slow_header = browser([('登录 / 注册', 'https://site.test/login', 'form')], page=SlowHeaderPage([('登录 / 注册', 'https://site.test/login', 'form')]))
slow_header.page.press = lambda s, key: Page.press(slow_header.page, s, key)
browse(slow_header)
slow_header.page.state, slow_header.page.redraw_after = 'home', 3
clicks_before = len(slow_header.page.clicked)
out['slowHeader'] = browse(slow_header)['result']['signedIn']
out['slowHeaderClicks'], out['slowHeaderFills'] = len(slow_header.page.clicked) - clicks_before, list(fills)
login_browser.SIGNED_OUT_SETTLE_MS = 0
slow_header.page.state, slow_header.page.redraw_after = 'home', 1000
out['endedLogin'] = browse(slow_header)['result']['signedIn']
login_browser.SIGNED_OUT_SETTLE_MS = 200
# A page that cannot be read the whole wait says nothing: the browser stays signed in.
slow_header.signed_in = True
def unreadable(): raise Exception('Execution context was destroyed')
slow_header.plain_login_link, slow_header.page.redraw_after = unreadable, 1000
slow_header.check_still_signed_in()
login_browser.SIGNED_OUT_SETTLE_MS = 200
out['unreadable'] = slow_header.signed_in
del slow_header.plain_login_link
# A call that has used up its waiting time judges at once: no settling wait.
login_browser.CALL_BUDGET_MS = 0
slow_header.page.state, slow_header.page.redraw_after = 'home', 1000
browse(slow_header)
out['noBudgetWaits'] = 1000 - slow_header.page.redraw_after
# The page load at the end of such a call gets only the floor, not its usual 10 s.
load_waits = []
real_load = type(slow_header.page).wait_for_load_state
slow_header.page.wait_for_load_state = lambda *a, **k: load_waits.append(k.get('timeout'))
browse(slow_header)
del slow_header.page.wait_for_load_state
out['noBudgetLoad'] = load_waits
login_browser.CALL_BUDGET_MS = 48000
# A late login on a site that first draws its header signed out: it is still picked up on the next call.
fills.clear()
late_header = browser([('登录 / 注册', 'https://site.test/login', 'form')], page=SlowHeaderPage([('登录 / 注册', 'https://site.test/login', 'form')]))
late_header.page.redraw_after = 1000
browse(late_header)
late_header.page.state, late_header.page.redraw_after = 'home', 3
late_header.page.url, late_header.page.cookies = 'https://site.test/workbench', [{'name': 'sid', 'value': 'v', 'domain': 'site.test', 'path': '/'}]
out['lateHeader'] = browse(late_header)['result']
# A login that did not work, judged on the next call: the page moved and an analytics cookie changed, but the site's
# 登录 link is still there, or no cookie of its own changed. Neither is a login.
def failed_then(state, url, cookies):
    b = browser([], page=LatePage([('登录 / 注册', 'https://site.test/login', 'form')]))
    browse(b)
    b.page.state, b.page.url, b.page.cookies = state, url, cookies
    return browse(b)['result']
ga = [{'name': '_ga', 'value': 'GA1.1.2', 'domain': '.site.test', 'path': '/'}]
out['stillLink'] = failed_then('home', 'https://site.test/pricing', ga + [{'name': 'sid', 'value': 'v', 'domain': 'site.test', 'path': '/'}])
out['onlyAnalytics'] = failed_then('done', 'https://site.test/pricing', ga)
login_browser.SIGNED_OUT_SETTLE_MS = 200
# Looking for the form keeps to its share of the call's time, however many links there are.
login_browser.LOGIN_LINK_BUDGET_MS = 0
late = browser([('登录', None, 'home'), ('Log in', None, 'home')])
out['late'] = browse(late)['result']
out['lateClicked'] = late.page.clicked
login_browser.PROTOCOL_OUT.write(json.dumps(out))
`, null);
    expect(out.clicked).toEqual(['登录 / 注册']);
    expect(out.fills).toEqual(['username', 'password']);
    expect(out.first.result).toMatchObject({ signedIn: true, loggedIn: true, url: 'https://site.test/dashboard' });
    // Signed in once is enough: the next call neither types again nor says otherwise, until the site ends the login.
    expect(out.again.result).toMatchObject({ signedIn: true });
    expect(out.changePassword).toBe(true);
    expect(out.ended).toBe(false);
    // No login form to be found: the page comes back with why, and it is tried once, not on every call.
    expect(out.bareClicked).toEqual([]);
    expect(out.bareFills).toEqual([]);
    expect(out.none.result).toMatchObject({ signedIn: false, signInError: expect.stringContaining('没有登录框') });
    expect(out.noneAgain.result.signInError).toBeUndefined();
    expect(out.noneAgain.result.signedIn).toBe(false);
    expect(out.asked).toEqual({ error: expect.stringContaining('没有登录框'), retry: true });
    expect(out.deadClicked).toEqual(['登录', 'Log in', 'Sign in']);
    // A dialog that shows up late covers the header link: the links are looked for again and its own button is tried,
    // and a form that Enter does not send is sent with its own button, once.
    expect(out.noticeClicked).toEqual(['登录 / 注册', '登录查看权益']);
    expect(out.noticeFills).toEqual(['username', 'password']);
    expect(out.noticeSent).toBe(1);
    expect(out.notice).toMatchObject({ signedIn: true, loggedIn: true, url: 'https://site.test/dashboard' });
    expect(out.sameClicked).toEqual(['登录 / 注册', '登录 / 注册']);
    expect(out.same).toBe(true);
    expect(out.slowSiteSent).toBe(0);
    expect(out.slowSite).toBe(true);
    expect(out.lateLoginFirst).toMatchObject({ signedIn: false, loggedIn: false });
    expect(out.lateLoginNext).toMatchObject({ signedIn: true, loggedIn: true, url: 'https://site.test/workbench' });
    expect(out.lateLoginFills).toEqual(['username', 'password']);
    expect(out.signInAgain).toBe(true);
    expect(out.signInAgainClicks).toBe(0);
    expect(out.signInAgainFills).toEqual(['username', 'password']);
    expect(out.slowHeader).toBe(true);
    expect(out.slowHeaderClicks).toBe(0);
    expect(out.slowHeaderFills).toEqual(['username', 'password']);
    expect(out.endedLogin).toBe(false);
    expect(out.unreadable).toBe(true);
    expect(out.noBudgetWaits).toBe(0);
    // The first is the wait after the steps; reading the page afterwards keeps its own short waits.
    expect(out.noBudgetLoad[0]).toBe(1000);
    expect(out.lateHeader).toMatchObject({ signedIn: true, loggedIn: true });
    expect(out.stillLink).toMatchObject({ signedIn: false });
    expect(out.stillLink.loggedIn).toBeUndefined();
    expect(out.onlyAnalytics).toMatchObject({ signedIn: false });
    expect(out.onlyAnalytics.loggedIn).toBeUndefined();
    expect(out.lateClicked).toEqual([]);
    expect(out.late).toMatchObject({ signedIn: false, signInError: expect.stringContaining('没有登录框') });
    expect(out.dead).toMatchObject({ signedIn: false, signInError: expect.stringContaining('没有登录框') });
    expect(out.slow.result).toMatchObject({ signedIn: false, url: 'https://site.test/', signInError: expect.stringContaining('自动登录没做成：Timeout') });
    expect(out.slowWent).toEqual(['https://site.test/']);
    expect(out.slowFills).toEqual(['username']);
  });
});

describe('host.py keeps its browsers straight (§5.1, §5.3)', () => {
  it('ends only the browser that failed, never closes one mid-browse, and ends a finished Run’s browsers at once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aeeis-credential-host-'));
    writeFileSync(join(dir, 'stub_browser.py'), STUB_BROWSER);
    const result = py(`import host, time
class Api:
    def call(self, path, token, body):
        if path == 'alive' and token == 'ended':
            raise host.Refusal(403, host.RUN_ENDED, run_ended=True)
        if path == 'alive' and token == 'misconfigured':
            raise host.Refusal(403, 'Untrusted host')
        return {'ok': True, 'credential': {'version': 1}} if path == 'open' else {}
h = host.Host(b'x' * 32, Api(), {'s': ['127.0.0.1']}, ['python3', '-I', '-u', json.load(sys.stdin)], idle_seconds=0)
key1, key2 = ('t', 'run-1', 'c1'), ('t', 'run-2', 'c1')
first = h.browser_for(key1, 'p', 'c1')
second = host.Browser(h.command, key1); second.send({'op': 'open', 'credential': {}}); second.receive(time.monotonic() + 10)
h.browsers[key1] = second
h.discard(key1, first, kill=True)
out = {'replacedKept': h.browsers.get(key1) is second and second.child.poll() is None, 'failedEnded': first.child.poll() is not None}
second.lock.acquire()
time.sleep(0.05)
h.reap()
out['busyKept'] = h.browsers.get(key1) is second
second.lock.release()
h.reap()
out['idleClosed'] = key1 not in h.browsers
other = h.browser_for(key2, 'p', 'c1')
h.verified['misconfigured'] = {'tenantId': 't', 'runId': 'run-2', 'host': 's', 'exp': time.time() + 600}
try:
    h.admit('misconfigured', '127.0.0.1')
except host.Refusal:
    pass
out['misconfigurationKept'] = h.browsers.get(key2) is other and other.child.poll() is None
h.verified['ended'] = {'tenantId': 't', 'runId': 'run-2', 'host': 's', 'exp': time.time() + 600}
try:
    h.admit('ended', '127.0.0.1')
except host.Refusal as refusal:
    out['refused'] = refusal.status
out['endedGone'] = key2 not in h.browsers and other.child.poll() is not None
try:
    other.send({'op': 'browse'})
except host.Refusal as refusal:
    out['deadSend'] = [refusal.status, str(refusal)]
print(json.dumps(out))`, join(dir, 'stub_browser.py'));
    expect(result).toEqual({ replacedKept: true, failedEnded: true, busyKept: true, idleClosed: true, misconfigurationKept: true, refused: 403, endedGone: true, deadSend: [502, '登录浏览器停了'] });
  });

  it('tells the API’s “Run ended” answer apart from a wrong token or an untrusted hostname', () => {
    const result = py(`import host, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
answers = {'/credential-host/ended': (403, host.RUN_ENDED), '/credential-host/untrusted': (403, 'Untrusted host'), '/credential-host/token': (401, 'Credential host authentication required')}
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        code, error = answers[self.path]
        data = json.dumps({'error': error}).encode()
        self.send_response(code); self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)
server = ThreadingHTTPServer(('127.0.0.1', 0), H)
threading.Thread(target=server.serve_forever, daemon=True).start()
api = host.Api(f'http://127.0.0.1:{server.server_address[1]}', 't')
out = {}
for path in ('ended', 'untrusted', 'token'):
    try:
        api.call(path, 'p', {})
    except host.Refusal as refusal:
        out[path] = [refusal.status, bool(refusal.extra.get('run_ended'))]
out['message'] = host.RUN_ENDED
print(json.dumps(out))`, null);
    expect(result).toEqual({ ended: [403, true], untrusted: [403, false], token: [403, false], message: RUN_ENDED_ERROR });
  });
});

describe('the forwarder in the Run’s proxy (§5.1)', () => {
  it('forwards only login-browser steps, with the pass the API delivered, and nothing before it has one', async () => {
    const received: Array<{ path: string; pass: string | undefined; body: string }> = [];
    const credentialHost = createServer(async (request, response) => {
      received.push({ path: request.url!, pass: request.headers['x-aeeis-run-pass'] as string | undefined, body: await readBody(request) });
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ result: { text: '[已隐藏：GitHub 工作号]' } }));
    });
    const hostPort = await listen(credentialHost);
    const dir = mkdtempSync(join(tmpdir(), 'aeeis-forwarder-'));
    const [proxyPort, forwardPort] = [20000 + Math.floor(Math.random() * 10000), 30000 + Math.floor(Math.random() * 2700)];
    const child = spawn('python3', ['-I', '-u', join(process.cwd(), 'sandbox/proxy.py')], {
      env: { PATH: process.env.PATH!, AEEIS_PROXY_PORT: String(proxyPort), AEEIS_CREDENTIAL_HOST_URL: `http://127.0.0.1:${hostPort}/`, AEEIS_CREDENTIAL_PORT: String(forwardPort), AEEIS_RELAY_SOCKET: join(dir, 'relay.sock') },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    cleanup.push(() => child.kill());
    await started(child, '"ready"');
    const control = (message: unknown) => new Promise<any>((resolve, reject) => {
      const socket = netConnect(join(dir, 'relay.sock'), () => { socket.end(JSON.stringify(message)); });
      let data = ''; socket.on('data', chunk => { data += chunk; }); socket.on('end', () => resolve(JSON.parse(data))); socket.on('error', reject);
    });
    const step = { session: `cred_${'a'.repeat(32)}`, url: 'https://github.com/login', steps: [{ action: 'sign_in' }] };
    expect(await post(forwardPort, '/browse', step)).toEqual({ status: 503, body: { error: '这个 Run 还没有用凭据的通行证' } });
    expect(await control({ action: 'pass', pass: 'not-a-pass' })).toEqual({ error: 'bad pass' });
    const pass = new RunPassSigner(randomBytes(32)).sign(subject());
    expect(await control({ action: 'pass', pass })).toEqual({ stored: true });
    expect(await post(forwardPort, '/browse', step)).toEqual({ status: 200, body: { result: { text: '[已隐藏：GitHub 工作号]' } } });
    expect(received).toEqual([{ path: '/browse', pass, body: JSON.stringify(step) }]);
    expect((await post(forwardPort, '/v1/messages', {})).status).toBe(403);
  });

  it('keeps login-browser steps from crowding out the Run’s egress, and refuses a pile-up', async () => {
    const held: Array<() => void> = [];
    const credentialHost = createServer((request, response) => {
      request.resume();
      held.push(() => { response.setHeader('content-type', 'application/json'); response.end('{"result":{}}'); });
    });
    const hostPort = await listen(credentialHost);
    cleanup.push(() => { while (held.length) held.pop()!(); });
    const dir = mkdtempSync(join(tmpdir(), 'aeeis-forwarder-'));
    const [proxyPort, forwardPort] = [20000 + Math.floor(Math.random() * 10000), 30000 + Math.floor(Math.random() * 2700)];
    const child = spawn('python3', ['-I', '-u', join(process.cwd(), 'sandbox/proxy.py')], {
      env: { PATH: process.env.PATH!, AEEIS_EGRESS_HOSTS: 'egress.invalid', AEEIS_PROXY_PORT: String(proxyPort), AEEIS_CREDENTIAL_HOST_URL: `http://127.0.0.1:${hostPort}`, AEEIS_CREDENTIAL_PORT: String(forwardPort), AEEIS_RELAY_SOCKET: join(dir, 'relay.sock') },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    cleanup.push(() => child.kill());
    await started(child, '"ready"');
    await new Promise<void>((resolve, reject) => {
      const socket = netConnect(join(dir, 'relay.sock'), () => { socket.end(JSON.stringify({ action: 'pass', pass: new RunPassSigner(randomBytes(32)).sign(subject()) })); });
      socket.on('data', () => undefined); socket.on('end', () => resolve()); socket.on('error', reject);
    });
    const step = { session: `cred_${'a'.repeat(32)}`, url: 'https://github.com/login', steps: [] };
    const steps = Array.from({ length: 8 }, () => post(forwardPort, '/browse', step));
    while (held.length < 4) await new Promise(resolve => setTimeout(resolve, 20));
    await new Promise(resolve => setTimeout(resolve, 100));
    // Four with the credential host, four queued: the ninth is refused at once.
    expect(await post(forwardPort, '/browse', step)).toEqual({ status: 429, body: { error: '登录浏览器的步骤排太多了，等前面的做完' } });
    // Egress still answers: its DNS lookup is not stuck behind the waiting steps.
    const egress = await new Promise<string>((resolve, reject) => {
      const socket = netConnect(proxyPort, '127.0.0.1', () => socket.write('CONNECT egress.invalid:443 HTTP/1.1\r\n\r\n'));
      let data = ''; socket.on('data', chunk => { data += chunk; }); socket.on('end', () => resolve(data)); socket.on('error', reject);
      socket.setTimeout(5000, () => { socket.destroy(); resolve(data); });
    });
    expect(egress).toMatch(/^HTTP\/1.1 \d{3}/);
    while (held.length) held.shift()!();
    while (held.length < 4) await new Promise(resolve => setTimeout(resolve, 20));
    while (held.length) held.shift()!();
    expect((await Promise.all(steps)).map(answer => answer.status)).toEqual(Array(8).fill(200));
  });

  it('lets the login browser’s proxy reach a site on its own HTTPS port, and no other port', async () => {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const child = spawn('python3', ['-I', '-u', join(process.cwd(), 'sandbox/proxy.py')], {
      env: { PATH: process.env.PATH!, AEEIS_EGRESS_HOSTS: 'git.example.test', AEEIS_EGRESS_HOST_PORTS: 'git.example.test:8443', AEEIS_PROXY_PORT: String(port) }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    cleanup.push(() => child.kill());
    await started(child, '"ready"');
    const ask = (head: string) => new Promise<string>((resolve, reject) => {
      const socket = netConnect(port, '127.0.0.1', () => socket.write(head));
      let data = ''; socket.on('data', chunk => { data += chunk; }); socket.on('end', () => resolve(data)); socket.on('error', reject);
      socket.setTimeout(5000, () => { socket.destroy(); resolve(data); });
    });
    expect(await ask('CONNECT git.example.test:9443 HTTP/1.1\r\n\r\n')).toMatch(/^HTTP\/1.1 403 Only HTTPS on port 443/);
    // Past the port rule: refused later only because the test name does not resolve to a public address.
    expect(await ask('CONNECT git.example.test:8443 HTTP/1.1\r\n\r\n')).not.toMatch(/Only HTTPS on port 443/);
  });
});
