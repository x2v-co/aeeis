import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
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
});
