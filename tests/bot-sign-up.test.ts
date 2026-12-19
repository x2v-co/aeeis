import { LOCAL_TOOLS_PROVIDER } from '../src/tool-failures.js';
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { RUN_PASS_HEADER } from '../src/credential-host-api.js';
import {
  CredentialVault, InMemoryCredentialStore, SIGN_UPS_PER_RUN, UNCONFIRMED_KEEP_DAYS, generatePassword, registrableDomain, sameSite, vaultCipher,
  type RunUseContext,
} from '../src/credential-vault.js';
import { RunPassSigner, type RunPassSubject } from '../src/run-pass.js';
import { buildApp } from '../src/runtime/http.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';
import type { ToolGateway } from '../src/integrations.js';
import { signUpOf, signUpReason, type RunCredentialPort } from '../src/runtime/run-credentials.js';

const alice = { owner: 'alice', tenantId: 'team-a' };
const run = (extra: Partial<RunUseContext> = {}): RunUseContext => ({ tenantId: 'team-a', runId: 'run-1', botId: 'bot-a', botOwner: 'alice', requester: 'alice', ...extra });
const signUp = (extra: Record<string, unknown> = {}) => ({ label: 'Example 测试号', username: 'bot-demo@example.org', origin: 'https://signup.example.com/join?ref=1', ...extra });

function setup(runEnded?: (tenantId: string, runId: string) => Promise<boolean>) {
  const store = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
  const clock = { at: Date.parse('2026-12-15T10:00:00Z') };
  const told: string[] = [];
  const vault = new CredentialVault(store, {
    ownedBotIds: async () => ['bot-a', 'bot-b'], now: () => new Date(clock.at),
    notifyOwner: async (_credential, message) => { told.push(message); },
    ...(runEnded ? { runEnded } : {}),
  });
  return { store, vault, clock, told };
}

