import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RedactionTable } from '../src/credential-redaction.js';
import { registerCredentialHostRoutes } from '../src/credential-host-api.js';
import { CredentialVault, InMemoryCredentialStore, vaultCipher, type RunUseContext } from '../src/credential-vault.js';
import { RunPassSigner, verifyRunPass } from '../src/run-pass.js';
import { approvalReason, keysOf } from '../src/runtime/run-credentials.js';
import Fastify from 'fastify';

/** Stage 6b-1 (credential vault §6): an API key the owner saved, used by commands in a Run through the relay. */
const alice = { owner: 'alice', tenantId: 'team-a' };
const KEY = 'svc_Live-0123456789abcdef/+x';
const run = (extra: Partial<RunUseContext> = {}): RunUseContext => ({ tenantId: 'team-a', runId: 'run-1', botId: 'bot-a', botOwner: 'alice', requester: 'alice', ...extra });
const key = (extra: Record<string, unknown> = {}) => ({ kind: 'api_key', label: 'GitHub 只读', origin: 'https://api.github.com', value: KEY, ...extra });
function setup() {
  const store = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
  const clock = { at: Date.parse('2026-12-17T10:00:00Z') };
  const vault = new CredentialVault(store, { ownedBotIds: async () => ['bot-a', 'bot-b'], now: () => new Date(clock.at) });
  return { store, vault, clock };
}
const cleanup: Array<() => unknown> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

