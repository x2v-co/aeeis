import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { AgentEngine } from '../src/runtime/engine.js';
import { buildApp } from '../src/runtime/http.js';
import { FileRunRepository, PostgresRunRepository } from '../src/runtime/repository.js';
import { activeShare, hashShareToken, InMemoryRunShareStore, newRunShare, runSharesMigration, shareTtlConfig } from '../src/runtime/run-shares.js';
import { capDebugField, debugBundle, MAX_DEBUG_FIELD_BYTES, redactRunData } from '../src/runtime/run-debug.js';
import { ModelResponseRejected, type ModelAdapter } from '../src/runtime/model.js';
import { isolatedPostgres } from './support/postgres.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const close of cleanup.splice(0).reverse()) await close(); });
const plan = { summary: 'Investigate', nodes: [{ id: 'investigate', title: 'Investigate failure', instruction: 'Read evidence', dependsOn: [] }] };
const pin = { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test/1' };
const model: ModelAdapter = { pin, complete: async () => ({ value: plan }) };
async function setup(adapter = model) {
  const directory = await mkdtemp(join(tmpdir(), 'aeeis-share-'));
  const repo = new FileRunRepository(directory); await repo.init();
  cleanup.push(async () => { await repo.close(); await rm(directory, { recursive: true, force: true }); });
  const engine = new AgentEngine(repo, adapter);
  const run = await engine.create({ goal: 'Investigate failure' }, 'alice', 'team-a');
  const other = await engine.create({ goal: 'OTHER RUN PRIVATE CONTENT' }, 'bob', 'team-b');
  const app = buildApp({ repository: repo, engine, principalTokens: {
    alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] },
    bob: { id: 'bob', tenantId: 'team-b', roles: ['owner'] },
  } });
  cleanup.push(() => app.close());
  const auth = { authorization: 'Bearer alice' };
  return { app, repo, engine, directory, run, other, auth };
}

