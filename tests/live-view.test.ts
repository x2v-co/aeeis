import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { AgentEngine, HUMAN_STEP_LIMIT, askHumanOf } from '../src/runtime/engine.js';
import type { ModelRequest } from '../src/runtime/model.js';
import type { ToolGateway } from '../src/integrations.js';
import type { RunCredentialPort } from '../src/runtime/run-credentials.js';
import { explainRun } from '../src/runtime/explanation.js';
import { EXPIRY_SLACK_MS, HumanStepExpiry, LiveRelay, LIVE_VIEWER_IDLE_MS, LIVE_WAIT_IDLE_MS, LIVE_WAIT_WATCHED_MS } from '../src/credential-live.js';
import { LIVE_STATE_TTL_MS, registerCredentialHostRoutes, RUN_ENDED_ERROR } from '../src/credential-host-api.js';
import { RunPassSigner, type RunPassClaims } from '../src/run-pass.js';
import { randomBytes } from 'node:crypto';

const CRED = `cred_${'b'.repeat(32)}`;
const ASK = { action: 'ask_human', kind: 'sms', reason: '网站发了短信验证码到主人手机' };

function harness(options: { askEvery?: boolean; policy?: { allow: string[]; block?: string[] }; extra?: object; review?: 'required' | 'auto' | 'yolo' } = {}) {
  const repository = new InMemoryRunRepository();
  const vault: RunCredentialPort = {
    listForRun: vi.fn(async () => [{ id: CRED, label: '公司邮箱', origins: ['https://mail.example.com'], usernameHint: 'l***', hasTotp: false }]),
    check: vi.fn(async () => ({ ok: true as const, via: 'lasting' as const })),
    grant: vi.fn(async () => ({ id: 'grant_1' }) as any),
  };
  const invoke = vi.fn<ToolGateway['invoke']>(async request => {
    const steps = (request.input as { steps?: Array<{ action: string }> }).steps ?? [];
    const asked = steps.some(step => step.action === 'ask_human');
    return { status: 'completed', output: asked ? { askHuman: { kind: 'sms', reason: '网站发了短信验证码到主人手机' }, url: 'https://mail.example.com/verify', signedIn: false } : { title: 'Inbox', text: 'Signed in', signedIn: true },
      outputRefs: ['page'], receipt: {
        schemaVersion: 'receipt/1', receiptId: `receipt_00000000-0000-0000-0000-${String(invoke.mock.calls.length).padStart(12, '0')}`, provider: 'local', operation: request.toolId,
        requestHash: 'a'.repeat(64), inputRefs: [request.taskId], outputRefs: ['page'], capabilitiesUsed: ['network'], startedAt: new Date().toISOString(), status: 'completed',
      } };
  });
  const tools: ToolGateway = { listTools: async () => [{ id: 'browser', version: '3', capabilities: ['network', 'write'], inputSchema: {}, outputSchema: {} }], invoke };
  const seenByModel: unknown[][] = [];
  const complete = vi.fn(async (request: ModelRequest) => {
    const input = request.input as any;
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: 'Read mail', nodes: [{ id: 'mail', title: 'Read mail', instruction: 'Sign in to the mailbox', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'Checked' } };
    const observations = input.observations as Array<{ result?: any }>;
    seenByModel.push(observations);
    const limited = observations.some(item => item.result?.error?.errorCode === 'human_step_limit');
    if (!input.executionBudget.finalOnly && !limited) {
      // Lists the saved logins, asks a person once (or every time), then finishes.
      if (observations.length === 0 && !options.askEvery) return { value: { type: 'tool', tool: 'credentials.list' } };
      if (options.askEvery || observations.length === 1) return { value: { type: 'capability', toolId: 'browser', toolVersion: '3', purpose: 'Get past the code', input: { session: CRED, steps: [ASK], ...options.extra } } };
    }
    const refs = (input.availableEvidenceRefs as string[]).slice(0, 1);
    return { value: { type: 'finish', title: 'Mail', content: `Done. [${refs[0]}]`, evidenceRefs: refs, limitations: [] } };
  });
  const model = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete };
  const engine = new AgentEngine(repository, { model, tools, executionLimits: { maxNodeIterations: 12 }, credentials: vault });
  const materials = [{ title: 'Task', source: 'user-input', content: 'Sign in to the mailbox.' }];
  const create = () => engine.create({ goal: 'Read my mail', allowedTools: ['browser'], materials, actionPolicy: options.policy ?? { allow: ['browser'] }, credentials: { botId: 'bot_1' }, ...(options.review ? { executionReview: options.review } : {}) } as any);
  const settle = async (id: string) => {
    for (let i = 0; i < 40; i++) {
      const status = await engine.advance(id);
      const pending = (await repository.get(id)).actionApproval;
      if (status === 'needs_approval' && pending?.status === 'pending') {
        // Outside text has entered the Run: a browser call then needs the owner, as anywhere else.
        await engine.command(id, 'approve-action', { idempotencyKey: pending.idempotencyKey, decision: 'once' });
        continue;
      }
      if (status === 'needs_approval') {
        const plan = (await repository.get(id)).plans.at(-1)!;
        await engine.command(id, 'approve', { planHash: plan.hash, planVersion: plan.version });
        continue;
      }
      if (['succeeded', 'failed', 'unknown', 'needs_input'].includes(status)) return status;
    }
    return (await repository.get(id)).status;
  };
  return { repository, engine, invoke, create, settle, seenByModel };
}

