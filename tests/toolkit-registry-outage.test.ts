import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { ToolkitRegistryGateway, type ToolGateway } from '../src/integrations.js';
import { CombinedToolGateway } from '../src/local-tools.js';
import { digest } from '../src/runtime/digest.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter } from '../src/runtime/model.js';

// What happened on 2026-12-19: the toolkit Registry did not answer for 15 seconds, twice, and the whole tool list failed
// with it, the local shell and browser included.
const base = 'https://toolkit.test/api/v1/registry';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const timedOut = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });

/** Answers as the Registry does, until `fail` is set. */
let fail: (() => Promise<Response>) | undefined, names: string[], asked: number;
const registry = async (input: string | URL | Request) => {
  const url = String(input);
  if (url === `${base}/manifest`) {
    asked++;
    if (fail) return fail();
    return json({ schemaVersion: 'toolkit.registry.index.v1', tools: names.map(slug => ({ slug, version: 1, manifestUrl: `${base}/tools/${slug}` })) });
  }
  const slug = url.split('/').at(-1)!;
  return json({ schemaVersion: 'toolkit.registry.tool.v1', slug, version: 1, endpoints: { rest: `https://toolkit.test/api/v1/t/${slug}` } });
};
const ids = async (gateway: ToolGateway) => (await gateway.listTools()).map(tool => tool.id);

beforeEach(() => {
  fail = undefined; names = ['web-search']; asked = 0;
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', vi.fn(registry));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the tool list while the toolkit Registry is unreachable', () => {
  it.each([
    ['times out', async () => { throw timedOut(); }],
    ['refuses the connection', async () => { throw new TypeError('fetch failed'); }],
    ['answers HTTP 503', async () => json({}, 503)],
  ])('uses the last list, unchanged, when the Registry %s', async (_name, failure) => {
    const gateway = new ToolkitRegistryGateway(base);
    const before = digest(await gateway.listTools());
    fail = failure;
    expect(digest(await gateway.listTools())).toBe(before);
  });

  it('asks again only after a pause, and then follows the Registry', async () => {
    const gateway = new ToolkitRegistryGateway(base);
    await gateway.listTools();
    fail = async () => { throw timedOut(); };
    await gateway.listTools();
    expect(asked).toBe(2);
    fail = undefined; names = ['web-search', 'uuid'];
    vi.advanceTimersByTime(29_000);
    expect(await ids(gateway)).toEqual(['web-search']);
    expect(asked).toBe(2);
    vi.advanceTimersByTime(1_000);
    expect(await ids(gateway)).toEqual(['web-search', 'uuid']);
    expect(asked).toBe(3);
  });

  it('waits three seconds for a slow Registry, once, and takes its answer when it comes', async () => {
    const gateway = new ToolkitRegistryGateway(base);
    await gateway.listTools();
    let answer!: () => void;
    fail = () => new Promise(resolve => { answer = () => { fail = undefined; names = ['uuid']; resolve(registry(`${base}/manifest`)); }; });
    let done = false;
    const first = ids(gateway).then(list => { done = true; return list; });
    await vi.advanceTimersByTimeAsync(2_900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await first).toEqual(['web-search']);
    // The request is still out: a second caller does not wait another three seconds, and does not ask again.
    const second = ids(gateway);
    await vi.advanceTimersByTimeAsync(0);
    expect(await second).toEqual(['web-search']);
    expect(asked).toBe(2);
    answer();
    await vi.waitFor(async () => expect(await ids(gateway)).toEqual(['uuid']));
  });

  it('fails without a list to use: none yet, or one kept for a day', async () => {
    const gateway = new ToolkitRegistryGateway(base);
    fail = async () => json({}, 503);
    await expect(gateway.listTools()).rejects.toThrow('HTTP 503');
    fail = undefined;
    await gateway.listTools();
    fail = async () => json({}, 503);
    vi.advanceTimersByTime(24 * 60 * 60_000 - 1);
    expect(await ids(gateway)).toEqual(['web-search']);
    vi.advanceTimersByTime(1);
    await expect(gateway.listTools()).rejects.toThrow('HTTP 503');
  });

  it('never hides a wrong answer, and drops the list from before it', async () => {
    const gateway = new ToolkitRegistryGateway(base);
    await gateway.listTools();
    fail = async () => json({}, 401);
    await expect(gateway.listTools()).rejects.toThrow('HTTP 401');
    fail = async () => json({}, 503);
    await expect(gateway.listTools()).rejects.toThrow('HTTP 503');
  });

  it('does not use a signed list past the expiry of its keyset', async () => {
    const root = generateKeyPairSync('ed25519'), signer = generateKeyPairSync('ed25519');
    const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
    const signed = (payload: object, key: KeyObject, keyId: string) => {
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex')}`;
      return { ...payload, digest: payloadDigest, signature: { alg: 'EdDSA', keyId, payloadDigest, value: sign(null, Buffer.from(payloadDigest), key).toString('base64url') } };
    };
    const keyset = signed({ keys: [{ ...signer.publicKey.export({ format: 'jwk' }), kid: 'artifact' }], revokedKeys: [], expiresAt: new Date(Date.now() + 60_000).toISOString() }, root.privateKey, 'root');
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (fail) return fail();
      return json(input.endsWith('/keysets/current') ? keyset : signed(await (await registry(input)).json() as object, signer.privateKey, 'artifact'));
    }));
    const gateway = new ToolkitRegistryGateway(base, undefined, { verifySignatures: true, rootPublicJwk: root.publicKey.export({ format: 'jwk' }) as Record<string, unknown> });
    await gateway.listTools();
    fail = async () => json({}, 503);
    vi.advanceTimersByTime(59_999);
    expect(await ids(gateway)).toEqual(['web-search']);
    vi.advanceTimersByTime(1);
    await expect(gateway.listTools()).rejects.toThrow('HTTP 503');
  });

  it('reports the outage in health, and that an earlier list is in use', async () => {
    const gateway = new ToolkitRegistryGateway(base);
    await gateway.listTools();
    const at = new Date().toISOString();
    fail = async () => json({}, 503);
    const health = await gateway.health();
    expect(health.ready).toBe(false);
    expect(health.detail).toBe(`Toolkit Registry unavailable: Toolkit Registry manifest returned HTTP 503; using its tool list from ${at}`);
  });
});

