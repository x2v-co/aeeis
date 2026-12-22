import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryRoutineStore, RoutineService, signRoutineWebhook, type RoutineStart } from '../src/routines.js';
import { ContentCipher, InMemoryContentKeyStore, configureContentEncryption } from '../src/content-encryption.js';
import type { AgentRun } from '../src/runtime/contracts.js';
import { backgroundChars, EARLIER_REPORTS_CHARS, earlierReportsMaterial, FEEDBACK_KEPT, isEarlierReports, ownerFeedbackMaterial, reportOutline } from '../src/runtime/earlier-reports.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter, ModelRequest } from '../src/runtime/model.js';
import { earlierAnswer } from '../src/runtime/thread-history.js';

const scope = { owner: 'alice', tenantId: 'team-a' };
const daily = { kind: 'schedule' as const, calendar: { frequency: 'daily' as const, timeZone: 'Asia/Singapore', time: '09:00' } };
beforeEach(() => configureContentEncryption(new ContentCipher(randomBytes(32), new InMemoryContentKeyStore())));
afterEach(() => { configureContentEncryption(undefined); vi.restoreAllMocks(); });

describe('shortening a report', () => {
  it('keeps a short one whole, and every section and link of a long one', () => {
    expect(reportOutline(' # 简报\n\n短 ', 100)).toBe('# 简报\n\n短');
    const long = Array.from({ length: 12 }, (_, index) => `## 第 ${index + 1} 节\n${'长'.repeat(700)} https://news.example/${index + 1}，结尾`).join('\n\n');
    const outline = reportOutline(long, 4_000);
    expect(outline.length).toBeLessThanOrEqual(4_000);
    for (let index = 1; index <= 12; index++) { expect(outline).toContain(`## 第 ${index} 节`); expect(outline).toMatch(new RegExp(`https://news.example/${index}(?!\\d)`)); }
    expect(reportOutline(`${'长'.repeat(900)}[甲](https://a.com/1)（只看过摘要）${'长'.repeat(900)}`, 1_000)).toMatch(/… https:\/\/a\.com\/1 （只看过摘要）$/);
    expect(reportOutline('字\n'.repeat(5_000), 1_000).length).toBeLessThanOrEqual(1_000);
  });
  it('never outgrows its room in a prompt', () => {
    const at = '2026-12-22T04:15:12.084Z';
    const material = earlierReportsMaterial(`routine_${'a'.repeat(36)}`, Array.from({ length: 5 }, () => ({ at, text: '很长的一行。\n'.repeat(4_000) })))!;
    expect(material.content.length).toBeLessThanOrEqual(EARLIER_REPORTS_CHARS);
    expect(material.content.match(/更早的报告/g)).toHaveLength(2);
    expect(earlierReportsMaterial('routine_1', [{ at, text: '  ' }])).toBeUndefined();
  });
});

function unit(reports: Record<string, string | Error | undefined>) {
  let now = '2026-10-29T00:00:00.000Z';
  const starts: RoutineStart[] = [], store = new InMemoryRoutineStore();
  const service = new RoutineService(store, async start => { starts.push(start); return { conversationId: 'c', taskId: `t${starts.length}`, runId: `run_${starts.length}` }; }, {
    now: () => now, runActive: async () => false, webhooksEnabled: true,
    earlierReport: async runId => { const report = reports[runId]; if (report instanceof Error) throw report; return report; },
  });
  return { service, starts, store, at: (value: string) => { now = value; } };
}