describe('run sharing HTTP boundary', () => {
  it.each(['encoded', 'double encoded', 'fenced', 'embedded', 'unclosed prose', 'bracketed prose', 'incomplete JSON', 'prose double encoded', 'prose encoded incomplete JSON'])('strips provider fields from oversized %s JSON before public bundle truncation', async format => {
    const { app, repo, run, auth } = await setup();
    const encoded = JSON.stringify({ rawOutput: 'PRIVATE_LARGE_PROVIDER', safe: 'RETAINED_LARGE_RESULT', nested: [{ providerResponse: 'PRIVATE_NESTED_PROVIDER', safe: true }], padding: '😀'.repeat(MAX_DEBUG_FIELD_BYTES) });
    const incomplete = encoded.slice(0, -3);
    const text = format === 'incomplete JSON' ? `Observation: ${incomplete}` : format === 'prose double encoded' ? `Observation: ${JSON.stringify(encoded)}\nEnd observation.`
      : format === 'prose encoded incomplete JSON' ? `Observation: ${JSON.stringify(incomplete)}\nEnd observation.`
      : format === 'fenced' ? `\`\`\`json\n${encoded}\n\`\`\`` : format === 'embedded' ? `Observation: ${encoded}\nEnd observation.`
      : format === 'double encoded' ? JSON.stringify(encoded) : format === 'unclosed prose' ? `Note [context: ${encoded}`
      : format === 'bracketed prose' ? `Note [context: ${encoded}]` : encoded;
    await repo.mutate(run.id, current => {
      current.steps.push({ taskId: 'task', status: 'running', attempts: 1, observations: [{ tool: 'lookup', argument: 'x', result: text }] });
    });
    const original = await repo.get(run.id);
    const share = (await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share`, headers: auth })).json();
    for (const suffix of ['', '/debug-bundle']) {
      const response = await app.inject({ url: `/api/share/${share.token}${suffix}` });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('PRIVATE_');
      expect(response.body).not.toContain('rawOutput');
      expect(response.body).not.toContain('providerResponse');
      expect(response.body).toContain('RETAINED_LARGE_RESULT');
      const steps = suffix ? response.json().taskAttempts : response.json().steps;
      expect(Buffer.byteLength(steps[0].observations[0].result)).toBeLessThanOrEqual(MAX_DEBUG_FIELD_BYTES);
    }
    expect((await app.inject({ url: `/api/runs/${run.id}/debug-bundle`, headers: auth })).body).toContain('PRIVATE_LARGE_PROVIDER');
    expect(await repo.get(run.id)).toEqual(original);
  });
  it('omits raw provider text recursively from public run views and bundles, retaining owner diagnostics', async () => {
    const { app, repo, run, auth } = await setup();
    await repo.mutate(run.id, current => {
      current.calls.push({ id: 'model_1', phase: 'planner', state: 'completed', inputHash: 'hash', startedAt: current.createdAt, rawOutput: 'PRIVATE_PROVIDER_CALL', modelRequest: { system: 'Saved provider prompt', input: { threadHistory: 'PRIVATE_SNAPSHOT_HISTORY', sources: [{ content: 'PRIVATE_SNAPSHOT_SOURCE' }] } } });
      current.plannerRepair = { rawOutput: 'PRIVATE_PLANNER_REPAIR', validationError: 'Invalid plan' };
      current.steps.push({ taskId: 'task', status: 'running', attempts: 1, observations: [{ tool: 'lookup', argument: 'x', result: { items: [{ raw_response: 'PRIVATE_PROVIDER_RESPONSE', providerText: 'PRIVATE_PROVIDER_TEXT', reasoning_content: 'PRIVATE_REASONING', safe: 'RETAINED_TOOL_RESULT' }], encoded: '{"rawOutput":"PRIVATE_ENCODED","safe":"retained"}' } }], finishRepair: { reason: 'Invalid output', candidate: 'PRIVATE_FINISH_CANDIDATE' } });
      current.events.push({ id: 'event_1', seq: 1, type: 'model.validation_failed', at: current.createdAt, data: { rawOutput: 'PRIVATE_EVENT', validation: { issues: [{ rawText: 'PRIVATE_VALIDATION', message: 'Schema mismatch' }] } } });
    });
    const original = await repo.get(run.id);
    const share = (await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share`, headers: auth })).json();
    for (const suffix of ['', '/debug-bundle']) {
      const response = await app.inject({ url: `/api/share/${share.token}${suffix}` });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('PRIVATE_');
      for (const field of ['rawOutput', 'raw_response', 'rawText', 'reasoning_content', 'providerText', 'plannerRepair', 'finishRepair', 'modelRawOutput', 'modelRequest']) expect(response.body).not.toContain(field);
      expect(response.body).toContain('RETAINED_TOOL_RESULT');
      expect(response.body).toContain('Schema mismatch');
    }
    const owner = await app.inject({ url: `/api/runs/${run.id}/debug-bundle`, headers: auth });
    expect(owner.body).toContain('PRIVATE_PROVIDER_CALL');
    expect(owner.body).toContain('PRIVATE_EVENT');
    expect(owner.body).toContain('PRIVATE_FINISH_CANDIDATE');
    expect(owner.body).toContain('PRIVATE_SNAPSHOT_HISTORY');
    expect(owner.body).toContain('PRIVATE_SNAPSHOT_SOURCE');
    expect(await repo.get(run.id)).toEqual(original);
  });
  it('serves deep links, requires owner auth to manage shares, and stores only hashes durably', async () => {
    const { app, run, other, auth, directory, repo } = await setup();
    expect((await app.inject({ url: `/runs/${run.id}` })).statusCode).toBe(200);
    expect((await app.inject({ url: `/runs/${run.id}` })).body).toContain('copy-run-link');
    expect((await app.inject({ url: `/runs/${run.id}`, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } })).statusCode).toBe(200);
    expect((await app.inject({ url: `/api/runs/${run.id}` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/runs/${other.id}/share`, headers: auth })).statusCode).toBe(404);
    const response = await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share`, headers: auth });
    expect(response.statusCode).toBe(200);
    const share = response.json();
    expect(Buffer.from(share.token, 'base64url')).toHaveLength(32);
    expect(share.url).toBe(`/share/${share.token}`);
    expect(Date.parse(share.expiresAt) - Date.now()).toBeGreaterThan(7 * 86400000 - 10000);
    const disk = await readFile(join(directory, '.run-shares.json'), 'utf8');
    expect(disk).not.toContain(share.token);
    expect(JSON.parse(disk)[0]).toMatchObject({ tokenHash: hashShareToken(share.token), runId: run.id, revokedAt: null });
    // A new adapter instance reads the same durable capabilities.
    const { FileRunShareStore } = await import('../src/runtime/run-shares.js');
    expect(activeShare(await new FileRunShareStore(directory).find(hashShareToken(share.token)))).toBe(true);
    const list = await app.inject({ url: `/api/runs/${run.id}/shares`, headers: auth });
    expect(list.json()).toEqual([expect.objectContaining({ id: share.id, runId: run.id })]);
    expect(list.body).not.toContain(share.token);
    expect(list.body).not.toContain('tokenHash');
    expect((await repo.shares.list(other.id))).toEqual([]);
  });

  it('limits a share to one run, never authenticates mutations, and revokes both JSON and HTML', async () => {
    const { app, run, other, auth } = await setup();
    const share = (await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share`, headers: auth, payload: {} })).json();
    const view = await app.inject({ url: `/api/share/${share.token}` });
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ id: run.id, graphs: {}, explanation: {} });
    expect(view.body).not.toContain(other.id);
    expect(view.body).not.toContain('OTHER RUN PRIVATE CONTENT');
    expect((await app.inject({ url: share.url })).statusCode).toBe(200);
    expect((await app.inject({ url: share.url, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } })).statusCode).toBe(200);
    expect((await app.inject({ url: share.url, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' } })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/share/${share.token}`, headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' } })).statusCode).toBe(403);
    expect((await app.inject({ url: `/api/runs/${other.id}`, headers: { authorization: `Bearer ${share.token}` } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/runs/${run.id}/cancel`, headers: { authorization: `Bearer ${share.token}` }, payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `/api/share/${share.token}`, payload: { action: 'cancel' } })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/share/${share.token}/runs/${other.id}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/runs/${other.id}/share/${share.id}`, headers: { authorization: 'Bearer bob' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/runs/${run.id}/share/${share.id}`, headers: auth })).statusCode).toBe(204);
    for (const url of [share.url, `/api/share/${share.token}`, `/api/share/${share.token}/debug-bundle`]) expect((await app.inject({ url })).statusCode).toBe(404);
    expect((await app.inject({ url: `/api/runs/${run.id}/shares`, headers: auth })).json()[0].revokedAt).toEqual(expect.any(String));
  });

  it('enforces expiry, bounded TTL configuration and invalid token handling', async () => {
    vi.stubEnv('AEEIS_SHARE_MAX_TTL_SECONDS', '60'); vi.stubEnv('AEEIS_SHARE_TTL_SECONDS', '30');
    const { app, run, auth } = await setup();
    for (const ttlSeconds of [0, -1, 61, 1.5, '10']) expect((await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share`, headers: auth, payload: { ttlSeconds } })).statusCode).toBe(400);
    const share = (await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share`, headers: auth, payload: { ttlSeconds: 1 } })).json();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(share.expiresAt));
    for (const url of [share.url, `/api/share/${share.token}`, `/api/share/${share.token}/debug-bundle`]) expect((await app.inject({ url })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/share/invalid' })).statusCode).toBe(404);
    expect(shareTtlConfig()).toEqual({ defaultSeconds: 30, maxSeconds: 60 });
    vi.stubEnv('AEEIS_SHARE_TTL_SECONDS', 'invalid'); expect(shareTtlConfig).toThrow('AEEIS_SHARE_TTL_SECONDS');
  });

  it('redacts and caps shared JSON and both debug bundle routes', async () => {
    vi.stubEnv('AEEIS_GIT_COMMIT', 'test-commit');
    const { app, run, auth, repo, other } = await setup();
    await repo.mutate(run.id, current => {
      current.context.sources.push({ id: 'source_1', title: 'Evidence', source: 'local', hash: 'hash', content: 'x'.repeat(20000) });
      current.artifacts.push({ id: 'artifact_1', taskId: 'investigate', title: 'Failure', content: 'Bearer bearer-secret api_key=api-secret sk-123456789abcdef', evidenceRefs: ['source_1'], hash: 'hash', createdAt: current.createdAt });
      current.modelDecision = { apiKey: 'copied-secret', env: { CUSTOM: 'hidden-environment' }, nested: { password: 'db-secret', note: 'copied-secret hidden-environment db-secret' } };
      current.events.push({ id: 'event_1', seq: 1, type: 'run.failed', at: current.createdAt, data: { secret: 'event-secret', rawOutput: '{"authorization":"embedded-secret","env":{"CUSTOM":"nested-env"},"answer":"safe"}', validation: { issues: [{ path: '$', code: 'invalid', message: 'invalid output' }] } } });
    });
    const share = (await app.inject({ method: 'POST', url: `/api/runs/${run.id}/share`, headers: auth })).json();
    for (const url of [`/api/share/${share.token}`, `/api/share/${share.token}/debug-bundle`, `/api/runs/${run.id}/debug-bundle`]) {
      const response = await app.inject({ url, ...(url.startsWith('/api/runs') ? { headers: auth } : {}) });
      expect(response.statusCode).toBe(200);
      for (const secret of ['copied-secret', 'hidden-environment', 'db-secret', 'event-secret', 'embedded-secret', 'nested-env', 'bearer-secret', 'api-secret', 'sk-123456789abcdef', other.id]) expect(response.body).not.toContain(secret);
      const value = response.json().run ?? response.json();
      expect(Buffer.byteLength(value.context.sources[0].content)).toBeLessThanOrEqual(MAX_DEBUG_FIELD_BYTES);
      expect(value.context.sources[0].content).toContain('[truncated]');
      expect(value.modelDecision.nested).not.toHaveProperty('password');
      expect(response.headers['cache-control']).toBe('no-store');
      if (url.endsWith('debug-bundle')) expect(response.json()).toMatchObject({ appVersion: '0.1.0', gitCommit: 'test-commit', run: { id: run.id }, plans: [], taskAttempts: [], events: expect.any(Array) });
    }
    expect((await app.inject({ url: `/api/runs/${run.id}/debug-bundle` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/api/runs/${other.id}/debug-bundle`, headers: auth })).statusCode).toBe(404);
  });
});