describe('a person doing one step on a saved login\'s site (§5.5)', () => {
  it('waits for the person, shows a card in fixed words, and goes on once they are done; nothing they typed is kept', async () => {
    const { repository, engine, create, settle, seenByModel } = harness();
    const told = vi.fn();
    engine.onHumanStepWaiting = told;
    const run = await create();
    expect(await settle(run.id)).toBe('needs_input');
    const waiting = await repository.get(run.id);
    // The API is told, so the wait ends after a day even if no picture ever comes.
    expect(told).toHaveBeenCalledWith(expect.objectContaining({ id: run.id, humanStep: expect.objectContaining({ status: 'waiting', expiresAt: waiting.humanStep!.expiresAt }) }));
    expect(waiting.humanStep).toMatchObject({ status: 'waiting', credentialId: CRED, label: '公司邮箱', kind: 'sms', reason: '网站发了短信验证码到主人手机' });
    expect(Date.parse(waiting.humanStep!.expiresAt) - Date.parse(waiting.humanStep!.requestedAt)).toBe(24 * 60 * 60 * 1000);
    expect(waiting.question).toBeUndefined();
    const explained = explainRun(waiting).attention;
    expect(explained.kind).toBe('human_step');
    expect(explained.nextAction).toContain('网站要短信验证码');
    // 「还没到一天」: the Run cannot be expired early, and answering a question is not how this ends.
    await expect(engine.command(run.id, 'human-step', { decision: 'expired' })).rejects.toThrow('还没到一天');
    await engine.command(run.id, 'human-step', { decision: 'done' });
    const resumed = await repository.get(run.id);
    expect(resumed.status).toBe('running');
    expect(resumed.humanStep).toMatchObject({ status: 'done', by: run.owner });
    expect(resumed.events.map(event => event.type)).toEqual(expect.arrayContaining(['credential.human_requested', 'credential.human_done']));
    expect(await settle(run.id)).toBe('succeeded');
    // The Bot was told the person finished, and to look at the page again.
    expect(JSON.stringify(seenByModel.at(-1))).toContain('The person finished the step');
    await expect(engine.command(run.id, 'human-step', { decision: 'done' })).rejects.toThrow('这个 Run 已经结束了');
  });

  it('asks for the person without a second card before it, unless the call does more or the browser is blocked', async () => {
    const asked = async (options: Parameters<typeof harness>[0]) => {
      const { repository, create, settle, invoke } = harness(options);
      const run = await create();
      const status = await settle(run.id), events = (await repository.get(run.id)).events;
      return { status, cards: events.filter(item => item.type === 'action.approval_requested').length, calls: invoke.mock.calls.length };
    };
    for (const review of ['required', 'auto', 'yolo'] as const) expect(await asked({ policy: { allow: [] }, review })).toEqual({ status: 'needs_input', cards: 0, calls: 1 });
    // With an address it also opens a page: that is asked about as any other browser call.
    expect(await asked({ policy: { allow: [] }, review: 'required', extra: { url: 'https://mail.example.com/' } })).toMatchObject({ cards: 1 });
    expect(await asked({ policy: { allow: [], block: ['browser@3'] } })).toMatchObject({ cards: 0, calls: 0 });
  });

  it('stops waiting when the Run is cancelled, and changes nothing on a Run that ended', async () => {
    const { repository, engine, create, settle } = harness();
    const run = await create();
    await settle(run.id);
    await engine.command(run.id, 'cancel', {});
    const cancelled = await repository.get(run.id);
    expect(cancelled.humanStep?.status).toBe('declined');
    await expect(engine.command(run.id, 'human-step', { decision: 'expired' })).rejects.toThrow('这个 Run 已经结束了');
    expect((await repository.get(run.id)).revision).toBe(cancelled.revision);
  });

  it('tells the Bot when the person says no, and lets the Run go on without it', async () => {
    const { repository, engine, create, settle, seenByModel } = harness();
    const run = await create();
    await settle(run.id);
    await engine.command(run.id, 'human-step', { decision: 'declined' });
    expect((await repository.get(run.id)).humanStep?.status).toBe('declined');
    await expect(engine.command(run.id, 'human-step', { decision: 'done' })).rejects.toThrow('没有在等人处理登录');
    expect(await settle(run.id)).toBe('succeeded');
    expect(JSON.stringify(seenByModel.at(-1))).toContain('human_step_declined');
  });

  it('asks a person at most three times per Run; the fourth ask runs nothing', async () => {
    const { repository, engine, invoke, create, settle, seenByModel } = harness({ askEvery: true });
    const run = await create();
    for (let i = 0; i < HUMAN_STEP_LIMIT; i++) {
      expect(await settle(run.id)).toBe('needs_input');
      await engine.command(run.id, 'human-step', { decision: 'done' });
    }
    expect(await settle(run.id)).toBe('succeeded');
    expect((await repository.get(run.id)).humanStepsAsked).toBe(HUMAN_STEP_LIMIT);
    expect(invoke).toHaveBeenCalledTimes(HUMAN_STEP_LIMIT);
    expect(JSON.stringify(seenByModel.at(-1))).toContain('human_step_limit');
    // A refusal by rule, recorded as such: it does not use up the Run's retries for failed calls.
    const events = (await repository.get(run.id)).events;
    expect(events.some(event => event.type === 'credential.human_limit')).toBe(true);
    expect(events.some(event => event.type === 'tool.failed_recoverable' && event.data.errorCode === 'human_step_limit')).toBe(false);
  });

  it('reads only a known kind and 80 characters of the Bot\'s reason', () => {
    expect(askHumanOf({ result: { askHuman: { kind: 'teleport', reason: `  a\n b ${'x'.repeat(100)}` } } })).toEqual({ kind: 'other', reason: `a b ${'x'.repeat(76)}` });
    expect(askHumanOf({ title: 'x' })).toBeUndefined();
  });
});