describe('the password a sign-up gets (§5.6)', () => {
  it('is 20 characters with letters, digits and symbols by default, and never weaker than 16 unless the site says so', () => {
    const { password, weak } = generatePassword();
    expect(password).toHaveLength(20);
    expect(weak).toBe(false);
    expect(password).toMatch(/[a-z]/);
    expect(password).toMatch(/[A-Z]/);
    expect(password).toMatch(/[0-9]/);
    expect(password).toMatch(/[!#$%&*+\-=?@^_~]/);
    expect(password).not.toMatch(/["'\\\s]/);
    // The model asking for 8 still gets 16; asking for 500 gets the most there is.
    expect(generatePassword({ length: 8 }).password).toHaveLength(16);
    expect(generatePassword({ length: 128 }).password).toHaveLength(64);
    // A site that says 12 at most gets 12, marked weak; never below what the redaction table can hide.
    expect(generatePassword({ maxLength: 12 })).toMatchObject({ weak: true });
    expect(generatePassword({ maxLength: 12 }).password).toHaveLength(12);
    expect(generatePassword({ maxLength: 4 }).password).toHaveLength(8);
    expect(generatePassword({ symbols: false }).password).toMatch(/^[A-Za-z0-9]{20}$/);
    // Two in a row are not the same.
    expect(generatePassword().password).not.toBe(generatePassword().password);
  });

  it('counts a private suffix such as github.io as public: two pages there are two sites', () => {
    expect(registrableDomain('https://signup.example.com/x')).toBe('example.com');
    expect(sameSite('https://signup.example.com', 'https://app.example.com')).toBe(true);
    expect(sameSite('https://foo.github.io', 'https://evil.github.io')).toBe(false);
    expect(sameSite('https://a.example.com.cn', 'https://b.example.com.cn')).toBe(true);
    expect(sameSite('https://example.com', 'https://auth.example-id.com')).toBe(false);
    expect(registrableDomain('not a url')).toBeUndefined();
  });
});

describe('a Bot signing up in the vault (§5.6)', () => {
  it('makes a credential only its own Run may use, with a password that is sealed and goes only into fills', async () => {
    const { vault, store } = setup();
    const made = await vault.signUpForHost(run(), signUp());
    if (!made.ok) throw new Error(made.reason);
    expect(made.credential).toMatchObject({ label: 'Example 测试号', origins: ['https://signup.example.com'] });
    const password = made.redact[0]!.value;
    expect(password).toHaveLength(20);
    expect(store.dump()).not.toContain(password);
    expect(store.dump()).not.toContain('bot-demo@example.org');
    const [view] = await vault.list(alice);
    expect(view).toMatchObject({ status: 'signing_up', createdBy: { kind: 'bot', botId: 'bot-a', runId: 'run-1' }, policy: { bots: ['bot-a'] } });

    // The Run that made it fills it without a card; another Run of the same Bot cannot, nor can it list it.
    expect(await vault.fillForHost(run(), made.credential.id, 'password', 'https://signup.example.com/join')).toEqual({ ok: true, value: password });
    expect(await vault.fillForHost(run({ runId: 'run-2' }), made.credential.id, 'password', 'https://signup.example.com/join')).toMatchObject({ ok: false, reason: expect.stringContaining('只有建它的那个 Run') });
    expect(await vault.listForRun(run({ runId: 'run-2' }))).toEqual([]);
    // Only into its own site.
    expect(await vault.fillForHost(run(), made.credential.id, 'password', 'https://elsewhere.test/')).toMatchObject({ ok: false });
  });

  it('refuses a group it cannot read, borrowed Bots, plain http and a fourth account in one Run', async () => {
    const { vault } = setup();
    expect(await vault.signUpForHost(run({ roomId: 'room-1' }), signUp())).toMatchObject({ ok: false, reason: '现在查不到这个群，先不用频道凭据' });
    expect(await vault.signUpForHost(run({ requester: 'bob' }), signUp())).toMatchObject({ ok: false, reason: '别人借用 Bot 的对话里不能注册账号' });
    expect(await vault.signUpForHost(run(), signUp({ origin: 'http://signup.example.com/' }))).toMatchObject({ ok: false, reason: '只能在 https 的网站上注册' });
    expect(await vault.signUpForHost(run(), signUp({ username: '  ' }))).toMatchObject({ ok: false });
    // The card named the site the call opened: a click to another site on the allowlist cannot take the account there.
    expect(await vault.signUpForHost(run(), signUp({ asked: 'https://example.com/', origin: 'https://other.test/join' })))
      .toMatchObject({ ok: false, reason: expect.stringContaining('不是这次调用打开的网站') });
    expect((await vault.signUpForHost(run({ runId: 'run-3' }), signUp({ asked: 'https://www.example.com/start' }))).ok).toBe(true);
    for (let index = 0; index < SIGN_UPS_PER_RUN; index++) expect((await vault.signUpForHost(run(), signUp({ label: `号 ${index}` }))).ok).toBe(true);
    expect(await vault.signUpForHost(run(), signUp())).toMatchObject({ ok: false, reason: `一个 Run 最多注册 ${SIGN_UPS_PER_RUN} 个账号` });
    // Another Run starts its own count.
    expect((await vault.signUpForHost(run({ runId: 'run-2' }), signUp())).ok).toBe(true);
  });

  it('once it works: the same domain joins the sites, another waits for 「加上」, helpers are kept, and the Bot may go on using it', async () => {
    const { vault } = setup();
    const made = await vault.signUpForHost(run(), signUp());
    if (!made.ok) throw new Error(made.reason);
    const id = made.credential.id;
    const done = await vault.signedUpForHost(run(), id, { origin: 'https://app.example.com/welcome', hosts: ['signup.example.com', 'app.example.com', 'static.example.com', 'cdn.tracker.test', '10.0.0.1', 'Bad Host'] });
    expect(done).toMatchObject({ ok: true, credential: { origins: ['https://signup.example.com', 'https://app.example.com'] } });
    if (!done.ok) throw new Error(done.reason);
    // The site's own helper first; an address or a broken name is not a host.
    expect(done.credential.auxiliaryHosts).toEqual(['static.example.com', 'cdn.tracker.test']);
    const [view] = await vault.list(alice);
    expect(view).toMatchObject({ status: 'active' });
    expect(view!.suggestedOrigins).toBeUndefined();
    // A later Run of the same Bot uses it without a card (§5.3: the grant goes with the account).
    expect(await vault.check(run({ runId: 'run-9' }), id)).toEqual({ ok: true, via: 'lasting' });

    // Ending on another domain (a sign-in service, a page that set a cookie after a redirect): not added.
    const other = await vault.signUpForHost(run(), signUp({ label: '第二个' }));
    if (!other.ok) throw new Error(other.reason);
    const crossed = await vault.signedUpForHost(run(), other.credential.id, { origin: 'https://auth.example-id.com/done' });
    expect(crossed).toMatchObject({ ok: true, suggested: 'https://auth.example-id.com', credential: { origins: ['https://signup.example.com'] } });
    expect(await vault.fillForHost(run(), other.credential.id, 'password', 'https://auth.example-id.com/login'))
      .toMatchObject({ ok: false, reason: 'auth.example-id.com 还没加到这个账号上，等主人在设置里加' });
    const added = await vault.addSuggestedOrigin(alice, other.credential.id, { origin: 'https://auth.example-id.com' });
    expect(added.origins).toEqual(['https://signup.example.com', 'https://auth.example-id.com']);
    expect(added.suggestedOrigins).toBeUndefined();
    // §7: saying yes to it is not a change of sites: the Bot keeps its permission.
    expect(await vault.check(run({ runId: 'run-9' }), other.credential.id)).toEqual({ ok: true, via: 'lasting' });
    await expect(vault.addSuggestedOrigin(alice, other.credential.id, { origin: 'https://auth.example-id.com' })).rejects.toThrow('不在待加的名单里');
    await expect(vault.addSuggestedOrigin({ owner: 'bob', tenantId: 'team-a' }, other.credential.id, { origin: 'https://x.test' })).rejects.toThrow('没有这条凭据');
  });

  it('answers the same when the first answer was lost, writes a permission that is missing, and never gives back one the owner withdrew', async () => {
    const { store, vault } = setup();
    const made = await vault.signUpForHost(run(), signUp());
    if (!made.ok) throw new Error(made.reason);
    const id = made.credential.id;
    const landing = { origin: 'https://auth.example-id.com/done' };
    // The account became usable, then writing the permission failed.
    vi.spyOn(store, 'addGrant').mockRejectedValueOnce(new Error('connection lost'));
    await expect(vault.signedUpForHost(run(), id, landing)).rejects.toThrow('connection lost');
    expect(await store.grants('team-a', id)).toEqual([]);
    expect(await vault.signedUpForHost(run(), id, landing)).toMatchObject({ ok: true, suggested: 'https://auth.example-id.com', credential: { id } });
    expect(await vault.signedUpForHost(run(), id, landing)).toMatchObject({ ok: true });
    expect(await store.grants('team-a', id)).toHaveLength(1);
    expect((await vault.list(alice))[0]!.suggestedOrigins).toEqual(['https://auth.example-id.com']);
    // Another Run has nothing to say about it.
    expect(await vault.signedUpForHost(run({ runId: 'run-2' }), id, landing)).toMatchObject({ ok: false });
    await vault.revokeGrant(alice, id, (await store.grants('team-a', id))[0]!.id);
    expect(await vault.signedUpForHost(run(), id, landing)).toMatchObject({ ok: true });
    expect((await store.grants('team-a', id)).every(grant => grant.revokedAt)).toBe(true);
  });

  it('tells the owner by push about a site waiting for 「加上」, until it is added', async () => {
    const { vault } = setup();
    const app = buildApp({ repository: new InMemoryRunRepository(), principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] } }, credentials: { vault } });
    try {
      const made = await vault.signUpForHost(run(), signUp());
      if (!made.ok) throw new Error(made.reason);
      expect(await app.aeeisPushMessages!(alice)).toEqual([]);
      await vault.signedUpForHost(run(), made.credential.id, { origin: 'https://auth.example-id.com/done' });
      expect(await app.aeeisPushMessages!(alice)).toEqual([expect.objectContaining({ kind: 'credential_site', url: '/#settings=logins', title: '「Example 测试号」注册时到了另一个网站', body: expect.stringContaining('auth.example-id.com') })]);
      expect(await app.aeeisPushMessages!({ owner: 'bob', tenantId: 'team-a' })).toEqual([]);
      // A read that fails is not 「nothing waiting」: the pump would forget this push and send it again.
      vi.spyOn(vault, 'list').mockRejectedValueOnce(new Error('connection lost'));
      await expect(app.aeeisPushMessages!(alice)).rejects.toThrow('connection lost');
      await vault.addSuggestedOrigin(alice, made.credential.id, { origin: 'https://auth.example-id.com' });
      expect(await app.aeeisPushMessages!(alice)).toEqual([]);
    } finally { await app.close(); }
  });

  it('a sign-up whose Run ended waits for the owner: nobody uses it, 「留下」 makes it usable, 30 days without an answer deletes it', async () => {
    const ended = new Set<string>();
    const { vault, clock } = setup(async (_tenant, runId) => ended.has(runId));
    const first = await vault.signUpForHost(run(), signUp());
    clock.at += 1000;
    const second = await vault.signUpForHost(run({ runId: 'run-2' }), signUp({ label: '第二个' }));
    if (!first.ok || !second.ok) throw new Error('not made');
    // The engine is not told; the settings page finds out when it reads.
    ended.add('run-1');
    expect((await vault.list(alice)).map(item => item.status)).toEqual(['unconfirmed', 'signing_up']);
    expect(await vault.check(run(), first.credential.id)).toMatchObject({ ok: false, reason: expect.stringContaining('没确认注册成功') });
    // endSignUps does the same for one Run.
    expect(await vault.endSignUps(run({ runId: 'run-2' }))).toBe(1);
    expect((await vault.list(alice)).map(item => item.status)).toEqual(['unconfirmed', 'unconfirmed']);

    const kept = await vault.keep(alice, first.credential.id);
    expect(kept.status).toBe('active');
    expect(kept.unconfirmedAt).toBeUndefined();
    expect(await vault.check(run({ runId: 'run-7' }), first.credential.id)).toEqual({ ok: true, via: 'lasting' });
    await expect(vault.keep(alice, first.credential.id)).rejects.toThrow('只有没确认注册成功的凭据');

    clock.at += (UNCONFIRMED_KEEP_DAYS + 1) * 24 * 60 * 60_000;
    expect((await vault.list(alice)).map(item => item.id)).toEqual([first.credential.id]);
  });

  it('a read error about the Run leaves the sign-up as it is', async () => {
    const { vault } = setup(async () => { throw new Error('database away'); });
    await vault.signUpForHost(run(), signUp());
    expect((await vault.list(alice))[0]!.status).toBe('signing_up');
  });
});

describe('the credential host\'s sign-up routes (§5.6)', () => {
  const subject = (extra: Partial<RunPassSubject> = {}): RunPassSubject => ({ runId: 'run-1', tenantId: 'team-a', botId: 'bot-a', botOwner: 'alice', requester: 'alice', host: 'aeeis-sandbox-2', ...extra });
  function app(egress: string[] | undefined) {
    const { vault } = setup();
    const signer = new RunPassSigner(randomBytes(32));
    const server = buildApp({
      repository: new InMemoryRunRepository(), principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] } }, credentials: { vault },
      credentialHost: { token: 'host-token-123', verifyPass: token => signer.verify(token), runActive: async () => true, signUpEgress: async () => egress },
    });
    const call = (path: string, body: unknown, pass = signer.sign(subject())) =>
      server.inject({ method: 'POST', url: `/credential-host/${path}`, headers: { authorization: 'Bearer host-token-123', [RUN_PASS_HEADER]: pass }, payload: body as Record<string, unknown> });
    return { server, vault, signer, call };
  }

  it('opens with the Run computer\'s own allowlist, makes the account, and records it working', async () => {
    const { server, signer, call } = app(['signup.example.com', '*.example.com']);
    try {
      expect((await call('signup/open', {})).json()).toEqual({ ok: true, egress: { hosts: ['signup.example.com', '*.example.com'] } });
      expect((await call('signup/open', {}, signer.sign(subject({ roomId: 'room-1' })))).json()).toMatchObject({ ok: false, reason: '现在查不到这个群，先不用频道凭据' });
      const made = (await call('signup/create', { ...signUp(), rules: { maxLength: 12 } })).json();
      expect(made).toMatchObject({ ok: true, weakPassword: true, credential: { origins: ['https://signup.example.com'] } });
      expect(made.redact[0].value).toHaveLength(12);
      expect((await call('signup/create', { ...signUp(), rules: { length: 'long' } })).statusCode).toBe(400);
      // Its browser closed before the sign-up was recognised: the next one is told to go on with it, on the same allowlist.
      const reopened = (await call('open', { credentialId: made.credential.id })).json();
      expect(reopened).toMatchObject({ ok: true, credential: { id: made.credential.id }, signUp: { egress: { hosts: ['signup.example.com', '*.example.com'] } } });
      expect(reopened.signingUp).toBeUndefined();
      const done = (await call('signup/done', { credentialId: made.credential.id, origin: 'https://signup.example.com/home', hosts: [] })).json();
      expect(done).toMatchObject({ ok: true, credential: { id: made.credential.id } });
      expect((await call('open', { credentialId: made.credential.id })).json().signUp).toBeUndefined();
      // The owner sees it, keeps nothing to decide, and 留下 is refused for an account that works.
      const listed = (await server.inject({ method: 'GET', url: '/api/credentials', headers: { authorization: 'Bearer alice' } })).json();
      expect(listed.credentials[0]).toMatchObject({ status: 'active', weakPassword: true, createdBy: { kind: 'bot' } });
      expect((await server.inject({ method: 'POST', url: `/api/credentials/${made.credential.id}/keep`, headers: { authorization: 'Bearer alice' }, payload: {} })).statusCode).toBe(409);
    } finally { await server.close(); }
  });

  it('refuses to open where the Run computer reaches the whole internet or nothing', async () => {
    const { server, call } = app(undefined);
    try { expect((await call('signup/open', {})).json()).toMatchObject({ ok: false, reason: expect.stringContaining('没有出口白名单') }); }
    finally { await server.close(); }
  });
});