describe('an API key in the vault (§3, §6)', () => {
  it('is kept sealed, shown without its value, and reads only until the owner says otherwise', async () => {
    const { vault, store } = setup();
    const made = await vault.create(alice, key({ value: `  Bearer ${KEY}\n` }));
    expect(made).toMatchObject({ kind: 'api_key', origins: ['https://api.github.com'], apiKey: { header: 'Authorization', bearer: true, changes: false }, usernameHint: '', hasTotp: false, policy: { approval: 'first_use' } });
    expect(JSON.stringify([made, await vault.list(alice)]) + store.dump()).not.toContain(KEY);
    await vault.grant(alice, made.id, run(), 'lasting');
    expect(await vault.useKeyForHost(run(), made.id, { method: 'GET', path: '/user?per_page=5' })).toEqual({
      ok: true, label: 'GitHub 只读', origin: 'https://api.github.com', target: '/user?per_page=5', header: { name: 'Authorization', value: `Bearer ${KEY}` }, redact: [KEY], pass: [],
    });
    expect(await vault.useKeyForHost(run(), made.id, { method: 'POST', path: '/user/repos' })).toMatchObject({ ok: false, needsApproval: false, reason: expect.stringContaining('只开了读取') });
    await vault.update(alice, made.id, { changes: true });
    expect(await vault.useKeyForHost(run(), made.id, { method: 'POST', path: '/user/repos' })).toMatchObject({ ok: true });
    expect((await vault.uses(alice, made.id)).map(use => [use.action, use.outcome, use.reason])).toEqual(expect.arrayContaining([['api', 'ok', 'GET /user'], ['api', 'ok', 'POST /user/repos'], ['path_denied', 'denied', expect.stringContaining('POST /user/repos')]]));
  });

  it('refuses values that cannot be a header or cannot be hidden, hosts with a path, and headers the relay owns', async () => {
    const { vault } = setup();
    for (const bad of [{ value: 'short' }, { value: 'has\nline break inside' }, { value: 'schlüssel-mit-umlaut' }, { value: 'Bearer 1234567' }, { origin: 'https://api.github.com/v3' }, { origin: 'http://api.github.com' },
      { header: 'Host' }, { header: 'X-HTTP-Method-Override' }, { header: 'Content-Type' }, { header: 'X Api' }, { username: 'x' }]) {
      await expect(vault.create(alice, key(bad)), JSON.stringify(bad)).rejects.toThrow();
    }
  });

  it('never sends a path other than the one it checked, and blocks the calls that hand out tokens', async () => {
    const { vault } = setup();
    const { id } = await vault.create(alice, key({ changes: true, policy: { approval: 'auto', blockedPaths: ['/admin', 'POST /app/installations/*/access_tokens'] } }));
    const use = (method: string, path: string) => vault.useKeyForHost(run(), id, { method, path });
    expect(await use('GET', '/a/../user')).toMatchObject({ ok: true, target: '/user' });
    expect(await use('GET', '//evil.example/x')).toMatchObject({ ok: true, origin: 'https://api.github.com', target: '//evil.example/x' });
    for (const [method, path] of [['GET', '/x/../admin/keys'], ['GET', '/x/%2e%2e/Admin'], ['GET', '/x/..%2fadmin'], ['GET', '/x%5c..%5cadmin'], ['GET', '/%61dmin'], ['POST', '/app/installations/7/access_tokens'], ['GET', '@evil.example/']] as const) {
      expect(await use(method, path), path).toMatchObject({ ok: false, needsApproval: false });
    }
    const plain = await vault.create(alice, key({ changes: true, policy: { approval: 'auto' } }));
    for (const path of ['/app/installations/7/access_tokens', '/authorizations', '/api/v4/projects/3/access_tokens', '/user/keys']) expect(await vault.useKeyForHost(run(), plain.id, { method: 'POST', path }), path).toMatchObject({ ok: false });
  });

  it('checks every request: permission, the Bot, other people, groups, frozen; and keeps logins and keys apart', async () => {
    const { vault } = setup();
    const { id } = await vault.create(alice, key({ policy: { bots: ['bot-a'] } }));
    const ask = (extra = {}) => vault.useKeyForHost(run(extra), id, { method: 'GET', path: '/user' });
    expect(await ask()).toMatchObject({ ok: false, needsApproval: true });
    const grant = await vault.grant(alice, id, run(), 'lasting');
    expect(await ask()).toMatchObject({ ok: true });
    for (const extra of [{ botId: 'bot-b' }, { requester: 'bob' }, { botOwner: 'bob', requester: 'bob' }, { roomId: 'room-1' }]) expect(await ask(extra)).toMatchObject({ ok: false, needsApproval: false });
    await vault.revokeGrant(alice, id, grant.id);
    expect(await ask()).toMatchObject({ ok: false, needsApproval: true });
    await vault.grant(alice, id, run(), 'lasting');
    await vault.update(alice, id, { origin: 'https://api.example.com' });
    expect(await ask()).toMatchObject({ ok: false, needsApproval: true });
    await vault.grant(alice, id, run(), 'run');
    // A key never opens a login browser, and a login is never sent as a key.
    expect(await vault.openForHost(run(), id)).toMatchObject({ ok: false, reason: expect.stringContaining('API Key') });
    expect(await vault.fillForHost(run(), id, 'password', 'https://api.example.com/')).toMatchObject({ ok: false });
    const login = await vault.create(alice, { label: 'L', origins: ['https://github.com'], username: 'alice', password: 'Sup3r-Secret-Pa55', policy: { approval: 'auto' } });
    expect(await vault.useKeyForHost(run(), login.id, { method: 'GET', path: '/' })).toMatchObject({ ok: false, reason: expect.stringContaining('网站登录') });
    await expect(vault.update(alice, id, { password: 'another-password' })).rejects.toThrow();
    await vault.freezePerson(alice, 'admin');
    expect(await ask()).toMatchObject({ ok: false, needsApproval: false });
  });

  it('replaces the value, puts it where the service wants it, and hides it without its scheme too', async () => {
    const { vault } = setup();
    const { id } = await vault.create(alice, key({ header: 'X-Api-Key', bearer: false, policy: { approval: 'auto' } }));
    expect(await vault.useKeyForHost(run(), id, { method: 'GET', path: '/' })).toMatchObject({ header: { name: 'X-Api-Key', value: KEY } });
    await vault.update(alice, id, { header: 'Authorization', value: 'token abcdefgh12345678' });
    expect(await vault.useKeyForHost(run(), id, { method: 'GET', path: '/' })).toMatchObject({ header: { name: 'Authorization', value: 'token abcdefgh12345678' }, redact: ['token abcdefgh12345678', 'abcdefgh12345678'] });
  });

  it('says when a credential was last used, for logins too, without a write for every request', async () => {
    const { vault, store, clock } = setup();
    const { id } = await vault.create(alice, key({ policy: { approval: 'auto' } }));
    const login = await vault.create(alice, { label: 'L', origins: ['https://github.com'], username: 'alice', password: 'Sup3r-Secret-Pa55', policy: { approval: 'auto' } });
    expect((await vault.list(alice)).map(item => item.lastUsedAt)).toEqual([undefined, undefined]);
    const update = vi.spyOn(store, 'update');
    for (let n = 0; n < 5; n++) await vault.useKeyForHost(run(), id, { method: 'GET', path: '/user' });
    expect(update).toHaveBeenCalledTimes(1);
    expect((await vault.uses(alice, id)).filter(use => use.action === 'api')).toHaveLength(5);
    clock.at += 61_000;
    await vault.useKeyForHost(run(), id, { method: 'GET', path: '/user' });
    await vault.fillForHost(run(), login.id, 'username', 'https://github.com/login');
    expect((await vault.list(alice)).map(item => item.lastUsedAt)).toEqual(['2026-12-17T10:01:01.000Z', '2026-12-17T10:01:01.000Z']);
  });

  it('words the card from the vault, and says whether the key can change things', () => {
    const view = { label: 'GitHub 只读', origins: ['https://api.github.com'], kind: 'api_key' as const };
    expect(approvalReason({ ...view, changes: false }).split('\n')).toEqual(['这个 Bot 想用「GitHub 只读」调用 api.github.com', expect.stringMatching(/^API Key：.*只能读取/)]);
    expect(approvalReason({ ...view, changes: true })).toContain('能改东西');
    expect(keysOf('shell', { command: 'x', keys: ['a', 'a', 3] })).toEqual(['a']);
    expect(keysOf('browser', { keys: ['a'] })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The whole way: a command's request → the Run's proxy → host.py → the service, with the real API routes and vault.

const HOST_DIR = join(process.cwd(), 'credential-host');
const listen = async (server: Server) => { await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve)); cleanup.push(() => { server.closeAllConnections(); server.close(); }); return (server.address() as AddressInfo).port; };
const started = (child: ChildProcess, pattern: string) => new Promise<string>((resolve, reject) => {
  let seen = ''; child.stdout!.on('data', chunk => { seen += chunk; if (seen.includes(pattern)) resolve(seen); }); child.once('exit', code => reject(new Error(`exited ${code}: ${seen}`)));
});
interface Answer { status: number; headers: IncomingMessage['headers']; body: string; cut: boolean; at: number[] }
function send(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method, headers: { ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }), ...headers } }, response => {
      const parts: Buffer[] = [], at: number[] = [];
      const done = (cut: boolean) => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(parts).toString('utf8'), cut, at });
      response.on('data', chunk => { parts.push(chunk); at.push(Date.now()); });
      response.on('end', () => done(false)); response.on('error', () => done(true));
    });
    request.on('error', reject); request.end(body);
  });
}

