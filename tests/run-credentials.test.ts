import { runContext } from '../src/credential-host-api.js';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';
import type { ToolGateway } from '../src/integrations.js';
import type { RunUseContext, UseDecision } from '../src/credential-vault.js';
import { approvalReason, browserSession, credentialOfRef, credentialRef, runPassIssuer, runUseContext, type RunCredentialPort, missingToolGuidance } from '../src/runtime/run-credentials.js';
import { RunPassSigner } from '../src/run-pass.js';
import { InMemoryActionPolicyStore } from '../src/action-policy-store.js';
import { explainRun } from '../src/runtime/explanation.js';
import { randomBytes } from 'node:crypto';

const CRED = `cred_${'a'.repeat(32)}`;

function fakeVault(options: { refuse?: string; failCheck?: boolean; lastingFails?: boolean; grantDown?: boolean } = {}) {
  const grants: Array<{ id: string; kind: 'lasting' | 'run'; runId: string }> = [];
  const port: RunCredentialPort = {
    listForRun: vi.fn(async () => [{ id: CRED, label: 'GitHub 工作号', origins: ['https://github.com'], usernameHint: 'l***', hasTotp: true }]),
    check: vi.fn(async (run: RunUseContext, id: string): Promise<UseDecision> => {
      if (options.failCheck) throw new Error('vault down');
      if (options.refuse) return { ok: false, needsApproval: false, reason: options.refuse };
      const grant = grants.find(item => item.id === id && (item.kind === 'lasting' || item.runId === run.runId));
      return grant ? { ok: true, via: grant.kind } : { ok: false, needsApproval: true, reason: '这个 Bot 第一次用这条凭据，要主人允许' };
    }),
    grant: vi.fn(async (_scope, id: string, run: RunUseContext, kind: 'lasting' | 'run') => {
      if (options.grantDown) throw new Error('connection reset');
      if (kind === 'lasting' && options.lastingFails) throw Object.assign(new Error('这条凭据每个 Run 都要主人允许'), { status: 409 });
      grants.push({ id, kind, runId: run.runId });
      return { id: `grant_${grants.length}` } as any;
    }),
  };
  return { port, grants };
}

function harness(vault?: RunCredentialPort, actionPolicies?: InMemoryActionPolicyStore) {
  const repository = new InMemoryRunRepository();
  const invoke = vi.fn<ToolGateway['invoke']>(async request => ({ status: 'completed',
    output: { title: 'Dashboard', text: 'Signed in' }, outputRefs: ['page'], receipt: {
      schemaVersion: 'receipt/1', receiptId: `receipt_00000000-0000-0000-0000-${String(invoke.mock.calls.length).padStart(12, '0')}`, provider: 'local', operation: request.toolId,
      requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: ['page'], capabilitiesUsed: ['network'],
      startedAt: new Date().toISOString(), status: 'completed',
    } }));
  const tools: ToolGateway = { listTools: async () => [{ id: 'browser', version: '3', capabilities: ['network', 'write'], inputSchema: {}, outputSchema: {} }], invoke };
  const prompts: string[] = [];
  const complete = vi.fn(async (request: ModelRequest) => {
    const input = request.input as any;
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Sign in', nodes: [{ id: 'login', title: 'Sign in', instruction: 'Sign in to GitHub', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Checked' } };
    prompts.push(request.system);
    const seen = input.observations.length;
    if (seen === 0 && !input.executionBudget.finalOnly) return { value: { type: 'tool', tool: 'credentials.list' } };
    if (seen === 1 && !input.executionBudget.finalOnly) {
      return { value: { type: 'capability', toolId: 'browser', toolVersion: '3', purpose: 'Sign in to GitHub', input: { session: CRED, url: 'https://github.com/login', steps: [{ action: 'sign_in' }] } } };
    }
    const refs = (input.availableEvidenceRefs as string[]).slice(0, 1);
    return { value: { type: 'finish', title: 'Sign-in', content: `Done. [${refs[0]}]`, evidenceRefs: refs, limitations: invoke.mock.calls.length ? [] : ['Did not sign in.'] } };
  });
  const model = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete };
  const engine = new AgentEngine(repository, { model, tools, executionLimits: { maxNodeIterations: 4 }, ...(vault ? { credentials: vault } : {}), ...(actionPolicies ? { actionPolicies } : {}) });
  const materials = [{ title: 'Task', source: 'user-input', content: 'Sign in to GitHub and check the dashboard.' }];
  const create = () => engine.create({ goal: 'Sign in to GitHub', allowedTools: ['browser'], materials, actionPolicy: { allow: ['browser'] }, credentials: { botId: 'bot_1' } } as any);
  const settle = async (id: string) => {
    for (let i = 0; i < 30; i++) {
      const status = await engine.advance(id);
      if (['succeeded', 'failed', 'unknown', 'needs_approval'].includes(status)) {
        const run = await repository.get(id);
        if (status === 'needs_approval' && !run.actionApproval && run.plans.at(-1)) {
          const plan = run.plans.at(-1)!;
          await engine.command(id, 'approve', { planHash: plan.hash, planVersion: plan.version });
          continue;
        }
        return status;
      }
    }
    return (await repository.get(id)).status;
  };
  return { repository, engine, invoke, create, settle, prompts };
}

