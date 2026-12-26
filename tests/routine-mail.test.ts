import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { MAX_REPORT_CHARS, reportHtml, routineMail } from '../src/mail/report-mail.js';
import { formatMessage, MailError, type MailMessage } from '../src/mail/smtp-mailer.js';
import { InMemoryRoutineMailStore, JsonRoutineMailStore, MAX_MAIL_ATTEMPTS, PostgresRoutineMailStore, RoutineMails, runMailProjection, type RoutineMailStore } from '../src/routine-mail.js';
import { InMemoryRoutineStore, RoutineService } from '../src/routines.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { earlierAnswer } from '../src/runtime/thread-history.js';
import type { ModelAdapter } from '../src/runtime/model.js';
import { FileConversationStore } from '../src/adapters/conversation-store.js';
import { fakeGoogle } from './support/fake-google.js';
import { buildApp } from '../src/runtime/http.js';
import type { AgentRun } from '../src/runtime/contracts.js';
import { GoogleSignIn } from '../src/security/google-signin.js';
import { InMemoryTenantMemberStore, TenantMembers } from '../src/tenant-members.js';
import { isolatedPostgres } from './support/postgres.js';
import { PostgresRunRepository } from '../src/runtime/repository.js';
import { projectRun } from '../src/runtime/run-projections.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); while (cleanup.length) await cleanup.pop()!(); });
const scope = { owner: 'alice', tenantId: 'team-a' };
const daily = { kind: 'schedule' as const, calendar: { frequency: 'daily' as const, timeZone: 'Asia/Singapore', time: '07:50' } };
const mailInput = { to: 'a@x2v.co', kind: 'report' as const, name: '简报', at: '2026-12-22T23:50:00.000Z', timeZone: 'Asia/Singapore', url: 'https://aeeis.com/runs/run_1' };

