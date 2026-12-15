import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { currentDbScope } from '../src/adapters/postgres-pool.js';
import { RUN_PASS_HEADER } from '../src/credential-host-api.js';
import {
  CredentialVault, FILL_LIMIT_REASON, InMemoryCredentialStore, totpCode, vaultCipher, type Credential, type RunUseContext, type SavedLogin,
} from '../src/credential-vault.js';
import { RunPassSigner, credentialHostTokenMatches, parseRunPassSeed, takeCredentialHostEnvironment, verifyRunPass, type RunPassSubject } from '../src/run-pass.js';
import { buildApp } from '../src/runtime/http.js';
import { proxyCreateArgs, sandboxConfigSchema } from '../src/docker-sandbox.js';

const alice = { owner: 'alice', tenantId: 'team-a' };
const PASSWORD = 'Sup3r-Secret-Pa55';
const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238's "12345678901234567890"
const login = (extra: Record<string, unknown> = {}) => ({ label: 'GitHub 工作号', origins: ['https://github.com'], username: 'alice@example.com', password: PASSWORD, ...extra });
const run = (extra: Partial<RunUseContext> = {}): RunUseContext => ({ tenantId: 'team-a', runId: 'run-1', botId: 'bot-a', botOwner: 'alice', requester: 'alice', ...extra });
const subject = (extra: Partial<RunPassSubject> = {}): RunPassSubject => ({ runId: 'run-1', tenantId: 'team-a', botId: 'bot-a', botOwner: 'alice', requester: 'alice', host: 'aeeis-sandbox-2', ...extra });

function setup() {
  const store = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
  const clock = { at: Date.parse('2026-12-07T10:00:00Z') };
  const told: Array<{ credential: Credential; message: string }> = [];
  const vault = new CredentialVault(store, {
    ownedBotIds: async () => ['bot-a', 'bot-b'],
    now: () => new Date(clock.at),
    notifyOwner: async (credential, message) => { told.push({ credential, message }); },
  });
  return { store, vault, clock, told };
}
const saved = (origin = 'https://github.com', extra: Partial<SavedLogin> = {}): SavedLogin => ({
  origin, state: { cookies: [{ name: 'user_session', value: 'cookie-value-123', domain: 'github.com', expires: -1 }], origins: [] }, savedAt: '2026-12-07T10:00:00.000Z', ...extra,
});

describe('Run passes (§5.1)', () => {
  it('signs what the API knows about a Run, and only the public key is needed to check it', () => {
    let now = Date.parse('2026-12-07T10:00:00Z');
    const signer = new RunPassSigner(randomBytes(32), () => now);
    const pass = signer.sign(subject({ roomId: 'room-1' }));
    expect(pass.startsWith('aeeis-pass.1.')).toBe(true);
    expect(verifyRunPass(pass, signer.publicKey, now)).toMatchObject({ runId: 'run-1', botOwner: 'alice', roomId: 'room-1', host: 'aeeis-sandbox-2' });
    expect(signer.publicKeyBase64()).toMatch(/^[A-Za-z0-9+/]{43}=$/);

    // Another key, a changed Run, a cut signature, an expired pass: all refused.
    expect(() => verifyRunPass(pass, new RunPassSigner(randomBytes(32)).publicKey, now)).toThrow('签名不对');
    const [prefix1, prefix2, body, signature] = pass.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, 'base64url').toString()), runId: 'run-2' })).toString('base64url');
    expect(() => signer.verify([prefix1, prefix2, forged, signature].join('.'))).toThrow('签名不对');
    expect(() => signer.verify(pass.slice(0, -2))).toThrow('格式不对');
    now += 15 * 60_000;
    expect(() => signer.verify(pass)).toThrow('过期');
  });

  it('never signs for longer than 15 minutes, and refuses a pass from far ahead', () => {
    const now = Date.parse('2026-12-07T10:00:00Z');
    const signer = new RunPassSigner(randomBytes(32), () => now);
    const claims = signer.verify(signer.sign(subject(), 24 * 60 * 60_000));
    expect(claims.exp - claims.iat).toBe(15 * 60);
    const ahead = new RunPassSigner(randomBytes(32), () => now + 10 * 60_000);
    expect(() => verifyRunPass(ahead.sign(subject()), ahead.publicKey, now)).toThrow('时间不对');
  });

  it('reads its key like the vault key and takes it and the host token out of the environment', () => {
    expect(parseRunPassSeed(randomBytes(32).toString('base64'))).toHaveLength(32);
    expect(parseRunPassSeed(randomBytes(32).toString('hex'))).toHaveLength(32);
    expect(() => parseRunPassSeed('short')).toThrow('AEEIS_RUN_PASS_KEY_FILE');
    const env: NodeJS.ProcessEnv = { AEEIS_RUN_PASS_KEY: 'k', AEEIS_CREDENTIAL_HOST_TOKEN: 't', OTHER: 'x' };
    expect(takeCredentialHostEnvironment(env)).toEqual({ passKey: 'k', hostToken: 't' });
    expect(env).toEqual({ OTHER: 'x' });
    expect(credentialHostTokenMatches('secret-token', 'Bearer secret-token')).toBe(true);
    expect(credentialHostTokenMatches('secret-token', 'Bearer secret-tokeN')).toBe(false);
    expect(credentialHostTokenMatches(undefined, 'Bearer ')).toBe(false);
  });
});