describe('run credential helpers', () => {
  it('reads the session only from a browser call and the id only from a credential ref', () => {
    expect(browserSession('browser', { session: CRED })).toBe(CRED);
    expect(browserSession('web-fetch', { session: CRED })).toBeUndefined();
    expect(browserSession('browser', { url: 'https://x.test' })).toBeUndefined();
    expect(credentialOfRef(credentialRef(CRED))).toBe(CRED);
    expect(credentialOfRef('credential:../etc')).toBeUndefined();
    expect(credentialOfRef('browser@3')).toBeUndefined();
  });

  it('gives a Run a vault identity only when it carries credentials', () => {
    expect(runUseContext({ id: 'run_1', owner: 'u1', tenantId: 't1' })).toBeUndefined();
    expect(runUseContext({ id: 'run_1', owner: 'u1', tenantId: 't1', credentials: { botId: 'bot_1' } }))
      .toEqual({ tenantId: 't1', runId: 'run_1', botId: 'bot_1', botOwner: 'u1', requester: 'u1' });
    // §7 (6b): a task handed out in a group names its group; only the group's owner hands out work, in their own chat.
    expect(runUseContext({ id: 'run_1', owner: 'u1', tenantId: 't1', credentials: { botId: 'bot_1', roomId: 'room_1' } }))
      .toEqual({ tenantId: 't1', runId: 'run_1', botId: 'bot_1', botOwner: 'u1', requester: 'u1', roomId: 'room_1' });
  });

  it('words the card from the vault, never the model', () => {
    expect(approvalReason({ label: 'GitHub 工作号', origins: ['https://github.com'] }).split('\n')[0]).toBe('这个 Bot 想用「GitHub 工作号」登录 github.com');
    expect(approvalReason(undefined)).toBe('这个 Bot 想用你存的一个登录');
    // §7 (6b): in a group the card names the group, and 「允许」 covers that group only. A name cannot close the quote.
    const inGroup = approvalReason({ label: 'GitHub 工作号', origins: ['https://github.com'] }, '市场」周报\n');
    expect(inGroup.split('\n')).toEqual(['这个 Bot 想在「市场 周报」群里用「GitHub 工作号」登录 github.com', expect.stringContaining('允许：以后这个 Bot 在这个群里用它不再问')]);
    expect(approvalReason(undefined, '')).toBe('这个 Bot 想在「一个群」群里用你存的一个登录');
  });
});