async function wholeWay(serve: (request: IncomingMessage & { text: string; raw: Buffer }, response: ServerResponse) => void, extra: Record<string, unknown> = {}, patch = '') {
  const { vault } = setup();
  const credential = await vault.create(alice, key({ policy: { approval: 'auto' }, ...extra }));
  const signer = new RunPassSigner(randomBytes(32));
  const app = Fastify();
  const state = { active: true };
  registerCredentialHostRoutes(app, { vault, token: 'host-token', verifyPass: token => verifyRunPass(token, signer.publicKey), runActive: async () => state.active });
  await app.listen({ port: 0, host: '127.0.0.1' }); cleanup.push(() => app.close());
  const seen: Array<{ method: string; url: string; headers: IncomingMessage['headers']; text: string }> = [];
  const service = createServer((request, response) => {
    const parts: Buffer[] = []; request.on('data', chunk => parts.push(chunk));
    request.on('end', () => { const raw = Buffer.concat(parts), text = raw.toString(); seen.push({ method: request.method!, url: request.url!, headers: request.headers, text }); serve(Object.assign(request, { text, raw }), response); });
  });
  const servicePort = await listen(service);
  const dir = mkdtempSync(join(tmpdir(), 'aeeis-relay-'));
  // The service is on this machine without TLS, which the relay never allows: only the connection is replaced.
  writeFileSync(join(dir, 'start.py'), `import sys, http.client\nsys.path.insert(0, ${JSON.stringify(HOST_DIR)})\nimport key_relay, host\nkey_relay.connect = lambda origin: http.client.HTTPConnection('127.0.0.1', ${servicePort}, timeout=10)\n${patch}\nhost.main()\n`);
  const credentialHost = spawn('python3', ['-I', '-u', join(dir, 'start.py')], { stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: process.env.PATH!, AEEIS_RUN_PASS_PUBLIC_KEY: signer.publicKeyBase64(), AEEIS_CREDENTIAL_HOST_TOKEN: 'host-token',
    AEEIS_API_URL: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, AEEIS_SANDBOX_HOSTS: '{"sandbox-a":["127.0.0.1"]}', AEEIS_CREDENTIAL_HOST_BIND: '127.0.0.1', AEEIS_CREDENTIAL_HOST_PORT: '0' } });
  cleanup.push(() => credentialHost.kill());
  const hostPort = JSON.parse((await started(credentialHost, '"ready"')).trim()).port as number;
  // proxy.py does not report its ports, so they are chosen here: below 32768, where Linux takes ports for outgoing
  // connections, and chosen again when another test already listens on one.
  let port = 0;
  for (let attempt = 1; ; attempt++) {
    port = 20000 + Math.floor(Math.random() * 6000);
    const proxy = spawn('python3', ['-I', '-u', join(process.cwd(), 'sandbox/proxy.py')], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH!, AEEIS_PROXY_PORT: String(port + 6000), AEEIS_CREDENTIAL_HOST_URL: `http://127.0.0.1:${hostPort}`, AEEIS_CREDENTIAL_PORT: String(port), AEEIS_RELAY_SOCKET: join(dir, 'relay.sock') } });
    let errors = ''; proxy.stderr!.on('data', chunk => { errors += chunk; process.stderr.write(chunk); });
    const closed = new Promise<void>(resolve => proxy.once('close', () => resolve()));
    cleanup.push(() => proxy.kill());
    try { await started(proxy, '"ready"'); break; }
    catch (error) { await closed; if (attempt === 5 || !errors.includes('address already in use')) throw error; }
  }
  const give = (pass: string) => new Promise<void>((resolve, reject) => { const socket = netConnect(join(dir, 'relay.sock'), () => socket.end(JSON.stringify({ action: 'pass', pass }))); socket.on('data', () => undefined); socket.on('end', () => resolve()); socket.on('error', reject); });
  const pass = signer.sign({ ...run(), host: 'sandbox-a' });
  return { vault, id: credential.id, seen, port, hostPort, give, pass, state, ask: (method: string, path: string, headers?: Record<string, string>, body?: string) => send(port, method, `/key/${credential.id}${path}`, headers, body) };
}