describe('the card for a sign-up (§5.6)', () => {
  const step = { action: 'new_credential', label: 'Example', username: 'bot-demo@example.org', selector: '#password', confirmSelector: '#password2' };
  it('reads the site and username for the card, in fixed words', () => {
    expect(signUpOf('browser', { session: 'new', url: 'https://signup.example.com/join', steps: [step] })).toEqual({ host: 'signup.example.com', username: 'bot-demo@example.org' });
    expect(signUpOf('browser', { session: 'new', url: 'https://signup.example.com/join', steps: [] })).toBeUndefined();
    expect(signUpOf('browser', { session: `cred_${'a'.repeat(32)}`, steps: [step] })).toBeUndefined();
    expect(signUpOf('browser', { session: 'new', url: 'https://x.test/', steps: [{ ...step, username: 'a\u0000b\nc' }] })!.username).toBe('a b c');
    expect(signUpReason({ host: 'signup.example.com', username: 'bot-demo@example.org' }).split('\n')[0]).toBe('这个 Bot 想在 signup.example.com 注册账号 bot-demo@example.org');
  });
});

describe('the engine before a sign-up goes out (§5.6)', () => {
  const SIGN_UP = { session: 'new', url: 'https://signup.example.com/join', steps: [
    { action: 'type', selector: '#email', text: 'bot-demo@example.org' },
    { action: 'new_credential', label: 'Example', username: 'bot-demo@example.org', selector: '#password' },
    { action: 'click', selector: '[type=submit]' },
  ] };
  function harness(executionReview?: 'required' | 'auto' | 'yolo', lookFirst = false, allow = ['browser'], provider = 'local', roomId?: string) {
    const repository = new InMemoryRunRepository();
    const vault: RunCredentialPort = { listForRun: vi.fn(async () => []), check: vi.fn(async () => ({ ok: true as const, via: 'signing_up' as const })), grant: vi.fn() as any };
    const invoke = vi.fn<ToolGateway['invoke']>(async request => ({
      status: 'completed', output: { credentialId: `cred_${'c'.repeat(32)}`, signedUp: true, title: 'Welcome' }, outputRefs: ['page'], receipt: {
        schemaVersion: 'receipt/1', receiptId: `receipt_00000000-0000-0000-0000-${String(invoke.mock.calls.length).padStart(12, '0')}`, provider, operation: request.toolId,
        requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: ['page'], capabilitiesUsed: ['network'], startedAt: new Date().toISOString(), status: 'completed',
      },
    }));
    const tools: ToolGateway = { listTools: async () => [{ id: 'browser', version: '3', capabilities: ['network', 'write'], inputSchema: {}, outputSchema: {} }], invoke };
    const seen: unknown[][] = [];
    const judged = vi.fn();
    const complete = vi.fn(async (request: ModelRequest) => {
      const input = request.input as any;
      if (input.action) { judged(); return { value: { allow: true, reason: 'fine' } }; }
      if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Sign up', nodes: [{ id: 'join', title: 'Sign up', instruction: 'Make an account on example.com', dependsOn: [] }] } };
      if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Checked' } };
      const observations = input.observations as unknown[];
      seen.push(observations);
      if (lookFirst && observations.length === 0) return { value: { type: 'capability', toolId: 'browser', toolVersion: '3', purpose: 'Look', input: { session: 'new', url: 'https://signup.example.com/', steps: [] } } };
      if (!input.executionBudget.finalOnly && observations.length === (lookFirst ? 1 : 0)) return { value: { type: 'capability', toolId: 'browser', toolVersion: '3', purpose: 'Sign up', input: SIGN_UP } };
      const refs = (input.availableEvidenceRefs as string[]).slice(0, 1);
      return { value: { type: 'finish', title: 'Account', content: `Done. ${refs.length ? `[${refs[0]}]` : ''}`, evidenceRefs: refs, limitations: refs.length ? [] : ['No account'] } };
    });
    const model = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete };
    const engine = new AgentEngine(repository, { model, tools, executionLimits: { maxNodeIterations: 8 }, credentials: vault, ...(roomId ? { domain: { getRoomForPrincipal: async () => ({ title: '市场「周报」' }) } as any } : {}) });
    const create = () => engine.create({ goal: 'Make an account', allowedTools: ['browser'], materials: [{ title: 'Task', source: 'user-input', content: 'Sign up on example.com as bot-demo@example.org.' }],
      actionPolicy: { allow }, credentials: { botId: 'bot_1', ...(roomId ? { roomId } : {}) }, ...(executionReview ? { executionReview } : {}) } as any);
    const settle = async (id: string, answer: (ref: string) => 'once' | 'always' | 'deny' | undefined) => {
      const cards: string[] = [];
      for (let i = 0; i < 40; i++) {
        const status = await engine.advance(id);
        const current = await repository.get(id);
        const pending = current.actionApproval;
        if (status === 'needs_approval' && pending?.status === 'pending') {
          cards.push(pending.ref);
          const decision = answer(pending.ref);
          if (!decision) return { status, cards };
          await engine.command(id, 'approve-action', { idempotencyKey: pending.idempotencyKey, decision });
          continue;
        }
        if (status === 'needs_approval') {
          const plan = current.plans.at(-1)!;
          await engine.command(id, 'approve', { planHash: plan.hash, planVersion: plan.version });
          continue;
        }
        if (['succeeded', 'failed', 'unknown', 'needs_input'].includes(status)) return { status, cards };
      }
      return { status: (await repository.get(id)).status, cards };
    };
    return { repository, engine, invoke, create, settle, seen, judged };
  }

  it('asks the owner first in fixed words; a yes is for this call only and joins no standing list', async () => {
    const { repository, invoke, create, settle } = harness();
    const run = await create();
    const stopped = await settle(run.id, () => undefined);
    expect(stopped).toMatchObject({ status: 'needs_approval', cards: ['signup:signup.example.com'] });
    const waiting = await repository.get(run.id);
    expect(waiting.actionApproval!.reason.split('\n')[0]).toBe('这个 Bot 想在 signup.example.com 注册账号 bot-demo@example.org');
    expect(invoke).not.toHaveBeenCalled();

    // 「以后都允许」 cannot be had for a sign-up: it is recorded as this once.
    const result = await settle(run.id, () => 'always');
    expect(result.status).toBe('succeeded');
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]![0].input).toMatchObject({ session: 'new' });
    const done = await repository.get(run.id);
    expect(done.actionApproval).toMatchObject({ ref: 'signup:signup.example.com', status: 'approved', decision: 'once' });
    expect(JSON.stringify(done.actionPolicy)).not.toContain('signup:');
  });

  it.each([undefined, 'required', 'auto'] as const)('asks once, not twice, after outside text entered the Run, and says so on that card (%s)', async review => {
    const { repository, invoke, create, settle } = harness(review, true);
    const run = await create();
    const refs: string[] = [];
    const stopped = await settle(run.id, ref => { refs.push(ref); return ref.startsWith('signup:') ? undefined : 'once'; });
    expect(stopped.status).toBe('needs_approval');
    expect(refs.filter(ref => ref.startsWith('signup:'))).toEqual(['signup:signup.example.com']);
    const waiting = (await repository.get(run.id)).actionApproval!;
    expect(waiting.reason.split('\n')[0]).toBe('这个 Bot 想在 signup.example.com 注册账号 bot-demo@example.org');
    expect(waiting.reason.split('\n')[2]).toContain('读过外面来的文字');
    expect(invoke).toHaveBeenCalledTimes(1);
    // One yes sends this call: no general 「browser」 card before or after it.
    const result = await settle(run.id, () => 'once');
    expect(result).toMatchObject({ status: 'succeeded', cards: ['signup:signup.example.com'] });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect((await repository.get(run.id)).events.filter(item => item.type === 'action.approval_requested')).toHaveLength(1);
  });

  it.each(['local', LOCAL_TOOLS_PROVIDER])('says outside text was read also when the browser is not on the allow list, as a Run in a chat has it (%s)', async provider => {
    const { repository, create, settle } = harness('required', true, [], provider);
    const run = await create();
    expect(await settle(run.id, ref => ref.startsWith('signup:') ? undefined : 'once')).toEqual({ status: 'needs_approval', cards: ['browser@3', 'signup:signup.example.com'] });
    expect((await repository.get(run.id)).actionApproval!.reason.split('\n')[2]).toContain('读过外面来的文字');
  });

  it('gives no such warning when the Run has read nothing yet', async () => {
    const { repository, create, settle } = harness('required', false, [], LOCAL_TOOLS_PROVIDER);
    const run = await create();
    await settle(run.id, () => undefined);
    expect((await repository.get(run.id)).actionApproval!.reason.split('\n')).toHaveLength(2);
  });

  it('tells the Bot when the owner says no, and sends nothing', async () => {
    const { repository, invoke, create, settle, seen } = harness();
    const run = await create();
    expect((await settle(run.id, () => 'deny')).status).toBe('succeeded');
    expect(invoke).not.toHaveBeenCalled();
    expect(JSON.stringify(seen.at(-1))).toContain('The owner did not allow signing up on signup.example.com');
    expect((await repository.get(run.id)).actionApproval).toMatchObject({ status: 'denied', decision: 'deny' });
  });

  it('does not ask a Bot that may act on its own', async () => {
    const { invoke, create, settle } = harness('yolo');
    const run = await create();
    const result = await settle(run.id, () => 'once');
    expect(result.cards.filter(ref => ref.startsWith('signup:'))).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'required', 'auto', 'yolo'] as const)('always asks once for a group\'s account, naming the group, whatever the Bot may do on its own (§7.3, %s)', async review => {
    for (const allow of [['browser'], []]) {
      const { repository, invoke, create, settle, judged } = harness(review, false, allow, 'local', 'room-1');
      const run = await create();
      expect(await settle(run.id, () => undefined)).toEqual({ status: 'needs_approval', cards: ['signup:signup.example.com'] });
      const reason = (await repository.get(run.id)).actionApproval!.reason;
      expect(reason.split('\n')[0]).toBe('这个 Bot 想给「市场「周报」群在 signup.example.com 注册账号 bot-demo@example.org');
      expect(reason).toContain('存进这个群的「频道凭据」');
      expect(invoke).not.toHaveBeenCalled();
      expect(await settle(run.id, () => 'once')).toEqual({ status: 'succeeded', cards: ['signup:signup.example.com'] });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(judged).not.toHaveBeenCalled();
    }
  });

  it('sends nothing for a group when the owner says no (§7.3)', async () => {
    const { invoke, create, settle } = harness('yolo', false, ['browser'], 'local', 'room-1');
    const run = await create();
    expect((await settle(run.id, () => 'deny')).status).toBe('succeeded');
    expect(invoke).not.toHaveBeenCalled();
  });
});