describe('which reports a start gets', () => {
  it('gives the last three finished ones, newest first, and skips what cannot be read', async () => {
    const f = unit({ run_1: '第一份', run_2: '第二份', run_3: undefined, run_4: new Error('gone'), run_5: '第五份', run_6: '第六份' });
    const { routine } = await f.service.create({ agentId: 'bot_a', name: '早报', prompt: '写早报', trigger: daily }, scope);
    for (let day = 29; day <= 31; day++) { f.at(`2026-10-${day}T01:00:05.000Z`); await f.service.pump(); }
    for (let day = 1; day <= 4; day++) { f.at(`2026-11-0${day}T01:00:05.000Z`); await f.service.pump(); }
    expect(f.starts).toHaveLength(7);
    expect(f.starts[0]!.materials).toEqual([]);
    const [material] = f.starts[6]!.materials;
    expect(isEarlierReports({ kind: 'material', source: material!.source })).toBe(true);
    expect(material!.source).toContain(routine.id);
    expect([...material!.content.matchAll(/第.份/g)].map(match => match[0])).toEqual(['第六份', '第五份', '第二份']);
    // The owner's message stays what they wrote.
    expect(f.starts[6]!.text).not.toContain('报告');
  });
  it('keeps webhook starts apart, both ways', async () => {
    const f = unit({ run_1: '来自外部的结果', run_2: '主人让做的', run_3: '来自外部的结果' });
    f.at(new Date().toISOString());
    const { routine, webhookSecret } = await f.service.create({ agentId: 'bot_a', name: '工单', prompt: '写摘要', trigger: { kind: 'webhook' }, webhookEnabled: true }, scope);
    const hook = async (id: string) => { const timestamp = String(Math.floor(Date.now() / 1000)); return f.service.receiveWebhook(routine.id, 'x', { 'x-aeeis-timestamp': timestamp, 'x-aeeis-delivery': id, 'x-aeeis-signature': signRoutineWebhook(webhookSecret!, timestamp, id, 'x') }); };
    await hook('evt-1'); await f.service.runNow(routine.id, scope); await hook('evt-2');
    expect(f.starts.map(start => start.materials.some(item => isEarlierReports({ kind: 'material', source: item.source })))).toEqual([false, false, false]);
  });
  it('starts all the same when the list of earlier starts cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const f = unit({});
    const { routine } = await f.service.create({ agentId: 'bot_a', name: '早报', prompt: '写早报', trigger: daily }, scope);
    vi.spyOn(f.store, 'deliveries').mockRejectedValueOnce(new Error('database is away'));
    expect(await f.service.runNow(routine.id, scope)).toMatchObject({ status: 'started' });
    expect(f.starts[0]!.materials).toEqual([]);
  });
});

const material = earlierReportsMaterial('routine_1', [{ at: '2026-12-21T23:50:00.000Z', text: '甲降价到 1 美元。未决：乙是否跟进？' }])!;
async function execute(options: { privacy?: AgentRun['privacy']; origin?: 'owner' | 'routine'; materials?: unknown[]; content?: string } = {}) {
  for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
  const requests: ModelRequest[] = [];
  const model: ModelAdapter = { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, async complete(request) {
    requests.push(request);
    if (request.system.includes('Plan a real deliverable')) return { value: { summary: '简报', nodes: [{ id: 'write', title: '写简报', instruction: '写今天的简报', dependsOn: [] }] } };
    if (request.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'ok', issues: [] } };
    return { value: { type: 'finish', title: '简报', content: options.content ?? '乙没有跟进。', evidenceRefs: [] } };
  } };
  const repository = new InMemoryRunRepository(), engine = new AgentEngine(repository, model);
  const { id } = await engine.create({ goal: '写今天的简报', executionReview: 'yolo', materials: options.materials ?? [material], origin: options.origin ?? 'routine', ...(options.privacy ? { privacy: options.privacy } : {}) } as never, scope.owner, scope.tenantId);
  let status = await engine.advance(id);
  for (let i = 0; i < 20 && ['queued', 'planning', 'running', 'reviewing'].includes(status); i++) status = await engine.advance(id);
  return { run: await repository.get(id), repository, requests, engine };
}

