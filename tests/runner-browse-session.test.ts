import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/** Stage 6a-3 (credential vault §5.1): runner.py sends saved-login steps to the Run's proxy and keeps only a picture. */
const RUNNER_DIR = join(process.cwd(), 'sandbox');
const SESSION = `cred_${'c'.repeat(32)}`;
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function forwarder(answer: (body: any) => { status: number; body: unknown }) {
  const seen: Array<{ url: string; body: any }> = [];
  const server: Server = createServer((request, response) => {
    let raw = '';
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      const body = JSON.parse(raw);
      seen.push({ url: request.url!, body });
      const reply = answer(body);
      response.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function browse(forwarderUrl: string, args: unknown): Promise<{ ok: true; result: any } | { ok: false; error: string; status: string; details: unknown; code: string | null; page: string | null }> {
  const root = mkdtempSync(join(tmpdir(), 'aeeis-runner-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const code = `import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(RUNNER_DIR)})
import runner
runner.ROOT = Path(${JSON.stringify(root)})
try:
    result = runner.browse(json.load(sys.stdin), 30)
    shot = result.get('screenshot')
    if shot: shot['content'] = (runner.ROOT / shot['path']).read_bytes().decode()
    print(json.dumps({'ok': True, 'result': result}))
except runner.ToolError as error:
    print(json.dumps({'ok': False, 'error': str(error), 'status': error.status, 'details': error.details, 'code': error.code, 'page': error.page}))`;
  return new Promise((resolve, reject) => {
    // The forwarder must be reached directly, even with a proxy set for everything else.
    const child = spawn('python3', ['-I', '-c', code], { env: { ...process.env, AEEIS_CREDENTIAL_FORWARDER: forwarderUrl, HTTP_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9' } });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', status => status === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
    child.stdin.end(JSON.stringify(args));
  });
}

describe('runner.py browse with a saved login', () => {
  it('posts only the session, url, steps and screenshot flag to the forwarder and saves the picture', async () => {
    const shot = Buffer.from('png-bytes').toString('base64');
    const f = await forwarder(() => ({ status: 200, body: { result: { url: 'https://github.com/', title: 'GitHub', text: 'Signed in as ••••', screenshot: shot } } }));
    const answer = await browse(f.url, { session: SESSION, url: 'https://github.com/login', steps: [{ action: 'sign_in' }], width: 1280, fullPage: false });
    expect(f.seen).toEqual([{ url: '/browse', body: { session: SESSION, url: 'https://github.com/login', steps: [{ action: 'sign_in' }] } }]);
    expect(answer).toMatchObject({ ok: true, result: { title: 'GitHub', session: SESSION, screenshot: { path: expect.stringMatching(/^artifacts\/screenshots\/\d{8}T\d{6}-[a-f0-9]{6}\.png$/), content: 'png-bytes' } } });
  });

  it('reports a refusal from the credential host, and an approval the owner has not given', async () => {
    const f = await forwarder(() => ({ status: 403, body: { error: '这个 Bot 第一次用这条凭据，要主人允许', needsApproval: true } }));
    const answer = await browse(f.url, { session: SESSION, steps: [] });
    expect(answer).toMatchObject({ ok: false, status: 'failed', details: { needsApproval: true } });
    expect((answer as { error: string }).error).toContain('Saved login refused (403)');
  });

  it('passes on a failed step with what the page showed, values hidden', async () => {
    const f = await forwarder(() => ({ status: 200, body: { error: 'No element matches #password', url: 'https://github.com/login', title: 'Sign in', hidden: 1 } }));
    const answer = await browse(f.url, { session: SESSION, steps: [{ action: 'fill_credential', field: 'password', selector: '#password' }] });
    expect(answer).toMatchObject({ ok: false, status: 'failed', details: { url: 'https://github.com/login', title: 'Sign in', hidden: 1 } });
  });

  it('hands back a step that did not fit the page as the model’s to correct, naming the page; a refusal stays plain', async () => {
    const f = await forwarder(body => ({ status: 200, body: body.url ? { error: '这个页面上没有登录框', retry: true, url: 'https://cn.toolkit.fun/?code=abc#top', title: 'toolkit.fun', text: 'Tools\n\n  登录 / 注册   More', form: ['#q | search | Search | empty', '#go | button | Go'] } : { error: '不能再用这条凭据了：revoked', reason: 'revoked' } }));
    const misfit = await browse(f.url, { session: SESSION, url: 'https://cn.toolkit.fun/', steps: [{ action: 'sign_in' }] });
    expect(misfit).toMatchObject({ ok: false, status: 'failed', code: 'invalid_input' });
    // The page goes beside the message, not in it, without the address's query and fragment.
    expect(misfit).toMatchObject({ error: 'Login browser step failed: 这个页面上没有登录框', page: 'https://cn.toolkit.fun/ "toolkit.fun"; form: #q | search | Search | empty ; #go | button | Go; text: Tools 登录 / 注册 More' });
    const refused = await browse(f.url, { session: SESSION, steps: [{ action: 'sign_in' }] });
    expect(refused).toMatchObject({ ok: false, status: 'failed', code: null, page: null });
  });

  it('fails plainly when the forwarder is not there', async () => {
    const answer = await browse('http://127.0.0.1:9', { session: SESSION });
    expect(answer).toMatchObject({ ok: false, status: 'failed' });
    expect((answer as { error: string }).error).toContain('credential forwarder is unreachable');
  });
});

/** The plain browser hands back only a step that did not fit the page; opening the page, a crash or a refused connection stays fatal. */
function plainBrowse(failOn: 'goto' | 'click', message: string, botCheck: boolean | 'refused' = false, action = 'click') {
  const root = mkdtempSync(join(tmpdir(), 'aeeis-runner-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const code = `import json, sys, types
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(RUNNER_DIR)})
class PlaywrightError(Exception): pass
FAIL_ON, MESSAGE = ${JSON.stringify(failOn)}, ${JSON.stringify(message)}
class Page:
    url = 'https://site.test/account?token=secret#x'
    def set_default_timeout(self, ms): pass
    def on(self, name, call):
        if name == 'requestfailed' and ${botCheck === 'refused' ? 'True' : 'False'}: call(types.SimpleNamespace(url='https://js.hcaptcha.com/1/api.js', resource_type='script', failure='net::ERR_TUNNEL_CONNECTION_FAILED'))
    def goto(self, *a, **k):
        if FAIL_ON == 'goto': raise PlaywrightError(MESSAGE)
    def click(self, s):
        if FAIL_ON == 'click': raise PlaywrightError(MESSAGE)
    def title(self): return 'Account'
    def query_selector(self, s): return object()
    def inner_text(self, s, timeout=None): return 'Hello\\n  Sign in'
class Browser:
    def new_page(self, **k): return Page()
    def close(self): pass
class PW:
    chromium = types.SimpleNamespace(launch=lambda **k: Browser())
    def __enter__(self): return self
    def __exit__(self, *a): return False
api = types.ModuleType('playwright.sync_api')
api.sync_playwright, api.Error = PW, PlaywrightError
sys.modules['playwright'] = types.ModuleType('playwright')
sys.modules['playwright.sync_api'] = api
import runner
runner.ROOT = Path(${JSON.stringify(root)})
if ${botCheck === true ? 'True' : 'False'}: runner.page_text.bot_check = lambda page: 'Cloudflare'
try:
    runner.browse({'url': 'https://site.test/', 'steps': [{'action': ${JSON.stringify(action)}, 'selector': '#go'}]}, 30)
    print(json.dumps({'ok': True}))
except runner.ToolError as error:
    print(json.dumps({'ok': False, 'error': str(error), 'code': error.code, 'page': error.page}))`;
  return new Promise<{ ok: boolean; error?: string; code?: string | null; page?: string | null }>((resolve, reject) => {
    const child = spawn('python3', ['-I', '-c', code], { env: { ...process.env, HTTPS_PROXY: '' } });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', status => status === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
  });
}

describe('runner.py plain browse failures', () => {
  it('hands back a step that missed, with the page text and without the query', async () => {
    const answer = await plainBrowse('click', 'Timeout 30000ms exceeded waiting for #go');
    expect(answer).toEqual({ ok: false, code: 'invalid_input', error: 'Browser step failed: Timeout 30000ms exceeded waiting for #go',
      page: 'https://site.test/account "Account"; text: Hello Sign in' });
  });

  it('never skips a step it does not know: the form would look filled in', async () => {
    expect(await plainBrowse('goto', '', false, 'dance')).toMatchObject({ ok: false });
    expect(await plainBrowse('click', '', false, 'dance')).toMatchObject({ ok: false, code: 'invalid_input', error: 'This browser does not know the step dance' });
  });

  it('says when a bot check stands on the page of a step that missed', async () => {
    const answer = await plainBrowse('click', 'Timeout 30000ms exceeded waiting for #go', true);
    expect(answer.page).toMatch(/^https:\/\/site\.test\/account "Account"; 这一页上有人机验证（Cloudflare），还没通过。.*请不了人.*; text: Hello Sign in$/);
  });

  it('says when the bot check of that page cannot be reached', async () => {
    const answer = await plainBrowse('click', 'Timeout 30000ms exceeded waiting for #go', 'refused');
    expect(answer.page).toMatch(/^https:\/\/site\.test\/account "Account"; 这一页要用人机验证（hCaptcha），但这个浏览器连不上.*; text: Hello Sign in$/);
  });

  it('keeps a page that would not open, a refused connection or a closed browser fatal', async () => {
    expect(await plainBrowse('goto', 'net::ERR_TUNNEL_CONNECTION_FAILED at https://site.test/')).toMatchObject({ ok: false, code: null });
    expect(await plainBrowse('click', 'net::ERR_TUNNEL_CONNECTION_FAILED at https://other.test/')).toMatchObject({ ok: false, code: null });
    expect(await plainBrowse('click', 'Target page, context or browser has been closed')).toMatchObject({ ok: false, code: null });
    expect(await plainBrowse('click', 'Target crashed')).toMatchObject({ ok: false, code: null });
  });
});