describe('durable model failure diagnostics', () => {
  it('persists planning schema errors, raw output and bundle diagnostics across restart', async () => {
    const bad: ModelAdapter = { pin, complete: async () => ({ value: { summary: 'Invalid plan', apiKey: 'planning-secret', extra: 'a'.repeat(20000) }, rawOutput: '{"summary":"Invalid plan","apiKey":"planning-secret"}' }) };
    const { engine, run, repo, directory } = await setup(bad);
    // The first invalid plan schedules one durable repair attempt.
    let status = await engine.advance(run.id);
    for (let i = 0; i < 3 && status !== 'failed'; i++) status = await engine.advance(run.id);
    expect(status).toBe('failed');
    const persisted = JSON.parse(await readFile(join(directory, `${run.id}.json`), 'utf8'));
    expect(persisted.calls[0].validationErrors).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'nodes' })]));
    expect(persisted.calls[0].rawOutput).toContain('Invalid plan');
    expect(persisted.calls[0].rawOutput).not.toContain('planning-secret');
    expect(persisted.events.find((e: any) => e.type === 'run.failed').data).toHaveProperty('rawOutput');
    await repo.close(); await repo.init();
    expect(debugBundle(await repo.get(run.id)).validationErrors).toHaveLength(2);
  });
  it('records invalid JSON provider output and validation errors', async () => {
    const bad: ModelAdapter = { pin, complete: async () => { throw new ModelResponseRejected('Model response did not contain valid JSON', { inputTokens: 1, outputTokens: 2 }, 'Not JSON api_key=provider-secret'); } };
    const { engine, run, repo } = await setup(bad);
    expect(await engine.advance(run.id)).toBe('failed');
    const call = (await repo.get(run.id)).calls[0]!;
    expect(call.rawOutput).toContain('Not JSON'); expect(call.rawOutput).not.toContain('provider-secret');
    expect(call.validationErrors?.[0]?.message).toContain('valid JSON');
  });
  it('records missing structured finish data on repair and final failure', async () => {
    const bad: ModelAdapter = { pin, complete: async request => ({ value: request.system.includes('Plan a real deliverable') ? plan : { type: 'finish', title: 'Pulse', content: 'No structured data api_key=finish-secret', evidenceRefs: [], artifactType: 'project-pulse/1' } }) };
    const { engine, repo } = await setup(bad);
    const run = await engine.create({ goal: 'Project Pulse', builtinSkill: 'project-pulse/1' }, 'alice', 'team-a');
    await engine.advance(run.id);
    await engine.command(run.id, 'approve', { planHash: (await repo.get(run.id)).plans[0]!.hash, planVersion: (await repo.get(run.id)).plans[0]!.version });
    expect(await engine.advance(run.id)).toBe('running');
    const repairing = await repo.get(run.id);
    expect(repairing.calls.at(-1)?.validationErrors?.[0]?.message).toContain('finish.structured');
    expect(repairing.events.find(e => e.type === 'model.validation_failed')?.data.rawOutput).toContain('No structured data');
    expect(await engine.advance(run.id)).toBe('failed');
    const failed = await repo.get(run.id);
    expect(failed.steps[0]?.failureReason).toContain('repair failed');
    const bundle = debugBundle(failed);
    expect(bundle.graphs.execution.nodes.find(node => node.type === 'step')).toMatchObject({ status: 'failed', metadata: { failureReason: expect.stringContaining('repair failed') } });
    expect(bundle.modelRawOutput).toHaveLength(3);
    expect(bundle.validationErrors).toHaveLength(2);
    expect(JSON.stringify(bundle)).not.toContain('finish-secret');
  });
});