describe('the relay between the login browser and the person (§5.5)', () => {
  it('passes pictures to the person\'s viewer only, input back to the host once, and sends pictures faster while someone looks', () => {
    let now = 1_000_000;
    const relay = new LiveRelay(() => now);
    expect(relay.fromHost('run_1', CRED, { frame: 'AAAA', url: 'https://mail.example.com/verify', width: 1280, height: 800 })).toEqual({ events: [], waitMs: LIVE_WAIT_IDLE_MS });
    const token = relay.open('run_1', CRED, 'user_1');
    expect(relay.frame('run_1', token, 'user_2')).toBeUndefined();
    expect(relay.frame('run_1', 'not-it', 'user_1')).toBeUndefined();
    const first = relay.frame('run_1', token, 'user_1') as { frame: { at: string } };
    expect(first.frame).toMatchObject({ frame: 'AAAA', width: 1280 });
    // The page says it has this picture: it is not sent again until a newer one comes.
    expect(relay.frame('run_1', token, 'user_1', first.frame.at)).toEqual({ unchanged: true });
    now += 300;
    relay.fromHost('run_1', CRED, { frame: 'BBBB', url: 'https://mail.example.com/verify', width: 1280, height: 800 });
    expect((relay.frame('run_1', token, 'user_1', first.frame.at) as { frame: { frame: string } }).frame.frame).toBe('BBBB');
    expect(relay.input('run_1', token, 'user_1', [{ type: 'click', x: 10, y: 20 }, { type: 'text', text: '123456' }])).toBe(true);
    expect(relay.fromHost('run_1', CRED, undefined)).toEqual({ events: [{ type: 'click', x: 10, y: 20 }, { type: 'text', text: '123456' }], waitMs: LIVE_WAIT_WATCHED_MS });
    expect(relay.fromHost('run_1', CRED, undefined).events).toEqual([]);
    // A second page takes over; the first stops working.
    const second = relay.open('run_1', CRED, 'user_1');
    expect(relay.input('run_1', token, 'user_1', [{ type: 'key', key: 'Enter' }])).toBe(false);
    now += LIVE_VIEWER_IDLE_MS + 1;
    expect(relay.frame('run_1', second, 'user_1')).toBeUndefined();
  });
});