/** A real repository served the way git hosts do (smart HTTP), by git's own CGI program. Only a right Basic sign-in gets in. */
function gitBackend(root: string, basic: string) {
  return (request: IncomingMessage & { raw: Buffer }, response: ServerResponse) => {
    if (request.headers.authorization !== `Basic ${basic}`) { response.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': 'Basic realm="git"' }); response.end('sign in'); return; }
    const url = new URL(request.url!, 'http://service');
    const cgi = spawnSync('git', ['http-backend'], { input: request.raw, env: { PATH: process.env.PATH!, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method!,
      CONTENT_TYPE: request.headers['content-type'] ?? '', CONTENT_LENGTH: String(request.raw.length), HTTP_CONTENT_ENCODING: String(request.headers['content-encoding'] ?? ''), GIT_PROTOCOL: String(request.headers['git-protocol'] ?? ''), REMOTE_USER: 'bot', REMOTE_ADDR: '127.0.0.1' } });
    const out = cgi.stdout, end = out.indexOf('\r\n\r\n');
    const head = out.subarray(0, end).toString().split('\r\n'), body = out.subarray(end + 4);
    const headers: Record<string, string> = {}; let status = 200;
    for (const line of head) { const [name, ...rest] = line.split(':'); const value = rest.join(':').trim(); if (name!.toLowerCase() === 'status') status = Number.parseInt(value, 10); else headers[name!.toLowerCase()] = value; }
    response.writeHead(status, { ...headers, 'content-length': String(body.length) }); response.end(body);
  };
}
function git(args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise(resolve => {
    const child = spawn('git', args, { cwd, env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Bot', GIT_AUTHOR_EMAIL: 'bot@example.com', GIT_COMMITTER_NAME: 'Bot', GIT_COMMITTER_EMAIL: 'bot@example.com' } });
    let out = ''; child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { out += chunk; });
    child.on('close', code => resolve({ code: code ?? 1, out }));
  });
}
function bareRepos(names: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'aeeis-git-'));
  for (const name of names) {
    const work = join(root, 'work', name);
    for (const args of [['init', '-q', '-b', 'main', work], ['-C', work, '-c', 'user.name=o', '-c', 'user.email=o@example.com', 'commit', '-q', '--allow-empty', '-m', `first in ${name}`], ['clone', '-q', '--bare', work, join(root, 'served', `${name}.git`)]]) {
      const result = spawnSync('git', args, { env: { PATH: process.env.PATH!, HOME: root, GIT_CONFIG_NOSYSTEM: '1' } });
      if (result.status !== 0) throw new Error(result.stderr.toString());
    }
  }
  return join(root, 'served');
}
const json = (response: ServerResponse, body: unknown, headers: Record<string, string> = {}) => { const text = JSON.stringify(body); response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers }); response.end(text); };