describe('what the credential host gets from the vault (§5.2–5.4, §8)', () => {
  it('opens after checks 1 and 2, with the password only for the redaction table', async () => {
    const { vault } = setup();
    const created = await vault.create(alice, login({ auxiliaryHosts: ['GitHub.GitHubAssets.com'] }));
    expect(await vault.openForHost(run(), created.id)).toMatchObject({ ok: false, needsApproval: true });
    await vault.grant(alice, created.id, run(), 'lasting');
    const opened = await vault.openForHost(run(), created.id);
    expect(opened).toMatchObject({ ok: true, credential: { origins: ['https://github.com'], auxiliaryHosts: ['github.githubassets.com'], hasTotp: false, version: 1 }, redact: [{ label: 'GitHub 工作号', value: PASSWORD }] });
    expect(JSON.stringify(opened)).not.toContain('alice@example.com');
    // Someone else's Run: refused, and recorded.
    expect(await vault.openForHost(run({ botOwner: 'bob', requester: 'bob', botId: 'bot-z' }), created.id)).toMatchObject({ ok: false, needsApproval: false });
    expect((await vault.uses(alice, created.id)).map(use => use.action)).toContain('use_denied');
  });

  it('gives one field at a time, on the credential’s own site only, and computes the two-step code itself', async () => {
    const { vault, clock } = setup();
    const created = await vault.create(alice, login({ totp: SEED, policy: { approval: 'auto' } }));
    expect(await vault.fillForHost(run(), created.id, 'username', 'https://github.com/login')).toEqual({ ok: true, value: 'alice@example.com' });
    expect(await vault.fillForHost(run(), created.id, 'password', 'https://github.com/session')).toEqual({ ok: true, value: PASSWORD });
    expect(await vault.fillForHost(run(), created.id, 'password', 'https://github.com.evil.example/login')).toMatchObject({ ok: false, reason: expect.stringContaining('不是这条凭据的网站') });
    clock.at = 59_000;
    expect(await vault.fillForHost(run(), created.id, 'totp', 'https://github.com/sessions/two-factor')).toEqual({ ok: true, value: '287082' });
    const uses = await vault.uses(alice, created.id);
    expect(uses.filter(use => use.action === 'fill').map(use => use.field)).toEqual(['totp', 'password', 'username']);
    expect(uses.find(use => use.action === 'fill_denied')).toMatchObject({ field: 'password', origin: 'https://github.com.evil.example/login' });
    expect(JSON.stringify(uses)).not.toContain(PASSWORD);
  });

  it('says a credential deleted between the check and the fill is gone, not that it logged in too often', async () => {
    const { vault, store, told } = setup();
    const created = await vault.create(alice, login({ policy: { approval: 'auto' } }));
    const recordFill = store.recordFill.bind(store);
    store.recordFill = async (...args) => { await vault.remove(alice, created.id); return recordFill(...args); };
    expect(await vault.fillForHost(run(), created.id, 'password', 'https://github.com/login')).toEqual({ ok: false, needsApproval: false, reason: '没有这条凭据' });
    expect(told).toHaveLength(0);
  });

  it('follows RFC 6238', () => {
    expect(totpCode(SEED, 59_000)).toBe('287082');
    expect(totpCode(SEED, 1_111_111_109_000)).toBe('081804');
    expect(totpCode(SEED, 2_000_000_000_000)).toBe('279037');
  });

  it('refuses the sixth password fill in an hour across Runs, tells the owner once in the hour, and counts again later (§5.2)', async () => {
    const { vault, clock, told } = setup();
    const created = await vault.create(alice, login({ policy: { approval: 'auto' } }));
    for (let n = 0; n < 5; n += 1) {
      expect(await vault.fillForHost(run({ runId: `run-${n % 2}` }), created.id, 'password', 'https://github.com/login')).toMatchObject({ ok: true });
      clock.at += 60_000;
    }
    // Usernames do not count; the sixth password does.
    expect(await vault.fillForHost(run(), created.id, 'username', 'https://github.com/login')).toMatchObject({ ok: true });
    expect(await vault.fillForHost(run({ runId: 'run-9' }), created.id, 'password', 'https://github.com/login')).toEqual({ ok: false, needsApproval: false, reason: FILL_LIMIT_REASON, limited: true });
    expect(told).toHaveLength(1);
    expect(told[0]!.message).toContain('GitHub 工作号');
    // Kept on the credential for Settings and the owner's push: when, and which Run.
    expect((await vault.list(alice))[0]!.fillLimited).toEqual({ at: '2026-12-07T10:05:00.000Z', runId: 'run-9' });
    // A Run that keeps trying is refused each time, but the owner hears of it once in the hour.
    expect(await vault.fillForHost(run({ runId: 'run-9' }), created.id, 'password', 'https://github.com/login')).toMatchObject({ ok: false, limited: true });
    expect(told).toHaveLength(1);
    expect((await vault.uses(alice, created.id, 1))[0]).toMatchObject({ action: 'fill_denied', field: 'password', reason: FILL_LIMIT_REASON, runId: 'run-9' });
    // An hour after the first one, one slot is free again.
    clock.at += 56 * 60_000;
    expect(await vault.fillForHost(run(), created.id, 'password', 'https://github.com/login')).toMatchObject({ ok: true });
    expect(await vault.fillForHost(run(), created.id, 'password', 'https://github.com/login')).toMatchObject({ ok: false, limited: true });
  });

  it('saves a login under the credential’s version, restores it as a use, and forgets it when the password changes (§5.4)', async () => {
    const { vault, store, clock } = setup();
    const created = await vault.create(alice, login({ policy: { approval: 'auto' } }));
    expect(await vault.saveSessionForHost(run(), created.id, 1, saved('https://gitlab.com'))).toMatchObject({ ok: false });
    expect(await vault.saveSessionForHost(run(), created.id, 1, saved())).toEqual({ ok: true });
    expect(store.sessionCount('team-a', created.id)).toBe(1);
    expect(store.dump()).not.toContain('cookie-value-123');
    const opened = await vault.openForHost(run({ runId: 'run-2' }), created.id);
    expect(opened).toMatchObject({ ok: true, session: { origin: 'https://github.com', state: { cookies: [{ value: 'cookie-value-123' }] } } });
    expect((await vault.uses(alice, created.id, 1))[0]).toMatchObject({ action: 'session_restore', runId: 'run-2' });

    // Expired at the site's own time: not restored.
    await vault.saveSessionForHost(run(), created.id, 1, saved('https://github.com', { expiresAt: new Date(clock.at + 1000).toISOString() }));
    clock.at += 5000;
    expect(await vault.openForHost(run(), created.id)).not.toHaveProperty('session');

    // A login made with the old password is not kept, and a new password drops the ones there are.
    await vault.saveSessionForHost(run(), created.id, 1, saved());
    await vault.update(alice, created.id, { password: 'Changed-Pa55word' });
    expect(store.sessionCount('team-a', created.id)).toBe(0);
    expect(await vault.saveSessionForHost(run(), created.id, 1, saved())).toMatchObject({ ok: false, reason: expect.stringContaining('刚改过') });
    expect(await vault.saveSessionForHost(run(), created.id, 2, saved())).toEqual({ ok: true });
    await vault.dropSessionsForHost(run(), created.id);
    expect(store.sessionCount('team-a', created.id)).toBe(0);
  });

  it('records what the login browser refused or hid, marks a leaked value for changing, and ignores reports about others’ credentials (§8)', async () => {
    const { vault } = setup();
    const created = await vault.create(alice, login());
    await vault.reportForHost(run(), created.id, { action: 'path_denied', reason: '挡住的页面：/settings/tokens', origin: 'https://github.com' });
    await vault.reportForHost(run(), created.id, { action: 'leak_redacted', reason: '返回的页面里有 1 处被隐藏' });
    expect((await vault.list(alice))[0]).toMatchObject({ rotateSuggested: true });
    await vault.reportForHost(run({ botOwner: 'bob', requester: 'bob' }), created.id, { action: 'fill_denied', reason: 'x' });
    await expect(vault.reportForHost(run(), created.id, { action: 'fill', reason: 'x' })).rejects.toThrow();
    expect((await vault.uses(alice, created.id)).map(use => use.action)).toEqual(['leak_redacted', 'path_denied', 'create']);
  });
});