describe('the Run pass', () => {
  const signer = new RunPassSigner(randomBytes(32));
  const runs: Record<string, any> = {
    live: { id: 'run_live', owner: 'alice', tenantId: 'team-a', status: 'running', credentials: { botId: 'bot_1' } },
    plain: { id: 'run_plain', owner: 'alice', tenantId: 'team-a', status: 'running' },
    group: { id: 'run_group', owner: 'alice', tenantId: 'team-a', status: 'running', credentials: { botId: 'bot_1', roomId: 'room_1' } },
    over: { id: 'run_over', owner: 'alice', tenantId: 'team-a', status: 'succeeded', credentials: { botId: 'bot_1' } },
  };
  const issue = runPassIssuer(async id => { const run = runs[id]; if (!run) throw new Error('Unknown run'); return run; }, subject => signer.sign(subject));

  it('names the Run, its Bot, its owner and the sandbox host, and verifies', async () => {
    const pass = await issue('live', 'aeeis-sandbox-2');
    expect(signer.verify(pass)).toMatchObject({ runId: 'run_live', tenantId: 'team-a', botId: 'bot_1', botOwner: 'alice', requester: 'alice', host: 'aeeis-sandbox-2' });
    expect(signer.verify(pass).roomId).toBeUndefined();
    // §7 (6b): a group Run's pass names the group, so the credential host's every use is checked for it.
    const group = signer.verify(await issue('group', 'aeeis-sandbox-2'));
    expect(group).toMatchObject({ runId: 'run_group', roomId: 'room_1' });
    expect(runContext(group)).toMatchObject({ roomId: 'room_1', botOwner: 'alice' });
  });

  it('is never issued for a Run without saved logins or one that has ended', async () => {
    await expect(issue('plain', 'h')).rejects.toThrow('cannot use saved logins');
    await expect(issue('over', 'h')).rejects.toThrow('has ended');
    await expect(issue('missing', 'h')).rejects.toThrow('Unknown run');
  });
});