describe('share storage and redaction helpers', () => {
  it('keeps in-memory capabilities isolated and revokes idempotently', async () => {
    const store = new InMemoryRunShareStore(); const { token, share } = newRunShare('run_one', 60);
    await store.create(share); share.revokedAt = 'changed';
    expect(activeShare(await store.find(hashShareToken(token)))).toBe(true);
    expect(await store.list('run_other')).toEqual([]);
    expect(await store.revoke('run_other', share.id, new Date().toISOString())).toBe(false);
    expect(await store.revoke('run_one', share.id, new Date().toISOString())).toBe(true);
    expect(activeShare(await store.find(hashShareToken(token)))).toBe(false);
    expect(JSON.stringify(await store.list('run_one'))).not.toContain(token);
  });
  it('scrubs free-text credentials and nested JSON without losing usage counters', () => {
    const result = redactRunData({ usage: { inputTokens: 2, outputTokens: 3 }, ACCESS_TOKEN: 'hidden-value', environment: { CUSTOM: 'env-value' }, note: 'hidden-value env-value Bearer abcdefgh ?token=query-secret https://user:pass@example.com', blob: '{"api_key":"json-secret","ok":true}', text: 'a'.repeat(20000) });
    expect(result.usage).toEqual({ inputTokens: 2, outputTokens: 3 });
    for (const secret of ['hidden-value', 'env-value', 'abcdefgh', 'query-secret', 'user:pass', 'json-secret']) expect(JSON.stringify(result)).not.toContain(secret);
    expect(Buffer.byteLength(capDebugField('😀'.repeat(9000)))).toBeLessThanOrEqual(MAX_DEBUG_FIELD_BYTES);
  });
  it('does not take a sign-in form field or a selector for a credential, and still hides real ones', () => {
    const say = (text: string) => redactRunData({ text, copy: 'bot-demo@example.org hunter2-value' });
    for (const field of ['auth-email', 'auth_email', 'auth-username', 'auth-user-name', 'auth-phone']) {
      expect(say(`type #${field}=bot-demo@example.org`)).toEqual({ text: `type #${field}=bot-demo@example.org`, copy: 'bot-demo@example.org hunter2-value' });
    }
    expect(say('click #auth-go:has-text("Create account")').text).toBe('click #auth-go:has-text("Create account")');
    // Only a colon directly before the pseudo-class is a selector.
    for (const text of ['password=not(hunter2-value', 'password: has(hunter2-value']) expect(say(text).text).not.toContain('hunter2-value');
    for (const field of ['auth', 'auth-pass', 'auth-email-token', 'auth-email-code', 'x-auth-key', 'password', 'email-password', 'auth-username-secret']) {
      expect(JSON.stringify(say(`type #${field}=hunter2-value`)), field).not.toContain('hunter2-value');
    }
  });
  it('scrubs short credentials, private keys and fenced or incomplete JSON environment data', () => {
    const result = redactRunData({ password: 'pin', note: 'password was pin',
      output: '```json\n{"env":{"CUSTOM":"fenced-secret"},"note":"fenced-secret"}\n```',
      incomplete: '{"env":{"CUSTOM":"partial-secret"},"answer":',
      text: 'private_key=private-value API key: key-value',
    });
    for (const secret of ['pin', 'fenced-secret', 'partial-secret', 'private-value', 'key-value']) expect(JSON.stringify(result)).not.toContain(secret);
    let deep: unknown = { apiKey: 'deep-secret' };
    for (let i = 0; i < 100; i++) deep = { nested: deep };
    expect(JSON.stringify(redactRunData(deep))).not.toContain('deep-secret');
  });
  it('does not treat a tool receipt\'s admission record as a credential: the answer keeps its dates, numbers and tool names', () => {
    // run_016b04cf (2026-11-30): `authorization` on each receipt made `web-search`, `1` and the task ids "secrets",
    // so the shared weather brief read 「2026年12月[REDACTED]日…最低-[REDACTED]℃」 and the view had 423 masks.
    const answer = '北京明日天气简报（2026年12月1日 星期二）最高11℃、最低-1℃，用 web-search 和 web-fetch 查到的。';
    const admission = (toolId: string, taskId: string) => ({ toolId, toolVersion: '1', taskId, capabilityGrant: `grant_${taskId}`, idempotencyKey: `tool:${taskId}:1`, decision: 'authorized', reason: 'admitted', settledAt: '2026-11-30T10:49:43.850Z' });
    const run = {
      allowedTools: ['web-search@1', 'web-fetch@1'],
      artifacts: [{ id: 'artifact_1', content: answer }],
      toolReceipts: [
        { schemaVersion: 'receipt/1', operation: 'search', inputRefs: ['search'], authorization: admission('web-search', 'search') },
        { schemaVersion: 'receipt/1', operation: 'fetch', inputRefs: ['fetch'], authorization: admission('web-fetch', 'fetch') },
      ],
    };
    const shared = redactRunData(run, { credentialSource: run, omitRawProviderText: true, capFields: false });
    expect(shared.artifacts[0]!.content).toBe(answer);
    expect(shared.allowedTools).toEqual(['web-search@1', 'web-fetch@1']);
    expect(shared.toolReceipts[0]).toMatchObject({ schemaVersion: 'receipt/1', operation: 'search', inputRefs: ['search'], authorization: { toolId: 'web-search', decision: 'authorized' } });
    expect(JSON.stringify(shared)).not.toContain('[REDACTED]');
    // A real credential beside it is still removed, and its value scrubbed where it was copied.
    const leaky = { ...run, toolReceipts: [{ ...run.toolReceipts[0], authorization: { ...admission('web-search', 'search'), token: 'tok-leaked-value' } }], note: 'copied tok-leaked-value' };
    const scrubbed = JSON.stringify(redactRunData(leaky, { credentialSource: leaky }));
    expect(scrubbed).not.toContain('tok-leaked-value');
    expect(redactRunData({ authorization: 'Bearer abc.def', note: 'x' }).authorization).toBeUndefined();
    expect(JSON.stringify(redactRunData({ headers: { authorization: { scheme: 'Bearer', value: 'opaque-header-secret' } }, note: 'opaque-header-secret' }))).not.toContain('opaque-header-secret');
  });
  it('keeps the admission decision that tool events record as a plain word', () => {
    // After #272 the receipts on run_016b04cf still read `"decision":"[REDACTED]"`: each tool.completed event records
    // `authorization: 'authorized'`, and that string was still collected as a secret.
    const run = {
      events: [{ type: 'tool.completed', data: { toolId: 'web-search', authorization: 'authorized' } }, { type: 'tool.result_discarded', data: { authorization: 'pending' } }],
      toolReceipts: [{ operation: 'search', authorization: { toolId: 'web-search', toolVersion: '1', taskId: 'search', decision: 'authorized', reason: 'admitted' } }],
      note: 'The call was authorized.',
    };
    const shared = redactRunData(run, { credentialSource: run, capFields: false });
    expect(JSON.stringify(shared)).not.toContain('[REDACTED]');
    expect(shared.events[0]!.data).toEqual({ toolId: 'web-search', authorization: 'authorized' });
    expect(shared.toolReceipts[0]!.authorization).toMatchObject({ decision: 'authorized' });
    // The same pair quoted inside text (a prompt or an observation) is not a credential either.
    const quoted = { ...run, calls: [{ prompt: 'observations: [{"tool":"web-search","authorization":"authorized"}] and authorization: isolated' }] };
    const quotedView = redactRunData(quoted, { credentialSource: quoted, capFields: false });
    expect(JSON.stringify(quotedView)).not.toContain('[REDACTED]');
    expect(quotedView.calls[0]!.prompt).toBe(quoted.calls[0]!.prompt);
    // Any other authorization string is still a credential.
    const leaky = { events: [{ data: { authorization: 'opaque-auth-value' } }], note: 'copied opaque-auth-value', text: 'authorization: other-auth-value' };
    const leakyView = JSON.stringify(redactRunData(leaky, { credentialSource: leaky }));
    expect(leakyView).not.toContain('opaque-auth-value');
    expect(leakyView).not.toContain('other-auth-value');
  });
  it('never scrubs one- or two-character values across a Run, but still removes the field', () => {
    const result = redactRunData({ apiKey: '1', token: 'ab', note: '12月1日 最低-1℃，ab 测试' }, { capFields: false });
    expect(result).toEqual({ note: '12月1日 最低-1℃，ab 测试' });
  });
  it('keeps prose whose key only starts with a sensitive word, and still scrubs real credential keys', () => {
    const title = '来源：Licenseware《Enterprise AI Tokenomics: Landscape of AI Pricing, Nov 2026》 Secretary: Alice';
    const kept = redactRunData({ text: `${title}\nLandscape again`, sourceValue: { note: title } }, { capFields: false });
    expect(kept.text).toBe(`${title}\nLandscape again`);
    const scrubbed = JSON.stringify(redactRunData({ text: 'accessToken: camel-secret ACCESS_TOKEN=caps-secret cookies: crumb-secret sessionId: sid-secret TOKEN: bare-secret' }));
    for (const secret of ['camel-secret', 'caps-secret', 'crumb-secret', 'sid-secret', 'bare-secret']) expect(scrubbed).not.toContain(secret);
    // Keys written as one word still count, whatever (or however many) words follow the sensitive one.
    // Each value ends in `x`, so one redaction cannot hide another (`leak1x` is not inside `leak11x`).
    const keys = ['secretkey', 'SECRETKEY', 'tokenid', 'PASSWORDHASH', 'clientsecretvalue', 'passwordconfirm', 'passwordsalt', 'privatekeypem',
      'secretkeyvalue', 'PASSWORDHASHVALUE', 'tokenomicsKey', 'tokenizerKey', 'Tokenized key', 'tokenized', 'env', 'ENVFILE', 'envKey', 'dev_env', 'environment',
      'envs', 'envkey', 'envvars', 'envjson', 'envfile', 'Envconfig', 'envpwd', 'envcreds'];
    const values = keys.map((_, i) => `leak${i}x`);
    const joined = JSON.stringify(redactRunData({ text: keys.map((key, i) => `${key}=${values[i]}`).join(' ') }));
    for (const value of values) expect(joined).not.toContain(value);
    const prose = 'Tokenizer: BPE Secretary: Alice TOKENOMICS: report Passwordless: yes Tokenization: text Secretive: no Environmental: carbon Envoy: proxy envelope=sealed Envision: plan';
    expect(redactRunData({ text: prose }).text).toBe(prose);
  });
  it('ships the SQL migration used by locked adapter bootstrap', async () => {
    expect((await readFile(new URL('../src/adapters/migrations/001-run-shares.sql', import.meta.url), 'utf8')).trim()).toBe(runSharesMigration);
  });
  it.skipIf(!process.env.AEEIS_TEST_DATABASE_URL)('persists hashed shares and revocation across Postgres instances', async () => {
    const db = await isolatedPostgres(process.env.AEEIS_TEST_DATABASE_URL!);
    const repo = new PostgresRunRepository(db.url), second = new PostgresRunRepository(db.url), pool = new pg.Pool({ connectionString: db.url });
    try {
      await Promise.all([repo.init(), second.init()]);
      const run = await new AgentEngine(repo, model).create({ goal: 'Share Postgres' });
      const { token, share } = newRunShare(run.id, 60); await repo.shares.create(share);
      expect(activeShare(await second.shares.find(hashShareToken(token)))).toBe(true);
      expect(JSON.stringify((await pool.query('SELECT * FROM aeeis_run_shares')).rows)).not.toContain(token);
      expect(await second.shares.revoke(run.id, share.id, new Date().toISOString())).toBe(true);
      expect(activeShare(await repo.shares.find(hashShareToken(token)))).toBe(false);
    } finally { await pool.end(); await repo.close(); await second.close(); await db.close(); }
  });
});

