import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryConversationStore } from '../src/adapters/conversation-store.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import type { ToolGateway } from '../src/integrations.js';
import { InMemoryOwnedBotStore } from '../src/owned-bots.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { buildApp } from '../src/runtime/http.js';

/** One's own Bot gets the browser on every task (`defaultTools`), unless the Bot computer cannot run it right now. */
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); while (cleanup.length) await cleanup.pop()!(); });

async function fixture(options: { check?: () => Promise<void>; configured?: boolean } = {}) {
  const check = vi.fn(options.check ?? (async () => undefined));
  const descriptor = (id: string, version: string, capabilities: string[]) => ({ id, version, capabilities, inputSchema: {}, outputSchema: {} });
  const configured = options.configured ?? true;
  const tools: ToolGateway = {
    listTools: async () => [descriptor('web-search', '1', ['read', 'network']), ...(configured ? [descriptor('browser', '3', ['execute', 'read', 'write', 'network'])] : [])],
    checkTools: async ids => { if (ids.includes('browser')) await check(); },
    invoke: async () => { throw new Error('unused'); },
  };
  const store = new InMemoryConversationStore(); await store.init();
  const runs = new InMemoryRunRepository(), bots = new InMemoryOwnedBotStore();
  const engine = new AgentEngine(runs, { tools, model: { pin: { model: 'fixture', endpoint: 'http://127.0.0.1', promptVersion: 'fixture/1' }, complete: async () => { throw new Error('unused'); } } });
  const bot = await bots.create({ name: '填表', background: '填表单', mark: 'letter', color: '#171717' }, { owner: 'alice', tenantId: 'team-a' });
  const app = buildApp({ repository: runs, engine, conversationStore: store, ownedBots: bots, tools, machineTools: configured ? ['browser'] : [],
    dispatcher: { notify: async () => undefined, close: async () => undefined }, principalTokens: { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] } } });
  cleanup.push(async () => { await app.close(); });
  const headers = { authorization: 'Bearer alice' };
  const say = async (body: Record<string, unknown>, agentId = bot.id) => {
    const conversation = (await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: { title: '填表', agentId } })).json();
    const payload = { text: '打开 example.com 填一下表单', newTask: { title: '填表单' }, intent: 'execute', expectedRevision: conversation.revision, ...body };
    const post = () => app.inject({ method: 'POST', url: `/api/conversations/${conversation.id}/messages`, headers: { ...headers, 'idempotency-key': 'one' }, payload });
    const reply = await post();
    return { reply, again: post, run: reply.json().runId ? await runs.get(reply.json().runId) : undefined };
  };
  return { say, check, runs };
}
const web = { allowedTools: ['web-search@1'], executionReview: 'required' };

describe('the browser as a default tool', () => {
  it('joins the chosen tools of the owner’s own Bot', async () => {
    const { say } = await fixture();
    const { run, reply } = await say({ defaultTools: ['browser'], runOptions: web });
    expect(run?.allowedTools, reply.body).toEqual(['web-search@1', 'browser']);
    expect(run?.approvedTools?.map(tool => `${tool.id}@${tool.version}`)).toEqual(['web-search@1', 'browser@3']);
    expect(reply.json().response).not.toContain('连不上');
  });

  it('is left out while the Bot computer is down: the task still starts, the reply says so, and a resend finds the same Run', async () => {
    const { say, runs } = await fixture({ check: async () => { throw new Error('Sandbox host "vps" is unavailable'); } });
    const { run, reply, again } = await say({ defaultTools: ['browser'], runOptions: web });
    expect(reply.statusCode, reply.body).toBe(202);
    expect(run?.allowedTools).toEqual(['web-search@1']);
    expect(reply.json().response).toContain('Bot 电脑现在连不上，这次没带 browser');
    expect((await again()).json().runId).toBe(run!.id);
    expect(await runs.list()).toHaveLength(1);
  });

  it('does not wait long for a Bot computer that never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { say, check } = await fixture({ check: () => new Promise(() => undefined) });
    const saying = say({ defaultTools: ['browser'], runOptions: web });
    await vi.waitFor(async () => { await vi.advanceTimersByTimeAsync(1000); expect(check).toHaveBeenCalled(); });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await saying).run?.allowedTools).toEqual(['web-search@1']);
  });

  it('a browser the person chose is still refused out loud while the Bot computer is down', async () => {
    const { say, runs } = await fixture({ check: async () => { throw new Error('Sandbox host "vps" is unavailable'); } });
    const { reply } = await say({ defaultTools: ['browser'], runOptions: { ...web, allowedTools: ['web-search@1', 'browser@3'] } });
    expect(reply.statusCode).toBe(409);
    expect(reply.body).toContain('is unavailable');
    expect(await runs.list()).toHaveLength(0);
  });

  it.each([
    ['a built-in Bot’s chat', { defaultTools: ['browser'], runOptions: web }, 'aeeis', ['web-search@1']],
    ['a one-step reply', { text: '你好', defaultTools: ['browser'], runOptions: { allowedTools: [], planning: 'direct', executionReview: 'auto' } }, undefined, []],
    ['a message that does not ask for it', { runOptions: web }, undefined, ['web-search@1']],
  ])('stays out of %s', async (_name, body, agentId, expected) => {
    const { say, check } = await fixture();
    const { run, reply } = await say(body, agentId);
    expect(run?.allowedTools, reply.body).toEqual(expected);
    expect(check).not.toHaveBeenCalled();
  });

  it('is ignored where no browser is configured, and never comes with a discussion', async () => {
    const { say } = await fixture({ configured: false });
    const { run, reply } = await say({ defaultTools: ['browser'], runOptions: web });
    expect(run?.allowedTools).toEqual(['web-search@1']);
    expect(reply.json().response).not.toContain('连不上');
    expect((await say({ intent: 'discuss', defaultTools: ['browser'] })).reply.statusCode).toBe(409);
  });
});