describe('the mail', () => {
  it('is named after the routine and its local day, and carries the report as text and as HTML', () => {
    const mail = routineMail({ ...mailInput, text: '# 今日\n\n**要点** [来源](https://news.example/1)' });
    expect(mail.subject).toBe('简报 · 12月23日');
    expect(mail.text).toContain('**要点** [来源](https://news.example/1)');
    expect(mail.text).toContain('https://aeeis.com/runs/run_1');
    expect(mail.html).toContain('<strong>要点</strong> <a href="https://news.example/1">来源</a>');
    const raw = formatMessage({ from: { address: 's@x2v.co' } }, mail);
    const boundary = /boundary="([^"]+)"/.exec(raw)![1]!;
    const parts = raw.split(`--${boundary}`).slice(1, -1).map(part => Buffer.from(part.split('\r\n\r\n')[1]!, 'base64').toString('utf8').replace(/\r\n/g, '\n'));
    expect(parts).toEqual([mail.text, mail.html]);
    expect(raw.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });
  it('shows what a page wrote as text: no markup, pictures or script links', () => {
    const html = reportHtml('<img src=x onerror=alert(1)> ![像素](https://t.example/p.png) [点](javascript:alert(1)) <b>粗</b>\n\n<script>x</script>\n\n[好](https://a.example/?a=1&b="2)');
    expect(html).not.toMatch(/<img|<script|<b>|javascript:/);
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('像素');
  });
  it('ends a report with buttons to rate it and to its drafts, and leaves them out when there is no report to read', () => {
    const url = mailInput.url;
    const mail = routineMail({ ...mailInput, text: '# 出稿包\n\n## 知乎短帖\n\n先拿自己的评测集试一遍再切。\n\n## X 短帖\n\n先按新价格重算一遍成本。' });
    expect([...mail.html.matchAll(/<a href="([^"]+)" style[^>]*>([^<]+)</g)].map(item => [item[2], item[1]])).toEqual([['有用', `${url}#useful`], ['没用', `${url}#useless`], ['2 篇稿件，逐篇复制', `${url}#drafts`]]);
    expect(mail.text).toContain(`有用：${url}#useful\n没用：${url}#useless\n2 篇稿件，逐篇复制：${url}#drafts`);
    expect(routineMail({ ...mailInput, text: '今天没有大事。' }).text).not.toContain('#drafts');
    for (const other of [routineMail({ ...mailInput, name: undefined }), routineMail({ ...mailInput, kind: 'failed', text: '模型没有回答' })]) expect(other.text + other.html).not.toMatch(/#useful|#drafts/);
  });
  it('puts why the review turned a report down before its text, and asks for no rating', () => {
    const text = '# 出稿包\n\n## 知乎短帖\n\n先拿自己的评测集试一遍再切。', reasons = ['只有 1 条能用 <img src=x>', '没有日期'];
    const mail = routineMail({ ...mailInput, kind: 'rejected', text, reasons });
    expect(mail.subject).toBe('简报复核没通过 · 12月23日');
    const order = ['简报写了，但复核没通过。', '- 只有 1 条能用', '- 没有日期', '# 出稿包', '#drafts'].map(part => mail.text.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b)); expect(order[0]).toBe(0);
    expect(mail.html.indexOf('复核没通过的原因')).toBeLessThan(mail.html.indexOf('<h1>出稿包'));
    expect(mail.html).toContain('<li>只有 1 条能用 &lt;img src=x&gt;</li>');
    expect(mail.text + mail.html).not.toMatch(/#useful|#useless|这份报告有用吗/);
    // Without the text its reasons are not told either: a private routine, or one that may not be read any more.
    const bare = routineMail({ ...mailInput, kind: 'rejected', name: undefined, reasons });
    expect(bare.text).toContain('一个例程写了，但复核没通过。正文和原因请在 AEEIS 里看。');
    expect(bare.text + bare.html).not.toContain('没有日期');
  });
  it('says a report was left unfinished, and which steps are missing, before the part that exists', () => {
    const mail = routineMail({ ...mailInput, kind: 'unfinished', text: '# 检索结果', reasons: ['撰写出稿包'] });
    expect(mail.subject).toBe('简报没做完 · 12月23日');
    expect(mail.text).toMatch(/^简报没做完就停下了。下面是停下之前写好的部分[\s\S]*还没做的步骤：\n- 撰写出稿包[\s\S]*# 检索结果/);
    expect(mail.text + mail.html).not.toMatch(/#useful|复核没通过/);
  });
  it('cuts a very long report and names no private one', () => {
    const long = routineMail({ ...mailInput, text: '长'.repeat(MAX_REPORT_CHARS + 5) });
    expect(long.text).toContain('后面还有，完整内容在这里');
    const hidden = routineMail({ ...mailInput, name: undefined });
    expect(hidden.subject).toBe('一个例程写好了 · 12月23日');
    expect(hidden.text).toContain('正文请在 AEEIS 里看');
  });
});

async function setup(store: RoutineMailStore = new InMemoryRoutineMailStore()) {
  let now = '2026-12-22T00:00:00.000Z', count = 0, fail: Error | undefined, address: string | undefined = 'alice@x2v.co', startError: Error | undefined;
  const runs = new Map<string, AgentRun>(), sent: MailMessage[] = [];
  const routines = new RoutineService(new InMemoryRoutineStore(), async () => { if (startError) throw startError; return { conversationId: 'c', taskId: 't', runId: `run_${++count}` }; }, { now: () => now, runActive: async id => runs.get(id)?.status === 'running' });
  const mails = new RoutineMails(store, routines, {
    mailer: { send: async message => { if (fail) throw fail; sent.push(message); } }, publicAddress: 'https://aeeis.com', address: async () => address,
    run: async id => { const run = runs.get(id); return run && runMailProjection.project(run); }, report: async ({ id }) => { const run = runs.get(id)!; if (run.error) throw new Error(run.error); return `报告 ${id}`; }, now: () => now,
  });
  const { routine } = await routines.create({ agentId: 'bot_a', name: '简报', prompt: '写', trigger: daily }, scope);
  return {
    store, routines, mails, routine, sent, at: (value: string) => { now = value; }, fail: (error?: Error) => { fail = error; }, address: (value?: string) => { address = value; }, failStart: (error?: Error) => { startError = error; },
    run: (id: string, status: AgentRun['status'], more: Partial<AgentRun> = {}) => { runs.set(id, { id, ...scope, status, updatedAt: now, privacy: 'internal', artifacts: [], calls: [], ...more } as unknown as AgentRun); },
  };
}

describe('sending', () => {
  it('sends nothing until it is turned on, then each finished report once', async () => {
    const f = await setup();
    await f.routines.runNow(f.routine.id, scope); f.run('run_1', 'succeeded');
    expect(await f.mails.pump()).toBe(0);
    f.at('2026-12-22T01:00:00.000Z');
    expect(await f.mails.set(f.routine.id, true, scope)).toBe(true);
    // The report from before that is old news.
    expect(await f.mails.pump()).toBe(0);
    await f.routines.runNow(f.routine.id, scope); f.run('run_2', 'running');
    expect(await f.mails.pump()).toBe(0);
    f.at('2026-12-22T01:10:00.000Z'); f.run('run_2', 'succeeded');
    expect(await f.mails.pump()).toBe(1);
    expect(await f.mails.pump()).toBe(0);
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0]).toMatchObject({ to: 'alice@x2v.co', subject: '简报 · 12月22日' });
    expect(f.sent[0]!.text).toContain('报告 run_2');
    await f.mails.set(f.routine.id, false, scope);
    await f.routines.runNow(f.routine.id, scope); f.run('run_3', 'succeeded');
    expect(await f.mails.pump()).toBe(0);
  });
  it('tells of a Run that failed or still waits after a minute, but not of one the owner cancelled', async () => {
    const f = await setup(); await f.mails.set(f.routine.id, true, scope);
    await f.routines.runNow(f.routine.id, scope); f.run('run_1', 'needs_input', { question: { taskId: 't', text: '用哪个来源？' } });
    expect(await f.mails.pump()).toBe(0);
    f.at('2026-12-22T00:01:30.000Z');
    expect(await f.mails.pump()).toBe(1);
    expect(f.sent[0]!.subject).toBe('简报停下来等你 · 12月22日');
    expect(f.sent[0]!.text).toContain('用哪个来源？');
    f.run('run_1', 'failed', { error: '模型没有回答' });
    expect(await f.mails.pump()).toBe(1);
    expect(f.sent[1]!.text).toContain('模型没有回答');
    await f.routines.runNow(f.routine.id, scope); f.run('run_2', 'cancelled');
    expect(await f.mails.pump()).toBe(0);
  });
  it('sends the report its review turned down, once, but not work the review never saw', async () => {
    const f = await setup(); await f.mails.set(f.routine.id, true, scope);
    const review = { verdict: 'needs_revision' as const, summary: '还差内容', issues: ['上轮问题 1 未修复：只有 1 条有 receipt_ff83e863-9f92-4200-b31b-86a86c65300b 支持'] };
    const artifacts = [{ id: 'artifact_1', title: '出稿包', content: '稿子', hash: 'a'.repeat(64), evidenceRefs: [] }] as unknown as AgentRun['artifacts'];
    await f.routines.runNow(f.routine.id, scope); f.run('run_1', 'failed', { origin: 'routine', artifacts, review });
    expect(await f.mails.pump()).toBe(1);
    expect(f.sent[0]!.subject).toContain('复核没通过');
    expect(f.sent[0]!.text).toContain('- 只有 1 条有来源记录支持');
    expect(f.sent[0]!.text).toContain('报告 run_1');
    expect(await f.mails.pump()).toBe(0);
    await f.routines.runNow(f.routine.id, scope); f.run('run_2', 'failed', { origin: 'routine', artifacts, error: '模型没有回答' });
    await f.mails.pump();
    expect(f.sent[1]!.subject).toContain('这次没做成');
    expect(f.sent[1]!.text).not.toContain('报告 run_2');
    // Private: neither the text nor what the review said about it.
    await f.routines.runNow(f.routine.id, scope); f.run('run_3', 'failed', { origin: 'routine', artifacts, review, privacy: 'private' });
    await f.mails.pump();
    expect(JSON.stringify(f.sent[2])).not.toMatch(/简报|报告 run_3|来源记录/);
  });
  it('tells of a start that failed every try', async () => {
    const f = await setup(); await f.mails.set(f.routine.id, true, scope);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    f.failStart(new Error('registry unreachable'));
    for (const at of ['00:00:00', '00:00:10', '00:02:00', '00:06:00', '00:16:00']) { f.at(`2026-12-23T${at}.000Z`); await f.routines.pump(); }
    expect(await f.mails.pump()).toBe(1);
    expect(f.sent[0]!.subject).toContain('简报这次没能开始');
    expect(await f.mails.pump()).toBe(0);
  });
  it('sends only a link for a private Run', async () => {
    const f = await setup(); await f.mails.set(f.routine.id, true, scope);
    await f.routines.runNow(f.routine.id, scope); f.run('run_1', 'succeeded', { privacy: 'private' });
    await f.mails.pump();
    expect(JSON.stringify(f.sent[0])).not.toMatch(/简报|报告 run_1/);
    expect(f.sent[0]!.text).toContain('https://aeeis.com/runs/run_1');
  });
  it('still sends the link when the report cannot be read', async () => {
    const f = await setup(); await f.mails.set(f.routine.id, true, scope);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await f.routines.runNow(f.routine.id, scope); f.run('run_1', 'succeeded', { error: 'no access' });
    expect(await f.mails.pump()).toBe(1);
    expect(f.sent[0]!.text).toContain('简报写好了，正文请在 AEEIS 里看。');
    expect(f.sent[0]!.text).not.toContain('no access');
  });
  it('waits longer after each failure, gives up after five, and says why without inside details', async () => {
    const f = await setup(); await f.mails.set(f.routine.id, true, scope);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await f.routines.runNow(f.routine.id, scope); f.run('run_1', 'succeeded');
    f.fail(new MailError('RCPT TO: 550 mailbox full', 550));
    await f.mails.pump(); await f.mails.pump();
    expect(log).toHaveBeenCalledTimes(1);
    expect((await f.mails.status(scope)).on[f.routine.id]).toEqual({ error: 'RCPT TO: 550 mailbox full' });
    f.fail(new Error('connect ECONNREFUSED 10.0.0.1'));
    for (let hour = 1; hour <= 8; hour++) { f.at(`2026-12-22T0${hour}:00:00.000Z`); await f.mails.pump(); }
    expect(log).toHaveBeenCalledTimes(MAX_MAIL_ATTEMPTS);
    expect((await f.mails.status(scope)).on[f.routine.id]).toEqual({ error: '邮件没有发出去' });
    f.fail(); f.at('2026-12-22T09:00:00.000Z');
    await f.routines.runNow(f.routine.id, scope); f.run('run_2', 'succeeded');
    expect(await f.mails.pump()).toBe(1);
    expect((await f.mails.status(scope)).on[f.routine.id]).toEqual({});
    expect(JSON.stringify(log.mock.calls)).not.toContain('alice@x2v.co');
  });
  it('asks again when the same Run stops on another question', async () => {
    const f = await setup(); await f.mails.set(f.routine.id, true, scope);
    await f.routines.runNow(f.routine.id, scope);
    for (const [at, text] of [['00:00', '用哪个来源？'], ['01:00', '发给谁？']] as const) {
      f.at(`2026-12-22T${at}:00.000Z`); f.run('run_1', 'needs_input', { question: { taskId: 't', text } });
      f.at(`2026-12-22T${at}:59.000Z`); expect(await f.mails.pump()).toBe(0);
      f.at(`2026-12-22T${at.replace(':00', ':01')}:00.000Z`); expect(await f.mails.pump()).toBe(1); expect(await f.mails.pump()).toBe(0);
      expect(f.sent.at(-1)!.text).toContain(text);
    }
  });
  it.skipIf(!process.env.AEEIS_TEST_DATABASE_URL)('unpacks a stored Run once per write, not on every pass, and still tries a failed mail again', async () => {
    const db = await isolatedPostgres(process.env.AEEIS_TEST_DATABASE_URL!);
    const repository = new PostgresRunRepository(db.url); await repository.init();
    try {
      const engine = new AgentEngine(repository, { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete: async () => { throw new Error('not used'); } } as ModelAdapter);
      const run = await engine.create({ goal: '写今天的简报', origin: 'routine' }, scope.owner, scope.tenantId);
      let now = new Date().toISOString(), down = true; const sent: MailMessage[] = [];
      const routines = new RoutineService(new InMemoryRoutineStore(), async () => ({ conversationId: 'c', taskId: 't', runId: run.id }), { now: () => now, runActive: async () => false });
      const mails = new RoutineMails(new InMemoryRoutineMailStore(), routines, {
        mailer: { send: async message => { if (down) throw new MailError('down', 451); sent.push(message); } }, publicAddress: 'https://aeeis.com', address: async () => 'alice@x2v.co',
        run: (id, owned) => projectRun(repository, runMailProjection, id, owned), report: async () => '报告', now: () => now,
      });
      const { routine } = await routines.create({ agentId: 'bot_a', name: '简报', prompt: '写', trigger: daily }, scope);
      await mails.set(routine.id, true, scope); await routines.runNow(routine.id, scope);
      const loads = vi.spyOn(repository as unknown as { loadVersions(ids: string[]): Promise<unknown> }, 'loadVersions'), whole = vi.spyOn(repository, 'get');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await mails.pump(); await mails.pump();
      expect(loads).toHaveBeenCalledTimes(1);
      await repository.mutate(run.id, draft => { draft.status = 'succeeded'; });
      whole.mockClear();
      expect(await mails.pump()).toBe(0);
      down = false; now = new Date(Date.parse(now) + 2 * 60_000).toISOString();
      expect(await mails.pump()).toBe(1); expect(await mails.pump()).toBe(0);
      expect(sent).toHaveLength(1);
      expect(loads).toHaveBeenCalledTimes(2);
      expect(whole).not.toHaveBeenCalled();
    } finally { await repository.close(); await db.close(); }
  });
  it('needs an address, refuses a webhook routine, and forgets a deleted one', async () => {
    const f = await setup();
    f.address(undefined);
    expect(await f.mails.set(f.routine.id, true, scope)).toBe(false);
    f.address('alice@x2v.co');
    await expect(f.mails.set(f.routine.id, true, { owner: 'bob', tenantId: 'team-a' })).rejects.toThrow('Unknown routine');
    await f.mails.set(f.routine.id, true, scope);
    // Suspended or removed: no address, no mail.
    f.address(undefined);
    await f.routines.runNow(f.routine.id, scope); f.run('run_1', 'succeeded');
    expect(await f.mails.pump()).toBe(0);
    f.address('alice@x2v.co');
    await f.routines.remove(f.routine.id, scope);
    expect(await f.mails.pump()).toBe(0);
    expect(await f.store.enabled()).toEqual([]);
  });
});

async function storeRules(store: RoutineMailStore, again: RoutineMailStore) {
  const setting = { routineId: 'routine_1', ...scope, since: '2026-12-22T00:00:00.000Z' };
  await store.turnOn(setting); await store.turnOn({ ...setting, since: '2026-12-23T00:00:00.000Z' });
  expect(await again.enabled()).toEqual([setting]);
  // Two workers, one mail.
  const tries = await Promise.all([store.claim('k', setting, '2026-12-22T01:00:00.000Z'), again.claim('k', setting, '2026-12-22T01:00:00.000Z')]);
  expect(tries.filter(Boolean)).toEqual([1]);
  await store.settle('k', scope, { error: 'no' });
  expect(await again.list(scope)).toEqual([{ routineId: 'routine_1', error: 'no' }]);
  expect(await again.list({ ...scope, owner: 'bob' })).toEqual([]);
  expect(await again.claim('k', setting, '2026-12-22T01:00:59.000Z')).toBeUndefined();
  expect(await again.claim('k', setting, '2026-12-22T01:01:00.000Z')).toBe(2);
  expect(await again.claim('k', setting, '2026-12-22T01:02:59.000Z')).toBeUndefined();
  expect(await again.claim('k', setting, '2026-12-22T01:03:00.000Z')).toBe(3);
  expect(await again.claim('k', setting, '2026-12-22T02:00:00.000Z')).toBe(4);
  expect(await again.claim('k', setting, '2026-12-22T03:00:00.000Z')).toBe(5);
  expect(await again.claim('k', setting, '2026-12-23T03:00:00.000Z')).toBeUndefined();
  await again.claim('k2', setting, '2026-12-23T04:00:00.000Z'); await again.settle('k2', scope, { sentAt: '2026-12-23T04:00:01.000Z' });
  expect(await store.claim('k2', setting, '2026-12-24T04:00:00.000Z')).toBeUndefined();
  expect(await store.list(scope)).toEqual([{ routineId: 'routine_1' }]);
  await store.turnOff('routine_1', { ...scope, owner: 'bob' });
  expect(await store.enabled()).toHaveLength(1);
  expect(await store.purgePerson(scope, 1)).toBe(1); expect(await store.purgePerson(scope, 9)).toBe(1); expect(await store.purgePerson(scope, 9)).toBe(1); expect(await store.purgePerson(scope, 9)).toBe(0);
}
describe('the store', () => {
  it('keeps settings and tries on file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aeeis-routine-mail-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
    const store = new JsonRoutineMailStore(join(directory, 'mail.json')); await store.init();
    await storeRules(store, store);
    await store.turnOn({ routineId: 'routine_2', ...scope, since: '2026-12-22T00:00:00.000Z' }); await store.close();
    const reopened = new JsonRoutineMailStore(join(directory, 'mail.json')); await reopened.init();
    expect((await reopened.enabled()).map(item => item.routineId)).toEqual(['routine_2']);
  });
  it.skipIf(!process.env.AEEIS_TEST_DATABASE_URL)('follows the same rules in PostgreSQL across two workers', async () => {
    const db = await isolatedPostgres(process.env.AEEIS_TEST_DATABASE_URL!);
    const first = new PostgresRoutineMailStore(db.url), second = new PostgresRoutineMailStore(db.url);
    try { await first.init(); await second.init(); await storeRules(first, second); }
    finally { await first.close(); await second.close(); await db.close(); }
  });
});