describe('a command calls a service through the relay (§6)', () => {
  it('adds the key on the credential host only, drops what could change the request, and hides the key and new tokens in the answer', async () => {
    const way = await wholeWay((request, response) => json(response, { you: request.headers.authorization, key: KEY, fresh: `ghs_${'Z'.repeat(36)}`, name: '普通文字' }, { 'set-cookie': 'sid=secret-cookie', 'x-echo': KEY, 'x-ratelimit-remaining': '59' }));
    expect(await way.ask('GET', '/user')).toMatchObject({ status: 503 });
    await way.give(way.pass);
    const answer = await way.ask('GET', '/user?x=1', { authorization: 'Bearer mine', 'x-api-key': 'mine', 'accept-encoding': 'gzip', range: 'bytes=0-10', cookie: 'a=b', 'x-http-method-override': 'DELETE', 'x-aeeis-run-pass': 'forged', 'x-github-api-version': '2022-11-28' });
    expect(answer.status).toBe(200);
    expect(way.seen).toHaveLength(1);
    expect(way.seen[0]).toMatchObject({ method: 'GET', url: '/user?x=1', headers: { authorization: `Bearer ${KEY}`, 'accept-encoding': 'identity', host: 'api.github.com', 'x-github-api-version': '2022-11-28' } });
    for (const name of ['x-api-key', 'range', 'cookie', 'x-http-method-override', 'x-aeeis-run-pass']) expect(way.seen[0]!.headers[name], name).toBeUndefined();
    expect(JSON.parse(answer.body)).toEqual({ you: 'Bearer [已隐藏：GitHub 只读]', key: '[已隐藏：GitHub 只读]', fresh: '[已隐藏：疑似密钥]', name: '普通文字' });
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(answer.headers['x-ratelimit-remaining']).toBe('59');
    expect(JSON.stringify(answer)).not.toContain(KEY);
    await vi.waitFor(async () => expect((await way.vault.uses(alice, way.id))[0]).toMatchObject({ action: 'secret_pattern_redacted' }));
    // The service sending it back is not a leak on our side: no 「建议换一个」.
    expect((await way.vault.list(alice))[0]!.rotateSuggested).toBeUndefined();
  }, 30_000);

  it('refuses changes until they are allowed, then sends the body', async () => {
    const way = await wholeWay((request, response) => json(response, { got: request.text }));
    await way.give(way.pass);
    expect(await way.ask('POST', '/repos', {}, '{"name":"x"}')).toMatchObject({ status: 403, body: expect.stringContaining('只开了读取') });
    expect(way.seen).toHaveLength(0);
    await way.vault.update(alice, way.id, { changes: true });
    expect(JSON.parse((await way.ask('POST', '/repos', { 'content-type': 'application/json', expect: '100-continue' }, '{"name":"仓库"}')).body)).toEqual({ got: '{"name":"仓库"}' });
    expect((await way.ask('POST', '/repos', { 'content-length': String(6 * 1024 * 1024) })).status).toBe(413);
  }, 30_000);

  it('stops at the next request once the key is frozen, the Run ends, or the request comes from elsewhere', async () => {
    const way = await wholeWay((_request, response) => json(response, { ok: true }));
    await way.give(way.pass);
    expect((await way.ask('GET', '/user')).status).toBe(200);
    await way.vault.freezePerson(alice, 'admin');
    expect(await way.ask('GET', '/user')).toMatchObject({ status: 403, body: expect.stringContaining('冻结') });
    await way.vault.unfreezePerson(alice, 'admin');
    way.state.active = false;
    expect(await way.ask('GET', '/user')).toMatchObject({ status: 403, body: expect.stringContaining('已经结束') });
    expect(await send(way.hostPort, 'GET', `/key/${way.id}/user`)).toMatchObject({ status: 403 });
    expect(await send(way.port, 'GET', '/key/not-a-credential/user')).toMatchObject({ status: 404 });
    expect(way.seen).toHaveLength(1);
  }, 30_000);

  it('tells a command how to ask when the owner has not allowed the key yet', async () => {
    const way = await wholeWay((_request, response) => json(response, {}), { policy: { approval: 'first_use' } });
    await way.give(way.pass);
    expect(await way.ask('GET', '/user')).toMatchObject({ status: 403, body: expect.stringContaining(`\\"keys\\": [\\"${way.id}\\"]`) });
  }, 30_000);

  it('passes events on as they come, and holds back half a token for as long as it takes', async () => {
    const way = await wholeWay((request, response) => {
      if (request.url === '/events') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        let n = 0; const timer = setInterval(() => { response.write(`data: {"n":${n}}\n\n`); if (++n === 4) { clearInterval(timer); response.end(); } }, 250);
        return;
      }
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.write('前面的字 ghp_Ab');
      setTimeout(() => { response.write(`${'c'.repeat(34)} 中间 -----BEGIN PRIVATE KEY-----\nMII`); setTimeout(() => response.end('E\n-----END PRIVATE KEY----- 完'), 100); }, 800);
    });
    await way.give(way.pass);
    const events = await way.ask('GET', '/events');
    expect(events.body).toBe([0, 1, 2, 3].map(n => `data: {"n":${n}}\n\n`).join(''));
    expect(events.at.at(-1)! - events.at[0]!).toBeGreaterThan(500);
    const split = await way.ask('GET', '/split');
    expect(split.body).toBe('前面的字 [已隐藏：疑似密钥] 中间 [已隐藏：疑似密钥] 完');
    expect(split.at[1]! - split.at[0]!).toBeGreaterThan(500);
  }, 30_000);

  it('unpacks what came packed anyway, and refuses what it cannot read', async () => {
    const answers: Record<string, [Record<string, string>, Buffer]> = {
      '/gzip': [{ 'content-type': 'application/json', 'content-encoding': 'gzip' }, gzipSync(JSON.stringify({ key: KEY, t: 'ok' }))],
      '/br': [{ 'content-type': 'application/json', 'content-encoding': 'br' }, Buffer.from('x')],
      '/zip': [{ 'content-type': 'application/zip' }, Buffer.from('PK')],
      '/utf16': [{ 'content-type': 'text/plain; charset=utf-16' }, Buffer.from(KEY, 'utf16le')],
      '/nul': [{ 'content-type': 'text/plain' }, Buffer.from(KEY, 'utf16le')],
      '/none': [{}, Buffer.from('x')],
      '/big': [{ 'content-type': 'text/plain' }, Buffer.alloc(10 * 1024 * 1024 + 1, 'a\n')],
    };
    const way = await wholeWay((request, response) => {
      if (request.url === '/moved') { response.writeHead(302, { location: 'https://api.github.com/user?a=1', 'content-length': '0' }); response.end(); return; }
      if (request.url === '/empty') { response.writeHead(204); response.end(); return; }
      const [headers, body] = answers[request.url!]!; response.writeHead(200, { ...headers, 'content-length': String(body.length) }); response.end(body);
    });
    await way.give(way.pass);
    expect(JSON.parse((await way.ask('GET', '/gzip')).body)).toEqual({ key: '[已隐藏：GitHub 只读]', t: 'ok' });
    for (const path of ['/br', '/zip', '/utf16', '/nul', '/none', '/big']) {
      const answer = await way.ask('GET', path);
      expect([path, answer.status]).toEqual([path, 502]);
      expect(JSON.parse(answer.body).error).toBeTruthy();
    }
    expect((await way.ask('GET', '/moved')).headers.location).toBe(`/key/${way.id}/user?a=1`);
    expect((await way.ask('GET', '/empty')).status).toBe(204);
    expect((await way.ask('HEAD', '/gzip')).status).toBe(200);
  }, 60_000);

  it('gives the place back when a container stops reading its answer', async () => {
    const way = await wholeWay((request, response) => {
      if (request.url === '/small') return json(response, { ok: true });
      response.writeHead(200, { 'content-type': 'text/plain' });
      const line = `${'word '.repeat(13000)}\n`; const more = () => { while (!response.destroyed && response.write(line)); }; response.on('drain', more); more();
    }, {}, 'key_relay.CLIENT_SECONDS = 3\nhost.KEY_CALLS = 1');
    // Straight to the credential host, as a proxy that no longer reads.
    const stuck = netConnect(way.hostPort, '127.0.0.1'); stuck.on('error', () => undefined); cleanup.push(() => stuck.destroy()); stuck.pause();
    stuck.write(`GET /key/${way.id}/endless HTTP/1.1\r\nHost: x\r\nX-Aeeis-Run-Pass: ${way.pass}\r\n\r\n`);
    // It holds the only place from here on; asked for earlier, a small one could take it and the stuck one be refused.
    await vi.waitFor(() => expect(way.seen.some(item => item.url === '/endless')).toBe(true), { timeout: 10_000 });
    const small = () => send(way.hostPort, 'GET', `/key/${way.id}/small`, { 'x-aeeis-run-pass': way.pass });
    await vi.waitFor(async () => expect((await small()).status).toBe(429), { timeout: 5000 });
    await vi.waitFor(async () => expect((await small()).status).toBe(200), { timeout: 15_000, interval: 200 });
  }, 30_000);

  it('cuts a stream short instead of ending it properly when something in it cannot be passed on', async () => {
    const way = await wholeWay((_request, response) => { response.writeHead(200, { 'content-type': 'text/plain' }); response.write('start '); setTimeout(() => response.end(`ghp_${'a'.repeat(70 * 1024)}`), 100); });
    await way.give(way.pass);
    expect(await way.ask('GET', '/x')).toMatchObject({ status: 200, body: 'start ', cut: true });
  }, 30_000);
});