describe('local tools while the toolkit Registry is unreachable', () => {
  const local = (): ToolGateway => ({
    listTools: async () => [{ id: 'shell', version: '3', capabilities: ['execute'], inputSchema: {}, outputSchema: {} }],
    invoke: vi.fn(async () => ({ status: 'completed' }) as any),
  });

  it('runs a local tool without asking the Registry at all', async () => {
    const shell = local();
    fail = async () => { throw timedOut(); };
    await new CombinedToolGateway([shell, new ToolkitRegistryGateway(base)]).invoke({ toolId: 'shell', toolVersion: '3' } as any);
    expect(shell.invoke).toHaveBeenCalledTimes(1);
    expect(asked).toBe(0);
  });

  it('keeps the list a Run was approved with, and creates new Runs from it', async () => {
    const tools = new CombinedToolGateway([local(), new ToolkitRegistryGateway(base)]);
    const model: ModelAdapter = { pin: { model: 'fixture', endpoint: 'http://127.0.0.1', promptVersion: 'fixture/1' }, complete: vi.fn() };
    const engine = new AgentEngine(new InMemoryRunRepository(), { model, tools });
    const run = await engine.create({ goal: '跑个脚本', allowedTools: ['shell'] });
    fail = async () => { throw timedOut(); };
    // Execution compares this digest before every step.
    expect(digest(await tools.listTools())).toBe(run.toolManifestDigest);
    const during = await engine.create({ goal: '再跑一个', allowedTools: ['shell', 'web-search'] });
    expect(during.toolManifestDigest).toBe(run.toolManifestDigest);
  });

  // What happened on 2026-12-29: toolkit.fun was down when AEEIS restarted, so there was no earlier list to go on with.
  const pinned = (id = 'web-fetch') => ({ id, version: '1', endpoint: `https://toolkit.test/api/v1/t/${id}`, capabilities: ['read', 'network'], description: '读网页', inputSchema: { type: 'object' } });
  const down = async () => json({}, 530);
  const restarted = () => new CombinedToolGateway([local(), new ToolkitRegistryGateway(base, undefined, { additionalTools: [pinned()] })]);
  const model = (complete: ModelAdapter['complete'] = vi.fn()): ModelAdapter => ({ pin: { model: 'fixture', endpoint: 'http://127.0.0.1', promptVersion: 'fixture/1' }, complete });

  it('lists the local and pinned tools after a restart during an outage, and all of them once it is over', async () => {
    const tools = restarted();
    fail = down;
    expect(await ids(tools)).toEqual(['shell', 'web-fetch']);
    expect(tools.listingOutage()?.message).toContain('HTTP 530');
    expect((await tools.health()).ready).toBe(false);
    fail = undefined;
    vi.advanceTimersByTime(30_000);
    expect(await ids(tools)).toEqual(['shell', 'web-search', 'web-fetch']);
    expect(tools.listingOutage()).toBeUndefined();
  });

  it('asks a Registry that is down only every 30 seconds', async () => {
    const tools = restarted();
    fail = down;
    await tools.listTools(); await tools.listTools(); await tools.listTools();
    expect(asked).toBe(1);
    vi.advanceTimersByTime(30_000);
    await tools.listTools();
    expect(asked).toBe(2);
  });

  it('still fails the whole list on a wrong answer, a clash of IDs, or a local failure', async () => {
    fail = async () => json({}, 401);
    await expect(restarted().listTools()).rejects.toThrow('HTTP 401');
    fail = down;
    await expect(new CombinedToolGateway([local(), new ToolkitRegistryGateway(base, undefined, { additionalTools: [pinned('shell')] })]).listTools()).rejects.toThrow('Duplicate tool ID');
    const broken: ToolGateway = { ...local(), listTools: async () => { throw new Error('Sandbox returned HTTP 503'); } };
    await expect(new CombinedToolGateway([broken, new ToolkitRegistryGateway(base)]).listTools()).rejects.toThrow('HTTP 503');
  });

  it('calls a pinned tool without the Registry, and says why another remote tool cannot be called', async () => {
    const tools = restarted();
    fail = down;
    const call = (toolId: string) => tools.invoke({ schemaVersion: 'tool-invocation/1', runId: 'run_1', taskId: 't', toolId, toolVersion: '1', input: { input: 'x' }, idempotencyKey: 'k', timeoutMs: 1000 } as any);
    expect((await call('web-fetch')).receipt.operation).toContain('web-fetch');
    expect(vi.mocked(fetch).mock.calls.map(item => String(item[0]))).toContain('https://toolkit.test/api/v1/t/web-fetch');
    await expect(call('web-search')).rejects.toThrow('HTTP 530');
  });

  /** Calls the tool twice, then finishes. `before` runs ahead of each call. */
  const uses = (toolId: string, toolVersion: string, before: () => void) => {
    let calls = 0;
    return model((async (request: any) => {
      if (request.system.includes('Plan a real deliverable')) return { value: { summary: 's', nodes: [{ id: 'w', title: 'W', instruction: 'x', dependsOn: [] }] } };
      if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'ok', issues: [] } };
      if (calls++ >= 2) return { value: { type: 'finish', title: 'T', content: 'done', evidenceRefs: [] } };
      before();
      return { value: { type: 'capability', toolId, toolVersion, input: { command: `echo ${calls}` }, purpose: 'x' } };
    }) as any);
  };
  const working = () => {
    const shell = local();
    shell.invoke = vi.fn(async request => ({ status: 'completed', output: { ok: true }, receipt: {
      schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider: 'aeeis-local-tools', operation: request.toolId, requestHash: digest(request), responseHash: digest({ ok: true }),
      inputRefs: [request.taskId], outputRefs: [], capabilitiesUsed: ['execute'], startedAt: new Date().toISOString(), completedAt: new Date().toISOString(), status: 'completed' } }) as any);
    return shell;
  };
  const allow = { actionPolicy: { allow: ['shell'] } };
  const drive = async (engine: AgentEngine, repository: InMemoryRunRepository, id: string) => {
    for (let i = 0; i < 60; i++) {
      const run = await repository.get(id), plan = run.plans.at(-1);
      if (['succeeded', 'failed', 'cancelled', 'unknown'].includes(run.status)) break;
      if (run.status === 'needs_approval') await engine.command(id, 'approve', { planHash: plan!.hash, planVersion: plan!.version });
      await engine.advance(id);
    }
    return repository.get(id);
  };

  it('finishes a Run started during an outage that ends while it works', async () => {
    const shell = working(), repository = new InMemoryRunRepository();
    const tools = new CombinedToolGateway([shell, new ToolkitRegistryGateway(base, undefined, { additionalTools: [pinned()] })]);
    fail = down;
    const engine = new AgentEngine(repository, { model: uses('shell', '3', () => { fail = undefined; vi.advanceTimersByTime(30_000); }), tools });
    const created = await engine.create({ goal: '跑个脚本', allowedTools: ['shell', 'web-fetch@1'], ...allow });
    const run = await drive(engine, repository, created.id);
    expect(run.status, JSON.stringify(run.error)).toBe('succeeded');
    expect(shell.invoke).toHaveBeenCalledTimes(2);
    expect(digest(await tools.listTools())).not.toBe(run.toolManifestDigest);
  });

  it('goes on with local tools when AEEIS restarts into an outage in the middle of a Run', async () => {
    const shell = working(), repository = new InMemoryRunRepository();
    const before = new AgentEngine(repository, { model: model(), tools: new CombinedToolGateway([shell, new ToolkitRegistryGateway(base)]) });
    const created = await before.create({ goal: '跑个脚本', allowedTools: ['shell', 'web-search'], ...allow });
    fail = down;
    const after = new AgentEngine(repository, { model: uses('shell', '3', () => {}), tools: new CombinedToolGateway([shell, new ToolkitRegistryGateway(base)]) });
    const run = await drive(after, repository, created.id);
    expect(run.status, JSON.stringify(run.error)).toBe('succeeded');
    expect(shell.invoke).toHaveBeenCalledTimes(2);
  });

  it('refuses a new Run that names a remote tool it cannot list, and says why', async () => {
    fail = down;
    const engine = new AgentEngine(new InMemoryRunRepository(), { model: model(), tools: restarted() });
    await expect(engine.create({ goal: '查一下', allowedTools: ['web-search'] })).rejects.toThrow(/web-search 现在用不了.*HTTP 530/);
    await expect(engine.create({ goal: '查一下', allowedTools: ['shell', 'web-fetch@1'] })).resolves.toMatchObject({ allowedTools: ['shell', 'web-fetch@1'] });
  });

  it('still stops a Run when a tool it was approved with changes, and not when another one does', async () => {
    let description = 'before';
    const shell = working(), repository = new InMemoryRunRepository();
    shell.listTools = async () => [{ id: 'shell', version: '3', capabilities: ['execute'], description, inputSchema: {}, outputSchema: {} }];
    const tools = new CombinedToolGateway([shell, new ToolkitRegistryGateway(base)]);
    const start = async (complete: () => void) => {
      const engine = new AgentEngine(repository, { model: uses('shell', '3', complete), tools });
      return drive(engine, repository, (await engine.create({ goal: '跑个脚本', allowedTools: ['shell'], ...allow })).id);
    };
    const other = await start(() => { names = ['web-search', 'uuid']; });
    expect(other.status, JSON.stringify(other.error)).toBe('succeeded');
    const changed = await start(() => { description = 'after'; });
    expect(changed.status).toBe('failed');
    expect(changed.error).toContain('manifest changed after approval');
    expect(shell.invoke).toHaveBeenCalledTimes(2);
  });
});