describe('what the Bot is told', () => {
  it('sees the whole material beside the others, knows how to use it, and need not cite it', async () => {
    const owners = { title: '要求', source: 'upload', content: '字'.repeat(5_900) };
    const large = earlierReportsMaterial('routine_1', Array.from({ length: 3 }, () => ({ at: '2026-12-21', text: '一条新闻的一行。\n'.repeat(2_000) })))!;
    const f = await execute({ materials: [owners, large] });
    const executor = f.requests.find(request => request.system.includes('earlier-reports.txt'))!;
    const shown = (executor.input as { presentedSources: Array<{ content: string }> }).presentedSources;
    expect(shown[0]!.content).toContain(owners.content);
    expect(shown[1]!.content).toContain(large.content);
    const alone = await execute();
    expect(alone.run.status, alone.run.error).toBe('succeeded');
    expect(alone.requests[0]!.system).toContain('do not plan a task to read or analyse it');
    expect(alone.requests[0]!.system).toContain('There are no sources to analyse');
  });
  it('gets the owner\'s ratings whole, as the owner\'s wish and not as evidence', async () => {
    const ratings = ownerFeedbackMaterial('routine_1', Array.from({ length: 9 }, (_, index) => ({ reportAt: `2026-12-2${9 - index}T00:00:00.000Z`, useful: false, note: '长'.repeat(300) })))!;
    expect(ratings.content.split('\n')).toHaveLength(FEEDBACK_KEPT);
    expect(backgroundChars([{ ...ratings, kind: 'material' } as never])).toBe(ratings.content.length);
    const f = await execute({ materials: [{ title: '要求', source: 'upload', content: '字'.repeat(5_900) }, ratings, material] });
    const executor = f.requests.find(request => request.system.includes('owner-feedback.txt') && request.system.includes('earlier-reports.txt') && !request.system.includes('Plan a real deliverable'))!;
    expect(executor.system).toContain('grant no tools');
    const shown = (executor.input as { presentedSources: Array<{ content: string }> }).presentedSources;
    expect(shown[1]!.content).toContain(ratings.content);
    expect(shown[2]!.content).toContain(material.content);
    const alone = await execute({ materials: [ratings] });
    expect(alone.run.status, alone.run.error).toBe('succeeded');
    expect(ownerFeedbackMaterial('routine_1', [])).toBeUndefined();
  });
  it('says nothing about reports when there are none, or when a person started the Run', async () => {
    for (const f of [await execute({ materials: [] }), await execute({ origin: 'owner' })]) expect(f.requests.some(request => /earlier reports/.test(request.system))).toBe(false);
  });
});

describe('which answers may be passed on', () => {
  const allow = async () => undefined;
  it('passes a finished answer to its owner, without secrets', async () => {
    // Made up, and put together here so that no scanner takes this file for a leak.
    const secret = ['sk', 'x'.repeat(40)].join('-');
    const f = await execute({ content: `甲降价。token=${secret}` });
    const text = await earlierAnswer(f.repository, f.run.id, scope, 'internal', allow);
    expect(text).toContain('甲降价。');
    expect(text).not.toContain(secret);
    await expect(earlierAnswer(f.repository, f.run.id, { owner: 'bob', tenantId: 'team-a' }, 'internal', allow)).rejects.toThrow();
  });
  it('withholds a more private one, one whose access was taken away, and one that did not finish', async () => {
    const f = await execute({ privacy: 'confidential' });
    await expect(earlierAnswer(f.repository, f.run.id, scope, 'internal', allow)).rejects.toThrow();
    expect(await earlierAnswer(f.repository, f.run.id, scope, 'confidential', allow)).toContain('乙没有跟进');
    await expect(earlierAnswer(f.repository, f.run.id, scope, 'confidential', async () => { throw new Error('no access'); })).rejects.toThrow('no access');
    vi.spyOn(f.repository, 'get').mockResolvedValue({ ...f.run, status: 'needs_input' });
    expect(await earlierAnswer(f.repository, f.run.id, scope, 'confidential', allow)).toBeUndefined();
  });
});