describe('the end of a wait for a person (§5.5)', () => {
  it('ends the wait at the end of its day, once per Run, at once when already past, and not after a newer time', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const expiry = new HumanStepExpiry(() => now);
      const ended: string[] = [];
      const end = (name: string) => async () => { ended.push(name); };
      expiry.watch('run_1', new Date(now + 1000).toISOString(), end('first'));
      expiry.watch('run_1', new Date(now + 1000).toISOString(), end('same time again'));
      expiry.watch('run_2', new Date(now - 1000).toISOString(), end('already past'));
      await vi.advanceTimersByTimeAsync(EXPIRY_SLACK_MS);
      expect(ended).toEqual(['already past']);
      await vi.advanceTimersByTimeAsync(1000);
      expect(ended).toEqual(['already past', 'first']);
      expiry.watch('run_3', new Date(now + 1000).toISOString(), end('old'));
      expiry.watch('run_3', new Date(now + 5000).toISOString(), end('new'));
      await vi.advanceTimersByTimeAsync(5000 + EXPIRY_SLACK_MS);
      expect(ended).toEqual(['already past', 'first', 'new']);
    } finally { vi.useRealTimers(); }
  });
});

describe('the credential host\'s live route (§5.5)', () => {
  async function api(step: { status: 'waiting' | 'done' | 'declined' | 'expired'; credentialId: string; requestedAt?: string; expiresAt: string } | undefined, active = true) {
    const signer = new RunPassSigner(randomBytes(32));
    const subject = { runId: 'run_1', tenantId: 'tenant_1', botId: 'bot_1', botOwner: 'user_1', requester: 'user_1', host: 'sandbox-a' };
    const relay = new LiveRelay();
    const expire = vi.fn(async () => undefined);
    const watchExpiry = vi.fn();
    const runActive = vi.fn(async () => active);
    const runState = vi.fn(async () => ({ active, ...(step ? { humanStep: { requestedAt: '2026-12-15T08:00:00.000Z', ...step } } : {}) }));
    const app = Fastify();
    const vault = { reportForHost: vi.fn(async () => undefined) } as any;
    registerCredentialHostRoutes(app, { vault, token: 'host-token', verifyPass: token => signer.verify(token), runActive,
      live: { relay, runState, expire, watchExpiry, renewPass: (claims: RunPassClaims) => signer.sign({ ...subject, runId: claims.runId }) } });
    const post = (body: unknown) => app.inject({ method: 'POST', url: '/credential-host/live', headers: { authorization: 'Bearer host-token', 'x-aeeis-run-pass': signer.sign(subject) }, payload: body as any });
    return { app, relay, expire, post, signer, runState, runActive, watchExpiry };
  }
  const later = () => new Date(Date.now() + 60_000).toISOString();

  it('takes the picture, hands back input and a fresh pass, and says when the person is done', async () => {
    const step = { status: 'waiting' as const, credentialId: CRED, expiresAt: later() };
    const { relay, post, signer, runState, runActive, watchExpiry } = await api(step);
    const first = await post({ credentialId: CRED, frame: 'QUJD', url: 'https://mail.example.com/', width: 1280, height: 800 });
    expect(first.statusCode).toBe(200);
    // `step` names this wait, so the host tells a new ask from the one it was showing; the day's end is watched.
    expect(first.json()).toMatchObject({ events: [], waitMs: LIVE_WAIT_IDLE_MS, step: '2026-12-15T08:00:00.000Z' });
    expect(watchExpiry).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run_1' }), step.expiresAt);
    expect(signer.verify(first.json().pass).runId).toBe('run_1');
    const token = relay.open('run_1', CRED, 'user_1');
    expect((relay.frame('run_1', token, 'user_1') as { frame?: { frame: string } })?.frame?.frame).toBe('QUJD');
    relay.input('run_1', token, 'user_1', [{ type: 'key', key: 'Enter' }]);
    expect((await post({ credentialId: CRED })).json().events).toEqual([{ type: 'key', key: 'Enter' }]);
    // One read of the Run answers the pictures for a moment; the general check is not read again.
    expect(runState).toHaveBeenCalledTimes(1);
    expect(runActive).not.toHaveBeenCalled();
    step.status = 'done' as any;
    await new Promise(resolve => setTimeout(resolve, LIVE_STATE_TTL_MS + 50));
    expect((await post({ credentialId: CRED })).json()).toMatchObject({ end: 'done' });
    expect(runState).toHaveBeenCalledTimes(2);
    expect((await post({ credentialId: CRED, finished: { signedIn: true } })).json()).toEqual({ ok: true });
    expect(relay.frame('run_1', token, 'user_1')).toBeUndefined();
  });

  it('passes on that a code box is open and which site did not open, and takes nothing else with the picture', async () => {
    const { relay, post } = await api({ status: 'waiting', credentialId: CRED, expiresAt: later() });
    const picture = { credentialId: CRED, frame: 'QUJD', url: 'https://mail.example.com/', width: 1280, height: 800 };
    expect((await post({ ...picture, codeBox: true, left: { host: 'accounts.example.net', refused: true } })).statusCode).toBe(200);
    const token = relay.open('run_1', CRED, 'user_1');
    expect(relay.frame('run_1', token, 'user_1')).toMatchObject({ frame: { codeBox: true, left: { host: 'accounts.example.net', refused: true } } });
    expect((await post(picture)).statusCode).toBe(200);
    const plain = (relay.frame('run_1', token, 'user_1') as { frame: object }).frame;
    expect(plain).not.toHaveProperty('codeBox');
    expect(plain).not.toHaveProperty('left');
    expect((await post({ ...picture, left: { host: 'x.test', refused: true, text: 'extra' } })).statusCode).toBe(400);
  });

  it('tells the host to hold on until the Run has recorded the ask it is showing, then ends after the grace', async () => {
    const asked = Date.now();
    // Not recorded yet: no wait at all, or only the last one (done before this ask began).
    const none = await api(undefined);
    expect((await none.post({ credentialId: CRED, asked })).json()).toMatchObject({ waitMs: 1000, pass: expect.any(String) });
    const older = await api({ status: 'done', credentialId: CRED, requestedAt: new Date(asked - 10 * 60_000).toISOString(), expiresAt: later() });
    expect((await older.post({ credentialId: CRED, asked })).json()).not.toHaveProperty('end');
    // Recorded: the new wait is shown, and once it is done the host is told so.
    const recorded = await api({ status: 'waiting', credentialId: CRED, requestedAt: new Date(asked + 300).toISOString(), expiresAt: later() });
    expect((await recorded.post({ credentialId: CRED, asked })).json()).toMatchObject({ waitMs: LIVE_WAIT_IDLE_MS });
    // A minute on, still nothing: the host lets go.
    const gone = await api(undefined);
    expect((await gone.post({ credentialId: CRED, asked: Date.now() - 61_000 })).json()).toEqual({ end: 'declined' });
  });

  it('ends a wait past its day, lets go of a browser nobody waits for, and refuses a Run that ended', async () => {
    const past = await api({ status: 'waiting', credentialId: CRED, expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect((await past.post({ credentialId: CRED })).json()).toMatchObject({ end: 'expired' });
    expect(past.expire).toHaveBeenCalledTimes(1);
    const none = await api(undefined);
    expect((await none.post({ credentialId: CRED })).json()).toEqual({ end: 'declined' });
    const other = await api({ status: 'waiting', credentialId: `cred_${'c'.repeat(32)}`, expiresAt: later() });
    expect((await other.post({ credentialId: CRED })).json()).toEqual({ end: 'declined' });
    const ended = await api({ status: 'waiting', credentialId: CRED, expiresAt: later() }, false);
    const refused = await ended.post({ credentialId: CRED });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toBe(RUN_ENDED_ERROR);
    const bad = await api({ status: 'waiting', credentialId: CRED, expiresAt: later() });
    expect((await bad.post({ credentialId: CRED, frame: 'not base64!' })).statusCode).toBe(400);
  });
});