describe('the credential host’s way into the API (§5.1)', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  function app(active = true) {
    const { vault, store } = setup();
    const signer = new RunPassSigner(randomBytes(32), () => now);
    const server = buildApp({
      repository: new InMemoryRunRepository(), principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] } }, credentials: { vault },
      credentialHost: { token: 'host-token-123', verifyPass: token => signer.verify(token), runActive: async claims => active && claims.runId !== 'run-over' },
    });
    const call = (path: string, body: unknown, pass = signer.sign(subject()), token = 'host-token-123') =>
      server.inject({ method: 'POST', url: `/credential-host/${path}`, headers: { authorization: `Bearer ${token}`, [RUN_PASS_HEADER]: pass }, payload: body as Record<string, unknown> });
    return { server, vault, store, signer, call };
  }

  it('needs the host token and a pass the API signed for a Run that is still running', async () => {
    const { server, vault, signer, call } = app();
    try {
      const created = await vault.create(alice, login({ policy: { approval: 'auto' } }));
      expect((await call('alive', {}, undefined, 'wrong')).statusCode).toBe(401);
      expect((await call('alive', {}, new RunPassSigner(randomBytes(32), () => now).sign(subject()))).statusCode).toBe(403);
      expect((await call('alive', {})).json()).toEqual({ alive: true, runId: 'run-1' });
      const over = await call('open', { credentialId: created.id }, signer.sign(subject({ runId: 'run-over' })));
      expect(over.statusCode).toBe(403);
      expect((await vault.uses(alice, created.id, 1))[0]).toMatchObject({ action: 'use_denied', runId: 'run-over' });
      // The principal routes do not take the host token, and the host routes do not take a person's.
      expect((await server.inject({ method: 'GET', url: '/api/credentials', headers: { authorization: 'Bearer host-token-123' } })).statusCode).toBe(401);
      expect((await call('alive', {}, undefined, 'alice')).statusCode).toBe(401);
    } finally { await server.close(); }
  });

  it('takes the Run from the pass, not the request, and runs the vault’s checks', async () => {
    const { server, vault, signer, call } = app();
    try {
      const created = await vault.create(alice, login({ policy: { approval: 'auto' } }));
      const opened = await call('open', { credentialId: created.id });
      expect(opened.json()).toMatchObject({ ok: true, credential: { id: created.id } });
      expect((await call('check', { credentialId: created.id })).json()).toEqual({ ok: true, via: 'auto' });
      expect((await call('fill', { credentialId: created.id, field: 'password', origin: 'https://github.com/login' })).json()).toEqual({ ok: true, value: PASSWORD });
      // Bob's Bot's pass gets nothing of Alice's.
      const bobs = signer.sign(subject({ botId: 'bot-z', botOwner: 'bob', requester: 'bob' }));
      expect((await call('fill', { credentialId: created.id, field: 'password', origin: 'https://github.com/login' }, bobs)).json()).toMatchObject({ ok: false });
      expect((await call('fill', { credentialId: created.id, field: 'secret', origin: 'x' })).statusCode).toBe(400);
      expect((await call('session', { credentialId: created.id, version: 1, session: saved() })).json()).toEqual({ ok: true });
      expect((await call('session/drop', { credentialId: created.id })).json()).toEqual({ ok: true });
      expect((await call('report', { credentialId: created.id, report: { action: 'secret_pattern_redacted', reason: '返回的页面里有 1 处被隐藏（github）' } })).json()).toEqual({ ok: true });
    } finally { await server.close(); }
  });

  it('reads the vault in the pass’s tenant, so row security applies as for a person’s request', async () => {
    const { server, vault, store, call } = app();
    try {
      const created = await vault.create(alice, login({ policy: { approval: 'auto' } }));
      const scopes: unknown[] = [];
      const get = store.get.bind(store);
      store.get = async (tenantId, id) => { scopes.push(currentDbScope()); return get(tenantId, id); };
      for (const [path, body] of [['open', {}], ['check', {}], ['fill', { field: 'username', origin: 'https://github.com/login' }], ['session/drop', {}], ['report', { report: { action: 'path_denied', reason: 'x' } }]] as const) {
        expect((await call(path, { credentialId: created.id, ...body })).statusCode).toBe(200);
      }
      expect(scopes.length).toBeGreaterThanOrEqual(5);
      expect(new Set(scopes.map(scope => JSON.stringify(scope)))).toEqual(new Set([JSON.stringify({ kind: 'tenant', tenantId: 'team-a' })]));
    } finally { await server.close(); }
  });

  it('is not there unless configured', async () => {
    const { vault } = setup();
    const server = buildApp({ repository: new InMemoryRunRepository(), credentials: { vault } });
    try { expect((await server.inject({ method: 'POST', url: '/credential-host/alive', payload: {} })).statusCode).toBe(404); }
    finally { await server.close(); }
  });
});

describe('the forwarder’s place on the sandbox host (§5.1)', () => {
  it('gives the Run’s proxy the credential host and a control socket, only on the proxied network', () => {
    const config = sandboxConfigSchema.parse({ network: 'proxied', credentialHostUrl: 'http://100.64.0.20:8743/', credentialHostName: 'aeeis-sandbox-2' });
    const args = proxyCreateArgs(config, 'aeeis-run', 'sha256:x', 'alice');
    expect(args).toContain('AEEIS_CREDENTIAL_HOST_URL=http://100.64.0.20:8743');
    expect(args.some(arg => arg.startsWith('/run/aeeis:'))).toBe(true);
    expect(args).not.toContain('AEEIS_RELAY=1');
    expect(() => sandboxConfigSchema.parse({ network: 'proxied', credentialHostUrl: 'http://100.64.0.20:8743' })).toThrow('credentialHostName');
    expect(() => sandboxConfigSchema.parse({ network: 'proxied', credentialHostName: 'x', credentialHostUrl: 'http://100.64.0.20:8743/browse' })).toThrow();
  });
});