describe('debug redaction hardening', () => {
  it.each([
    'Observation: {"rawOutput":"PRIVATE_PROVIDER", "safe":',
    'Observation: {"raw_output":"PRIVATE_PROVIDER with \\"quotes\\" and }", "safe":',
    'Observation: {"providerText":"PRIVATE_PROVIDER without a closing quote',
    'Observation: {"reasoning_content":{"text":"PRIVATE_PROVIDER","nested":[1,2]}, "safe":',
    'Observation: {"\\u0072awOutput":"PRIVATE_PROVIDER", "safe":',
    'Observation: rawResponse=PRIVATE_PROVIDER; safe=retained',
    'Observation: rawText=PRIVATE_PROVIDER prose PRIVATE_PROVIDER_TAIL; safe=retained',
    `Observation: ${JSON.stringify(JSON.stringify({ rawOutput: 'PRIVATE_PROVIDER', safe: 'retained' }))}`,
    `Observation: ${JSON.stringify('{"provider_output":"PRIVATE_PROVIDER", "safe":')}`,
  ])('scrubs raw-provider assignments and embedded JSON string literals from %s', text => {
    const result = redactRunData({ text }, { omitRawProviderText: true });
    expect(result.text).not.toContain('PRIVATE_PROVIDER');
    expect(result.text).toContain('Observation:');
    if (text.includes('safe')) expect(result.text).toContain('safe');
    expect(redactRunData({ text }).text).toContain('PRIVATE_PROVIDER');
  });
  it('strips nested encoded JSON and multiple prose JSON fragments with escaped delimiters', () => {
    const first = JSON.stringify({ safe: 'Quoted "} [" value', nested: JSON.stringify([{ raw_text: 'PRIVATE_ENCODED', safe: 'retained nested' }]) });
    const second = JSON.stringify([{ provider_output: { content: 'PRIVATE_OBJECT' }, safe: 'retained array' }]);
    const result = redactRunData({ text: `Before ${first} between ${second} after` }, { omitRawProviderText: true });
    expect(result.text).not.toContain('PRIVATE_');
    expect(result.text).toContain('Quoted');
    expect(result.text).toContain('retained nested');
    expect(result.text).toContain('retained array');
    expect(result.text).toContain('between');
    expect(result.text).toContain('after');
  });
  it('scrubs session credentials and copied values inside prose-wrapped and incomplete JSON', () => {
    const text = 'Here is the response: {"summary":"copied-session copied-api-key", "session_id":"copied-session", "api_key":"copied-api-key"}\n'
      + 'session_id=plain-session\n{"session-id":"partial-session", "summary":';
    const out = JSON.stringify(redactRunData({ rawOutput: text }));
    for (const value of ['copied-session', 'copied-api-key', 'plain-session', 'partial-session']) expect(out).not.toContain(value);
    expect(out).toContain('Here is the response');
  });
  it('scrubs cookies, auth headers, capability URLs, tk_ tokens and nested env blocks', () => {
    const share = 'b'.repeat(43);
    const text = [
      'Cookie: sid=COOKIESECRET1', 'Set-Cookie: s=SETCOOKIESECRET', 'X-Auth-Token: XAUTHSECRET',
      `see https://aeeis.example/share/${share} and /api/share/${share}/debug-bundle`,
      'https://bucket.example/o?X-Amz-Signature=AMZSIG123&sig=SIGSECRET&code=OAUTHCODE',
      'tool token tk_live_ABCDEFGHIJKL',
      '{"env": {"A": {"B": "x"}, "LEAK": "NESTEDENVSECRET"} trailing',
    ].join('\n');
    const out = JSON.stringify(redactRunData({ rawOutput: text, headers: { cookie: 'HDRCOOKIE', 'x-auth': 'HDRXAUTH' } }));
    for (const secret of ['COOKIESECRET1', 'SETCOOKIESECRET', 'XAUTHSECRET', share, 'AMZSIG123', 'SIGSECRET', 'OAUTHCODE', 'tk_live_ABCDEFGHIJKL', 'NESTEDENVSECRET', 'HDRCOOKIE', 'HDRXAUTH'])
      expect(out).not.toContain(secret);
    expect(out).toContain('trailing');
  });
  it('bounds arrays so a share holder cannot force unbounded export work', () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({ i, text: `item ${i}` }));
    const out = redactRunData({ events: items }) as { events: unknown[] };
    expect(out.events.length).toBe(501);
    expect(out.events[0]).toContain('4500 earlier items truncated');
    expect(out.events.at(-1)).toMatchObject({ i: 4999 });
  });
});