describe('git with the same key, for the chosen repos only (§6.2)', () => {
  it('keeps the git settings, fills in the host and user name, and asks again when the key reaches further', async () => {
    const { vault } = setup();
    await expect(vault.create(alice, key({ git: { repos: ['x2v-co/aeeis', 'https://x/no'] } }))).rejects.toThrow();
    const { id, apiKey } = await vault.create(alice, key({ git: { repos: ['x2v-co/aeeis.git', 'X2V-CO/aeeis'] }, passTypes: ['Application/PDF', 'image/png', 'image/png'] }));
    expect(apiKey).toMatchObject({ git: { host: 'https://github.com', repos: ['X2V-CO/aeeis'], username: 'x-access-token' }, passTypes: ['application/pdf', 'image/png'] });
    const gitlab = await vault.create(alice, key({ origin: 'https://gitlab.com', git: { repos: ['group/sub/project'] } }));
    expect(gitlab.apiKey!.git).toEqual({ host: 'https://gitlab.com', repos: ['group/sub/project'], username: 'oauth2' });
    for (const bad of [{ passTypes: ['*/*'] }, { passTypes: ['application/json'] }, { passTypes: ['text/csv'] }, { passTypes: ['application/x-git-upload-pack-result'] }, { git: { repos: [] } }, { git: { repos: ['../etc'] } }, { git: { repos: ['a/b'], host: 'https://github.com/x' } }, { git: { repos: ['a/b'], username: 'a:b' } }]) {
      await expect(vault.create(alice, key(bad)), JSON.stringify(bad)).rejects.toThrow();
    }
    await vault.grant(alice, id, run(), 'lasting');
    await vault.update(alice, id, { git: { repos: ['x2v-co/aeeis'] } });
    expect((await vault.check(run(), id)).ok).toBe(true);
    await vault.update(alice, id, { git: { repos: ['x2v-co/aeeis', 'x2v-co/other'] } });
    expect(await vault.check(run(), id)).toMatchObject({ ok: false, needsApproval: true });
    await vault.update(alice, id, { git: null, passTypes: [] });
    expect((await vault.list(alice)).find(item => item.id === id)!.apiKey).toEqual({ header: 'Authorization', bearer: true, changes: false });
  });

  it('lets through only git’s own three requests, for the listed repos, and pushes only when changes are on', async () => {
    const { vault } = setup();
    const { id } = await vault.create(alice, key({ git: { repos: ['x2v-co/aeeis'] }, policy: { approval: 'auto', blockedPaths: ['/x2v-co/aeeis/info/refs'] } }));
    const use = (method: string, path: string) => vault.useKeyForHost(run(), id, { method, path, git: true });
    const basic = Buffer.from(`x-access-token:${KEY}`).toString('base64');
    expect(await use('POST', '/x2v-co/aeeis.git/git-upload-pack')).toEqual({ ok: true, label: 'GitHub 只读', origin: 'https://github.com', target: '/x2v-co/aeeis.git/git-upload-pack', header: { name: 'Authorization', value: `Basic ${basic}` }, redact: [KEY, basic], pass: ['git'] });
    expect(await use('GET', '/X2V-CO/AEEIS/info/refs?service=git-upload-pack')).toMatchObject({ ok: false, reason: expect.stringContaining('挡住') });
    expect(await use('GET', '/x2v-co/aeeis.git/info/refs?service=git-upload-pack')).toMatchObject({ ok: true });
    for (const [method, path] of [['GET', '/x2v-co/aeeis.git/info/refs'], ['GET', '/x2v-co/aeeis.git/info/refs?service=git-upload-pack&x=1'], ['POST', '/x2v-co/aeeis.git/info/refs?service=git-upload-pack'], ['GET', '/x2v-co/aeeis.git/git-upload-pack'],
      ['GET', '/x2v-co/aeeis.git/HEAD'], ['GET', '/x2v-co/aeeis/archive/main.zip'], ['GET', '/user'], ['POST', '/x2v-co/other.git/git-upload-pack'], ['POST', '/x2v-co/aeeis.git/../other.git/git-upload-pack']] as const) {
      expect([method, path, (await use(method, path)).ok]).toEqual([method, path, false]);
    }
    expect(await use('GET', '/x2v-co/aeeis.git/info/refs?service=git-receive-pack')).toMatchObject({ ok: false, reason: expect.stringContaining('不能 push') });
    expect(await use('POST', '/x2v-co/aeeis.git/git-receive-pack')).toMatchObject({ ok: false, reason: expect.stringContaining('能改东西') });
    await vault.update(alice, id, { changes: true });
    expect(await use('POST', '/x2v-co/aeeis.git/git-receive-pack')).toMatchObject({ ok: true });
    // The API side of the same key is unchanged: its own host, its own header.
    expect(await vault.useKeyForHost(run(), id, { method: 'GET', path: '/user' })).toMatchObject({ ok: true, origin: 'https://api.github.com', header: { value: `Bearer ${KEY}` }, pass: [] });
    const plain = await vault.create(alice, key({ policy: { approval: 'auto' } }));
    expect(await vault.useKeyForHost(run(), plain.id, { method: 'GET', path: '/x/y.git/info/refs?service=git-upload-pack', git: true })).toMatchObject({ ok: false, reason: expect.stringContaining('没开 git') });
  });

  it('words the card with the repos, and whether it may push', () => {
    const view = { label: 'GitHub', kind: 'api_key' as const, origins: ['https://api.github.com'], changes: false, git: { host: 'https://github.com', repos: ['x2v-co/aeeis'] }, passTypes: ['application/pdf'] };
    const reason = approvalReason(view);
    expect(reason.split('\n')[0]).toBe('这个 Bot 想用「GitHub」调用 api.github.com，也用 git 访问 github.com');
    expect(reason).toContain('github.com 上只给仓库 x2v-co/aeeis，只能 clone 和 fetch；仓库内容不做抹除。');
    expect(reason).toContain('application/pdf 类型的响应原样给它');
    expect(approvalReason({ ...view, changes: true })).toContain('能 clone、fetch 和推送');
  });

  it('clones, fetches and pushes a real repository through the relay, and nothing else', async () => {
    const root = bareRepos(['x2v-co/aeeis', 'x2v-co/other']);
    const basic = Buffer.from(`x-access-token:${KEY}`).toString('base64');
    const way = await wholeWay(gitBackend(root, basic), { git: { repos: ['x2v-co/aeeis'] } });
    await way.give(way.pass);
    const work = mkdtempSync(join(tmpdir(), 'aeeis-clone-'));
    const url = (repo: string) => `http://127.0.0.1:${way.port}/git/${way.id}/${repo}.git`;
    const cloned = await git(['clone', url('x2v-co/aeeis'), 'aeeis'], work);
    expect(cloned.code, cloned.out).toBe(0);
    expect((await git(['-C', 'aeeis', 'log', '--format=%s'], work)).out.trim()).toBe('first in x2v-co/aeeis');
    expect(way.seen.every(request => request.headers.host === 'github.com' && request.headers.authorization === `Basic ${basic}`)).toBe(true);
    expect(cloned.out).not.toContain(KEY);
    expect((await git(['-C', 'aeeis', 'fetch'], work)).code).toBe(0);
    const before = way.seen.length;
    // git shows the relay's reason, as it shows a host's: a text/plain answer comes out as `remote: ...`.
    const other = await git(['clone', url('x2v-co/other'), 'other'], work);
    expect(other.code).not.toBe(0);
    expect(other.out).toMatch(/remote: 这条 Key 没给仓库 x2v-co\/other/);
    expect(way.seen.length).toBe(before);
    // Read only: a push is refused before it reaches the host.
    await git(['-C', 'aeeis', 'commit', '-q', '--allow-empty', '-m', 'from the Bot'], work);
    const refused = await git(['-C', 'aeeis', '-c', 'http.postBuffer=5m', 'push', 'origin', 'HEAD:refs/heads/bot'], work);
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain('remote: 这条 Key 只开了读取');
    expect(way.seen.length).toBe(before);
    await way.vault.update(alice, way.id, { changes: true });
    const pushed = await git(['-C', 'aeeis', '-c', 'http.postBuffer=5m', 'push', 'origin', 'HEAD:refs/heads/bot'], work);
    expect(pushed.code, pushed.out).toBe(0);
    expect(spawnSync('git', ['--git-dir', join(root, 'x2v-co/aeeis.git'), 'log', '-1', '--format=%s', 'bot'], { encoding: 'utf8' }).stdout.trim()).toBe('from the Bot');
    // The API address of the same key goes to the API host with the API header, which git's host does not take.
    expect((await way.ask('GET', '/x2v-co/aeeis.git/info/refs?service=git-upload-pack')).status).toBe(401);
    expect(way.seen.at(-1)!.headers).toMatchObject({ host: 'api.github.com', authorization: `Bearer ${KEY}` });
    // A push too big to send in one piece says how to send it.
    const big = await send(way.port, 'POST', `/git/${way.id}/x2v-co/aeeis.git/git-receive-pack`, { 'transfer-encoding': 'chunked' });
    expect(big).toMatchObject({ status: 413, body: expect.stringContaining('http.postBuffer=5m') });
    expect(big.headers['content-type']).toContain('text/plain');
  }, 60_000);

  it('passes the types the owner named as they are, and still refuses the rest', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0, ...Buffer.from(KEY)]);
    const way = await wholeWay((request, response) => {
      const type = request.url === '/pdf' ? 'application/pdf' : 'image/png';
      response.writeHead(200, { 'content-type': type, 'content-length': String(png.length) }); response.end(png);
    }, { passTypes: ['image/png'] });
    await way.give(way.pass);
    const image = await new Promise<Buffer>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port: way.port, path: `/key/${way.id}/png`, method: 'GET' }, response => { const parts: Buffer[] = []; response.on('data', chunk => parts.push(chunk)); response.on('end', () => resolve(Buffer.concat(parts))); }).on('error', reject).end();
    });
    expect(image.equals(png)).toBe(true);
    expect((await way.ask('GET', '/pdf')).status).toBe(502);
  }, 30_000);
});