describe('saved logins in the engine', () => {
  it('lists credentials without values and holds the first sign-in for the owner; 允许 records a lasting grant', async () => {
    const vault = fakeVault();
    const h = harness(vault.port);
    const run = await h.create();
    expect(await h.settle(run.id)).toBe('needs_approval');
    const waiting = await h.repository.get(run.id);
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.prompts[0]).toContain('Saved logins');
    const listed = waiting.steps.flatMap(step => step.observations).find(item => item.tool === 'credentials.list');
    expect(JSON.stringify(listed)).toContain(CRED);
    expect(JSON.stringify(listed)).not.toMatch(/password"\s*:/);
    expect(waiting.actionApproval).toMatchObject({ status: 'pending', ref: credentialRef(CRED) });
    expect(waiting.actionApproval!.reason).toContain('GitHub 工作号');
    expect(waiting.events.find(item => item.type === 'action.approval_requested')?.data).toMatchObject({ rule: 'credential' });

    await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'always' });
    expect(vault.port.grant).toHaveBeenCalledWith({ owner: run.owner, tenantId: 'local' }, CRED, expect.objectContaining({ runId: run.id, botId: 'bot_1' }), 'lasting');
    expect(await h.settle(run.id)).toBe('succeeded');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.invoke.mock.calls[0]![0].input).toMatchObject({ session: CRED });
    // A credential answer never widens the Run's action policy.
    expect((await h.repository.get(run.id)).actionPolicy).toEqual({ allow: ['browser'], block: [] });
  });

  it('keeps a credential answer off the owner\'s standing action list, and explains the card in its own words', async () => {
    const vault = fakeVault();
    const policies = new InMemoryActionPolicyStore();
    const h = harness(vault.port, policies);
    const run = await h.create();
    await h.settle(run.id);
    const waiting = await h.repository.get(run.id);
    const attention = explainRun(waiting).attention;
    expect(attention.nextAction).toContain('允许、只允许这一次或拒绝');
    expect(attention.nextAction).not.toContain('阻止');
    expect(attention.nextAction).toContain('GitHub 工作号');
    await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'always' });
    expect((await policies.get({ owner: run.owner, tenantId: 'local' })).allow).toEqual([]);
    expect((await h.repository.get(run.id)).actionApproval).toMatchObject({ status: 'approved', decision: 'always' });
  });

  it('offers nothing about saved logins on a host that cannot use them', async () => {
    const vault = fakeVault();
    vault.port.ready = vi.fn(async () => false);
    const h = harness(vault.port);
    const run = await h.create();
    expect(await h.settle(run.id)).toBe('succeeded');
    const finished = await h.repository.get(run.id);
    expect(h.prompts.some(prompt => prompt.includes('Saved logins'))).toBe(false);
    expect(finished.actionApproval).toBeUndefined();
    expect(vault.port.check).not.toHaveBeenCalled();
    expect(vault.port.grant).not.toHaveBeenCalled();
    expect(h.invoke).not.toHaveBeenCalled();
    expect(JSON.stringify(finished.steps.flatMap(step => step.observations))).toContain('credentials_unavailable');
  });

  it('records 只允许这一次 as a grant for this Run only', async () => {
    const vault = fakeVault();
    const h = harness(vault.port);
    const run = await h.create();
    await h.settle(run.id);
    const waiting = await h.repository.get(run.id);
    await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'once' });
    expect(vault.grants).toEqual([{ id: CRED, kind: 'run', runId: run.id }]);
    expect(await h.settle(run.id)).toBe('succeeded');
    expect(h.invoke).toHaveBeenCalledTimes(1);
  });

  it('takes 允许 as this Run only when the vault refuses a lasting grant', async () => {
    const vault = fakeVault({ lastingFails: true });
    const h = harness(vault.port);
    const run = await h.create();
    await h.settle(run.id);
    const waiting = await h.repository.get(run.id);
    await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'always' });
    expect(vault.grants).toEqual([{ id: CRED, kind: 'run', runId: run.id }]);
    // What was granted is recorded, so the page can say it was this Run only.
    expect((await h.repository.get(run.id)).actionApproval).toMatchObject({ status: 'approved', decision: 'once' });
    expect(await h.settle(run.id)).toBe('succeeded');
  });

  it('does not quietly downgrade 允许 when the vault fails, and leaves the card up', async () => {
    const vault = fakeVault({ grantDown: true });
    const h = harness(vault.port);
    const run = await h.create();
    await h.settle(run.id);
    const waiting = await h.repository.get(run.id);
    await expect(h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'always' })).rejects.toThrow('connection reset');
    expect(vault.port.grant).toHaveBeenCalledTimes(1);
    expect((await h.repository.get(run.id)).actionApproval).toMatchObject({ status: 'pending' });
  });

  it('tells the model when the owner says no, and runs nothing', async () => {
    const vault = fakeVault();
    const h = harness(vault.port);
    const run = await h.create();
    await h.settle(run.id);
    const waiting = await h.repository.get(run.id);
    await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'deny' });
    expect(vault.port.grant).not.toHaveBeenCalled();
    expect(await h.settle(run.id)).toBe('succeeded');
    expect(h.invoke).not.toHaveBeenCalled();
    const observations = (await h.repository.get(run.id)).steps.flatMap(step => step.observations);
    expect(JSON.stringify(observations)).toContain('did not allow this Bot to use the saved login');
  });

  it.each([
    ['refuses the credential', { refuse: '这条凭据不在这个工作区' }, 'credential_refused'],
    ['is down', { failCheck: true }, 'credentials_unavailable'],
  ])('drops the call with a recoverable observation when the vault %s', async (_label, options, errorCode) => {
    const vault = fakeVault(options);
    const h = harness(vault.port);
    const run = await h.create();
    expect(await h.settle(run.id)).toBe('succeeded');
    expect(h.invoke).not.toHaveBeenCalled();
    const finished = await h.repository.get(run.id);
    expect(finished.actionApproval).toBeUndefined();
    expect(JSON.stringify(finished.steps.flatMap(step => step.observations))).toContain(errorCode);
  });

  it('refuses saved logins in a Run without a vault', async () => {
    const h = harness();
    const run = await h.create();
    expect(await h.settle(run.id)).toBe('succeeded');
    expect(h.invoke).not.toHaveBeenCalled();
    expect(JSON.stringify((await h.repository.get(run.id)).steps.flatMap(step => step.observations))).toContain('credentials_unavailable');
  });
});

