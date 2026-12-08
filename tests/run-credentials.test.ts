import { describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';
import type { ToolGateway } from '../src/integrations.js';
import type { RunUseContext, UseDecision } from '../src/credential-vault.js';
import { approvalReason, browserSession, credentialOfRef, credentialRef, runPassIssuer, runUseContext, type RunCredentialPort } from '../src/runtime/run-credentials.js';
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
  });

  it('words the card from the vault, never the model', () => {
    expect(approvalReason({ label: 'GitHub 工作号', origins: ['https://github.com'] }).split('\n')[0]).toBe('这个 Bot 想用「GitHub 工作号」登录 github.com');
    expect(approvalReason(undefined)).toBe('这个 Bot 想用你存的一个登录');
  });
});

describe('the Run pass', () => {
  const signer = new RunPassSigner(randomBytes(32));
  const runs: Record<string, any> = {
    live: { id: 'run_live', owner: 'alice', tenantId: 'team-a', status: 'running', credentials: { botId: 'bot_1' } },
    plain: { id: 'run_plain', owner: 'alice', tenantId: 'team-a', status: 'running' },
    over: { id: 'run_over', owner: 'alice', tenantId: 'team-a', status: 'succeeded', credentials: { botId: 'bot_1' } },
  };
  const issue = runPassIssuer(async id => { const run = runs[id]; if (!run) throw new Error('Unknown run'); return run; }, subject => signer.sign(subject));

  it('names the Run, its Bot, its owner and the sandbox host, and verifies', async () => {
    const pass = await issue('live', 'aeeis-sandbox-2');
    expect(signer.verify(pass)).toMatchObject({ runId: 'run_live', tenantId: 'team-a', botId: 'bot_1', botOwner: 'alice', requester: 'alice', host: 'aeeis-sandbox-2' });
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