describe('the relay’s own rules', () => {
  const py = (code: string, input: unknown) => {
    const result = spawnSync('python3', ['-I', '-c', `import json, sys\nsys.path.insert(0, ${JSON.stringify(HOST_DIR)})\nimport key_relay\n${code}`], { input: JSON.stringify(input), encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  it('hides the same wherever a stream is cut, and the same as the API’s table', () => {
    const secret = 'Sup3r-Secret/Pa55"x';
    const text = [`a ${secret}ghp_${'a'.repeat(30)} task-sk-notes`, JSON.stringify(secret), encodeURIComponent(secret), Buffer.from(`user:${secret}`).toString('base64'), `AKIAABCDEFGHIJKLMNOP AKIAABCDEFGHIJKLMNOPQ`,
      'eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl 中文 sk-', '-----BEGIN CERTIFICATE----- -----BEGIN EC PRIVATE KEY-----\nabc\n-----END EC PRIVATE KEY----- g'].join('\n');
    const out = py(`import random
v = json.load(sys.stdin)
raw = key_relay.as_bytes_text(v['text'])
whole = key_relay.Redactor('标签', [v['secret']]).redact(raw)
bad = 0
for seed in range(400):
    random.seed(seed)
    r, i, out = key_relay.Redactor('标签', [v['secret']]), 0, ''
    while i < len(raw):
        n = random.randint(1, random.choice([1, 4, 50]))
        out += r.feed(raw[i:i + n])
        i += n
    bad += (out + r.finish()) != whole
print(json.dumps([bad, whole.encode('latin-1').decode('utf-8')]))`, { text, secret });
    const table = new RedactionTable(); table.add('标签', secret);
    expect(out).toEqual([0, table.redact(text).text]);
    expect(out[1]).toContain('task-sk-notes');
  });
  it('goes to public addresses only', () => {
    expect(py(`out = []
key_relay.socket.getaddrinfo = lambda host, port, type: [(0, 0, 0, '', (a, port)) for a in {'in.test': ['10.0.0.1'], 'ts.test': ['100.64.0.2'], 'mixed.test': ['1.1.1.1', '127.0.0.1'], 'ok.test': ['1.1.1.1']}[host]]
for host in json.load(sys.stdin):
    try:
        out.append(key_relay.public_address(host, 443))
    except key_relay.RelayRefusal as refusal:
        out.append('refused')
print(json.dumps(out))`, ['in.test', 'ts.test', 'mixed.test', '127.0.0.1', '[::1]', 'ok.test'])).toEqual(['refused', 'refused', 'refused', 'refused', 'refused', '1.1.1.1']);
  });
});