describe('API keys in the engine (§6)', () => {
  const KEY_A = `cred_${'b'.repeat(32)}`, KEY_B = `cred_${'c'.repeat(32)}`;
  function keyHarness(keys: string[], options: { tools?: string[]; problemOnce?: string; problemAlways?: boolean; autoReview?: boolean; room?: string } = {}) {
    const vault = fakeVault();
    vi.mocked(vault.port.listForRun).mockImplementation(async () => [
      { id: CRED, label: 'GitHub 工作号', kind: 'login', origins: ['https://github.com'], hasTotp: true },
      { id: KEY_A, label: 'GitHub 只读', kind: 'api_key', origins: ['https://api.github.com'], hasTotp: false, changes: false, git: { host: 'https://github.com', repos: ['x2v-co/aeeis'] } },
      { id: KEY_B, label: 'Linear', kind: 'api_key', origins: ['https://api.linear.app'], hasTotp: false, changes: true },
    ]);
    const repository = new InMemoryRunRepository();
    const tool = (options.tools ?? ['shell'])[0]!;
    const invoke = vi.fn<ToolGateway['invoke']>(async request => ({ status: 'completed', output: { stdout: '{"login":"x"}' }, outputRefs: ['out'], receipt: {
      schemaVersion: 'receipt/1', receiptId: 'receipt_00000000-0000-0000-0000-000000000001', provider: 'local', operation: request.toolId, requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: ['out'], capabilitiesUsed: ['network'], startedAt: new Date().toISOString(), status: 'completed' } }));
    let problems = options.problemOnce ? 1 : 0;
    const tools: ToolGateway = { inputProblem: () => options.problemAlways || problems-- > 0 ? options.problemOnce : undefined, listTools: async () => (options.tools ?? ['shell']).map(id => ({ id, version: '3', capabilities: ['network', 'write'], inputSchema: {}, outputSchema: {} })), invoke };
    const prompts: string[] = [];
    const reviews: ModelRequest[] = [];
    const plans: string[] = [];
    const complete = vi.fn(async (request: ModelRequest) => {
      const input = request.input as any;
      if (request.system.includes('You review one external side effect')) { reviews.push(request); return { value: { allow: true, reason: 'Reading the API is the step' } }; }
      if (request.system.includes('Plan a real deliverable')) plans.push(request.system);
      if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Call it', nodes: [{ id: 'call', title: 'Call', instruction: 'Call the API', dependsOn: [] }] } };
      if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Checked' } };
      prompts.push(request.system);
      if (!input.observations.length && !input.executionBudget.finalOnly) return { value: { type: 'tool', tool: 'credentials.list' } };
      if (!input.observations.some((item: any) => item.tool === tool && item.result?.error?.errorCode !== 'invalid_input') && !input.executionBudget.finalOnly) return { value: { type: 'capability', toolId: tool, toolVersion: '3', purpose: 'Read', input: tool === 'browser' ? { session: CRED } : { command: 'curl x', keys } } };
      const refs = (input.availableEvidenceRefs as string[]).slice(0, 1);
      return { value: { type: 'finish', title: 'Done', content: `Done. [${refs[0]}]`, evidenceRefs: refs, limitations: ['x'] } };
    });
    const engine = new AgentEngine(repository, { model: { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete }, tools, executionLimits: { maxNodeIterations: 4 }, credentials: vault.port,
      // §7 (6b): the card reads the group's name as the Run's owner.
      ...(options.room ? { domain: { getRoomForPrincipal: vi.fn(async (roomId: string) => ({ id: roomId, title: '市场周报' })) } as any } : {}) });
    const settle = async (id: string) => {
      for (let i = 0; i < 30; i++) {
        const status = await engine.advance(id);
        const run = await repository.get(id);
        if (status === 'needs_approval' && !run.actionApproval) { const plan = run.plans.at(-1)!; await engine.command(id, 'approve', { planHash: plan.hash, planVersion: plan.version }); continue; }
        if (status === 'needs_approval' && run.actionApproval?.status !== 'pending') { const plan = run.plans.at(-1)!; await engine.command(id, 'approve', { planHash: plan.hash, planVersion: plan.version }); continue; }
        if (['succeeded', 'failed', 'unknown', 'needs_approval'].includes(status)) return status;
      }
      return (await repository.get(id)).status;
    };
    const create = () => engine.create({ goal: 'Call GitHub', allowedTools: options.tools ?? ['shell'], materials: [{ title: 'T', source: 'user-input', content: 'Call it' }], ...(options.autoReview ? { executionReview: 'auto' } : { actionPolicy: { allow: options.tools ?? ['shell'] } }), credentials: { botId: 'bot_1', ...(options.room ? { roomId: options.room } : {}) } } as any);
    return { vault, repository, engine, invoke, prompts, plans, reviews, settle, create };
  }
  const listing = (run: any) => run.steps.flatMap((step: any) => step.observations).find((item: any) => item.tool === 'credentials.list').result;

  it('names the group on the card of a group Run, read as the Run\'s owner (§7, 6b)', async () => {
    const h = keyHarness([KEY_A], { room: 'room_1' });
    const run = await h.create();
    expect(await h.settle(run.id)).toBe('needs_approval');
    const waiting = await h.repository.get(run.id);
    expect(waiting.actionApproval?.reason?.split('\n')[0]).toBe('这个 Bot 想在「市场周报」群里用「GitHub 只读」调用 api.github.com，也用 git 访问 github.com');
    expect(vi.mocked(h.vault.port.check).mock.calls[0]![0]).toMatchObject({ roomId: 'room_1', botId: 'bot_1' });
  });

  it('asks for each key on its own card before the command runs, and runs it once', async () => {
    const h = keyHarness([KEY_A, KEY_B]);
    const run = await h.create();
    expect(await h.settle(run.id)).toBe('needs_approval');
    let waiting = await h.repository.get(run.id);
    expect(listing(waiting)).toMatchObject({ credentials: [], keys: [{ id: KEY_A, host: 'api.github.com', url: `http://aeeis-proxy:3130/key/${KEY_A}`, changes: false, git: { host: 'github.com', repos: [{ repo: 'x2v-co/aeeis', url: `http://aeeis-proxy:3130/git/${KEY_A}/x2v-co/aeeis.git` }] } }, { id: KEY_B, changes: true }] });
    expect(listing(waiting).keys[1]).not.toHaveProperty('git');
    expect(h.prompts[0]).toContain('git clone <git url>');
    expect(h.prompts[0]).toContain('API keys: this Run');
    expect(h.prompts[0]).not.toContain('Saved logins: this Run');
    expect(waiting.actionApproval).toMatchObject({ ref: credentialRef(KEY_A), reason: expect.stringContaining('调用 api.github.com') });
    expect(explainRun(waiting).attention.nextAction).toContain('API Key');
    await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'always' });
    expect(await h.settle(run.id)).toBe('needs_approval');
    waiting = await h.repository.get(run.id);
    expect(waiting.actionApproval).toMatchObject({ ref: credentialRef(KEY_B), reason: expect.stringContaining('能改东西') });
    expect(h.invoke).not.toHaveBeenCalled();
    await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'once' });
    expect(await h.settle(run.id)).toBe('succeeded');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.vault.grants.map(grant => [grant.id, grant.kind])).toEqual([[KEY_A, 'lasting'], [KEY_B, 'run']]);
  });

  it('tells the automatic review that a key’s relay URL is the key’s own host, so it is not taken for a detour', async () => {
    const h = keyHarness([KEY_A], { autoReview: true });
    const run = await h.create();
    for (let i = 0; i < 5; i++) {
      if (await h.settle(run.id) !== 'needs_approval') break;
      const waiting = await h.repository.get(run.id);
      await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'once' });
    }
    expect((await h.repository.get(run.id)).status).toBe('succeeded');
    expect(h.reviews).toHaveLength(1);
    const [review] = h.reviews;
    expect(review!.system).toContain('relayUrl');
    expect(review!.system).toContain('not another host');
    expect((review!.input as any).action.keyRelays).toEqual([{ id: KEY_A, name: 'GitHub 只读', host: 'api.github.com', relayUrl: `http://aeeis-proxy:3130/key/${KEY_A}`, changes: false, git: { host: 'github.com', repos: [{ repo: 'x2v-co/aeeis', url: `http://aeeis-proxy:3130/git/${KEY_A}/x2v-co/aeeis.git` }] } }]);
    expect(review!.system).toContain('git url listed under a key');
    expect(JSON.stringify(review!.input)).not.toContain(KEY_B);
    expect(h.invoke).toHaveBeenCalledTimes(1);
  });

  it('leaves the automatic review as it was for a call that lists no keys', async () => {
    const h = keyHarness([], { autoReview: true });
    const run = await h.create();
    for (let i = 0; i < 5; i++) {
      if (await h.settle(run.id) !== 'needs_approval') break;
      const waiting = await h.repository.get(run.id);
      await h.engine.command(run.id, 'approve-action', { idempotencyKey: waiting.actionApproval!.idempotencyKey, decision: 'once' });
    }
    expect(h.reviews).toHaveLength(1);
    expect(h.reviews[0]!.system).not.toContain('relayUrl');
    expect((h.reviews[0]!.input as any).action).not.toHaveProperty('keyRelays');
  });

  it('sends arguments the tool would refuse back to the model before anyone is asked', async () => {
    const h = keyHarness([KEY_A], { problemOnce: 'Invalid tool arguments: command: Required' });
    const run = await h.create();
    await h.settle(run.id);
    const waiting = await h.repository.get(run.id);
    const asked = waiting.events.filter(item => item.type === 'action.approval_requested');
    expect(asked).toHaveLength(1);
    expect(waiting.actionApproval).toMatchObject({ ref: credentialRef(KEY_A), status: 'pending' });
    expect(JSON.stringify(waiting.steps.flatMap(step => step.observations))).toContain('Invalid tool arguments: command: Required. Nothing was run');
    expect(waiting.events.find(item => item.type === 'tool.failed_recoverable')?.data).toMatchObject({ errorCode: 'invalid_input' });
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('never asks for a model that keeps getting the arguments wrong, and ends within the Run’s limits', async () => {
    const h = keyHarness([KEY_A], { problemOnce: 'Invalid tool arguments: command: Required', problemAlways: true });
    const run = await h.create();
    expect(['succeeded', 'failed']).toContain(await h.settle(run.id));
    const ended = await h.repository.get(run.id);
    expect(ended.events.filter(item => item.type === 'action.approval_requested')).toHaveLength(0);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it('tells the planner which credentials its steps can use, and only those', async () => {
    const h = keyHarness([KEY_A]);
    await h.settle((await h.create()).id);
    expect(h.plans[0]).toContain('"name":"GitHub 只读"');
    expect(h.plans[0]).toContain('credentials.list');
    // No browser in this Run: the website login is not something a step can use.
    expect(h.plans[0]).not.toContain('GitHub 工作号');
    const none = keyHarness([], { tools: ['web-search'] });
    await none.settle((await none.create()).id);
    expect(none.plans[0]).not.toContain('Saved credentials:');
  });

  it('tells a Run without the tool which saved credentials it cannot use, and what the owner can do', async () => {
    const h = keyHarness([], { tools: ['web-search'] });
    const run = await h.create();
    await h.settle(run.id);
    expect(h.prompts[0]).toContain('API keys ["GitHub 只读","Linear"] need the shell tool');
    expect(h.prompts[0]).toContain('website logins ["GitHub 工作号"] need the browser tool');
    expect(h.prompts[0]).toContain('这次带上');
    const shell = keyHarness([KEY_A]);
    await shell.settle((await shell.create()).id);
    expect(shell.prompts[0]).not.toContain('need the shell tool');
    expect(shell.prompts[0]).toContain('need the browser tool');
    expect(missingToolGuidance([], [])).toBe('');
  });

  it('runs nothing when the owner says no, and says which key', async () => {
    const h = keyHarness([KEY_A]);
    const run = await h.create();
    await h.settle(run.id);
    await h.engine.command(run.id, 'approve-action', { idempotencyKey: (await h.repository.get(run.id)).actionApproval!.idempotencyKey, decision: 'deny' });
    await h.settle(run.id);
    expect(h.invoke).not.toHaveBeenCalled();
    const observed = (await h.repository.get(run.id)).steps.flatMap(step => step.observations).find(item => item.argument === credentialRef(KEY_A))!;
    expect(observed).toMatchObject({ tool: 'shell' });
    expect(JSON.stringify(observed.result)).toContain(`API key ${KEY_A}`);
  });

  it('does not take a website login for a key, and shows each kind only to a Run with the tool for it', async () => {
    const wrong = keyHarness([CRED]);
    const run = await wrong.create();
    await wrong.settle(run.id);
    const ended = await wrong.repository.get(run.id);
    expect(wrong.invoke).not.toHaveBeenCalled();
    expect(ended.actionApproval).toBeUndefined();
    expect(JSON.stringify(ended.steps)).toContain('website login, not an API key');
    const browser = keyHarness([], { tools: ['browser'] });
    const other = await browser.create();
    await browser.settle(other.id);
    const seen = listing(await browser.repository.get(other.id));
    expect(seen.credentials.map((item: any) => item.id)).toEqual([CRED]);
    expect(seen.keys).toBeUndefined();
  });
});