it('offers mail over HTTP only where mail and Google sign-in are set up, to the signed-in address', async () => {
  const members = new TenantMembers(new InMemoryTenantMemberStore(), [{ email: 'alice@x2v.co', principalId: 'alice', tenantId: 'team-a' }]);
  expect(await members.mailAddress(scope)).toBe('alice@x2v.co');
  await members.signedIn({ id: 'alice', tenantId: 'team-a', roles: ['owner'] } as never, { email: 'alice.new@x2v.co', via: 'listed' });
  expect(await members.mailAddress(scope)).toBe('alice.new@x2v.co');
  expect(await members.mailAddress({ owner: 'nobody', tenantId: 'team-a' })).toBeUndefined();

  const plain = buildApp({ repository: new InMemoryRunRepository(), routines: new InMemoryRoutineStore(), routineMail: new InMemoryRoutineMailStore(), mailer: { send: async () => {} } });
  cleanup.push(() => plain.close());
  expect((await plain.inject({ method: 'GET', url: '/api/routines' })).json().mail).toBeUndefined();
  expect((await plain.inject({ method: 'PUT', url: '/api/routines/routine_1/mail', payload: { on: true } })).statusCode).toBe(409);
});

it('lets a signed-in owner turn it on, and mails the finished report through the real app', async () => {
  const google = await fakeGoogle(); cleanup.push(() => google.close());
  const signIn = new GoogleSignIn(google.config({ users: { 'owner@x2v.co': { id: 'owner', tenantId: 'x2v', roles: ['owner'] }, 'bob@x2v.co': { id: 'bob', tenantId: 'x2v', roles: ['owner'] } } }));
  const directory = await mkdtemp(join(tmpdir(), 'aeeis-routine-mail-http-')); cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const conversationStore = new FileConversationStore(directory); await conversationStore.init();
  const repository = new InMemoryRunRepository(), routines = new InMemoryRoutineStore(), sent: MailMessage[] = [];
  const engine = new AgentEngine(repository, { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete: async () => { throw new Error('not used'); } } as ModelAdapter);
  const app = buildApp({ repository, engine, googleSignIn: signIn, tenantMembers: new TenantMembers(new InMemoryTenantMemberStore(), signIn.listedUsers()), authMode: 'google-principal-scoped',
    conversationStore, routines, routineMail: new InMemoryRoutineMailStore(), mailer: { send: async message => { sent.push(message); } } });
  cleanup.push(async () => { await app.close(); await conversationStore.close(); });
  const session = async (email: string, sub: string) => (await google.signIn(app, { sub, email, hd: 'x2v.co' })).cookie!;
  const owner = await session('owner@x2v.co', '1001'), bob = await session('bob@x2v.co', '1002');
  const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => app.inject({ method, url: `/api${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
  const created = await call(owner, 'POST', '/routines', { agentId: 'aeeis', name: '简报', prompt: '写', trigger: daily });
  const id = created.json().routine.id as string;
  expect((await call(owner, 'GET', '/routines')).json().mail).toEqual({ to: 'owner@x2v.co', on: {} });
  expect((await call(bob, 'PUT', `/routines/${id}/mail`, { on: true })).statusCode).toBe(404);
  expect((await call(owner, 'PUT', `/routines/${id}/mail`, { on: true, to: 'x@y.z' })).statusCode).toBe(400);
  expect((await call(owner, 'PUT', `/routines/${id}/mail`, { on: true })).json().mail).toEqual({ to: 'owner@x2v.co', on: { [id]: {} } });
  const run = await engine.create({ goal: '写今天的简报', origin: 'routine' }, 'owner', 'x2v');
  await repository.mutate(run.id, draft => { draft.status = 'succeeded'; draft.artifacts.push({ id: 'artifact_1', title: '简报', content: '# 今日\n\n有新价格。', hash: 'a'.repeat(64), evidenceRefs: [] } as never); });
  await routines.addDelivery({ schemaVersion: 'routine-delivery/1', routineId: id, deliveryId: 'schedule:1', owner: 'owner', tenantId: 'x2v', kind: 'schedule', receivedAt: new Date().toISOString(), startedAt: new Date().toISOString(), state: 'started', attempts: 1, runId: run.id });
  expect(await app.aeeisRoutineMails!.pump()).toBe(1);
  expect(sent[0]).toMatchObject({ to: 'owner@x2v.co', text: expect.stringContaining('有新价格。') });
  expect(sent[0]!.text).toContain(`${signIn.publicAddress()}/runs/${run.id}`);
  // One its review turned down reaches its owner too, but no later Run builds on it.
  const rejected = await engine.create({ goal: '写今天的简报', origin: 'routine' }, 'owner', 'x2v');
  await repository.mutate(rejected.id, draft => { draft.status = 'failed'; draft.error = 'Independent review requires revision.'; draft.review = { verdict: 'needs_revision', summary: '还差内容', issues: ['只找到 1 条'] };
    draft.artifacts.push({ id: 'artifact_2', title: '简报', content: '# 明日\n\n没改好的稿子。', hash: 'b'.repeat(64), evidenceRefs: [] } as never); });
  await routines.addDelivery({ schemaVersion: 'routine-delivery/1', routineId: id, deliveryId: 'schedule:2', owner: 'owner', tenantId: 'x2v', kind: 'schedule', receivedAt: new Date().toISOString(), startedAt: new Date().toISOString(), state: 'started', attempts: 1, runId: rejected.id });
  expect(await app.aeeisRoutineMails!.pump()).toBe(1);
  expect(sent[1]!.text).toMatch(/复核没通过[\s\S]*只找到 1 条[\s\S]*没改好的稿子。/);
  expect(sent[1]!.text).not.toContain('Independent review');
  // Both are sent: later passes ask for the small view of each Run and never load one whole.
  const whole = repository.get.bind(repository), get = vi.spyOn(repository, 'get');
  const projected = vi.fn(async (projection: { project(run: AgentRun): unknown }, id: string, owned: typeof scope) => projection.project(await whole(id, owned)));
  Object.assign(repository, { projected });
  expect(await app.aeeisRoutineMails!.pump()).toBe(0);
  expect(projected).toHaveBeenCalledTimes(2);
  expect(get).not.toHaveBeenCalled();
  const mine = { owner: 'owner', tenantId: 'x2v' };
  expect(await earlierAnswer(repository, run.id, mine, 'internal', async () => {})).toContain('有新价格。');
  expect(await earlierAnswer(repository, rejected.id, mine, 'internal', async () => {})).toBeUndefined();
  expect((await call(bob, 'GET', '/routines')).json().mail).toEqual({ to: 'bob@x2v.co', on: {} });
  expect((await call(owner, 'DELETE', `/routines/${id}`)).statusCode).toBe(204);
  expect((await call(owner, 'GET', '/routines')).json().mail.on).toEqual({});
});
