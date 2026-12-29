import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerSandbox } from '../src/docker-sandbox.js';
import { LocalToolGateway } from '../src/local-tools.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { repeatsWithoutChange, runsAgain, shortenedMachineResult } from '../src/runtime/machine-results.js';
import { boundedExecutorInput, boundedObservations, EARLIER_RESULT_EXCERPT_CHARS, EXECUTOR_PROMPT_CHARS, receiptsWithEarlierResults } from '../src/runtime/prompt-context.js';

/** Issue 397: what a Bot is told about files and commands on its own computer. The engine, gateway and runner.py are real;
 * only Docker is replaced, by running runner.py here on a temporary folder. */
let root: string, gateway: LocalToolGateway;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'aeeis-397-')); await mkdir(join(root, 'box')); });
afterEach(async () => { vi.restoreAllMocks(); await gateway.close(); await rm(root, { recursive: true, force: true }); });
type Call = [string, any] | ((view: any) => [string, any] | undefined);
async function run(calls: Call[] | ((view: any) => [string, any] | undefined)) {
  const tools = ['read', 'write', 'shell'];
  await writeFile(join(root, 'c.json'), JSON.stringify({ schemaVersion: 'local-tools/1', workspaceRoot: join(root, 'w'), stateDirectory: join(root, 's'), tools, defaultAllowedTools: [] }));
  gateway = await LocalToolGateway.load(join(root, 'c.json'));
  vi.spyOn(gateway, 'checkTools' as any).mockResolvedValue(undefined);
  vi.spyOn(DockerSandbox.prototype, 'imageId').mockResolvedValue(`sha256:${'a'.repeat(64)}`);
  let executed = 0;
  vi.spyOn(DockerSandbox.prototype, 'execute').mockImplementation((async (_r: any, tool: any, input: any) => {
    executed++;
    const code = `import json,sys
from pathlib import Path
sys.dont_write_bytecode=True
sys.path.insert(0,${JSON.stringify(join(process.cwd(), 'sandbox'))})
import runner
b=Path(${JSON.stringify(root)}); runner.ROOT=b/'box'; runner.LIVE=b/'live'; runner.OUTPUT_LOGS=b/'logs'
a=json.load(sys.stdin)
try: print(json.dumps({'status':'completed','output':runner.perform(a['t'],a['i'],20)}))
except runner.ToolError as e: print(json.dumps({'status':e.status,'output':{'error':str(e),**({'errorCode':e.code} if e.code else {}),**({'details':e.details} if e.details else {})}}))`;
    const p = spawnSync('python3', ['-I', '-c', code], { input: JSON.stringify({ t: tool, i: input }), encoding: 'utf8' });
    if (p.status) throw new Error(p.stderr);
    return { schemaVersion: 'sandbox-output/2', files: [], ...JSON.parse(p.stdout) };
  }) as any);
  const repo = new InMemoryRunRepository(); let n = 0; const views: any[] = [];
  const engine = new AgentEngine(repo, { tools: gateway, executionLimits: { maxNodeIterations: 40 }, model: { pin: { model: 'm', endpoint: 'http://localhost', promptVersion: 't/1' }, async complete(q: any) {
    if (q.system.includes('Plan a real deliverable')) return { value: { summary: 's', nodes: [{ id: 'w', title: 'W', instruction: 'x', dependsOn: [] }] } };
    if (q.system.includes('Independently review')) return { value: { verdict: 'accepted', summary: 'ok', issues: [] } };
    if (q.input.observations.length) views.push(q.input.observations.at(-1));
    const next = typeof calls === 'function' ? calls : calls[n++];
    const c = q.input.executionBudget?.finalOnly ? undefined : typeof next === 'function' ? next(views.at(-1)?.result) : next;
    return { value: c ? { type: 'capability', toolId: c[0], toolVersion: '3', input: c[1], purpose: 'p' } : { type: 'finish', title: 'T', content: 'done', evidenceRefs: [] } };
  } } as any });
  const r = await engine.create({ goal: 'g', allowedTools: tools, actionPolicy: { allow: tools }, maxModelCalls: 50 });
  for (let i = 0; i < 90; i++) { const c = await repo.get(r.id); if (c.status === 'needs_approval') await engine.command(r.id, 'approve', { planHash: c.plans.at(-1)!.hash, planVersion: c.plans.at(-1)!.version }); if (['succeeded', 'failed', 'unknown'].includes(c.status)) break; await engine.advance(r.id); }
  const f = await repo.get(r.id);
  return { status: f.status, error: f.error, executed, views, events: f.events.map(e => e.type).filter(t => /duplicate|recoverable|tool\.failed/.test(t)) };
}
const seed = (text: string) => writeFile(join(root, 'box/f'), text);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const size = (value: unknown) => JSON.stringify(value).length;

describe('the same call again', () => {
  it('reads a file again after changing it', async () => {
    await seed('alpha');
    const result = await run([['read', { path: 'f' }], ['write', { path: 'f', content: 'beta', expectedHash: hash('alpha') }], ['read', { path: 'f' }]]);
    expect(result).toMatchObject({ status: 'succeeded', executed: 3, events: [] });
    expect(result.views.at(-1)).toMatchObject({ tool: 'read', result: { output: { content: '1: beta', sha256: hash('beta') } } });
    expect(new Set(result.views.map(view => view.result.receiptId)).size).toBe(3);
  });
  it('runs a passing check again after a change breaks it, and a failing one after the fix', async () => {
    const check: [string, any] = ['shell', { command: 'grep -q good f && echo PASS' }];
    await seed('good');
    const result = await run([check, ['shell', { command: 'echo bad > f' }], check, ['shell', { command: 'echo good > f' }], check]);
    expect(result).toMatchObject({ status: 'succeeded', executed: 5, events: ['tool.failed_recoverable'] });
    expect(result.views.filter((_, index) => index % 2 === 0).map(view => view.result.output?.stdout ?? view.result.error.errorCode)).toEqual(['PASS\n', 'command_failed', 'PASS\n']);
  });
  it('stops a Bot that keeps reading a file that does not change', async () => {
    await seed('alpha');
    const result = await run(() => ['read', { path: 'f' }]);
    expect(result).toMatchObject({ status: 'succeeded', executed: 3 });
  });
  it.each([
    ['a page only looked at', 'browser', { url: 'https://example.com/' }, true],
    ['a wait', 'browser', { url: 'https://example.com/', steps: [{ action: 'wait', ms: 5 }] }, true],
    ['steps on the Run\'s own server', 'browser', { url: 'http://127.0.0.1:3000/', steps: [{ action: 'click', selector: '#go' }] }, true],
    ['steps on another site', 'browser', { url: 'https://example.com/', steps: [{ action: 'click', selector: '#send' }] }, false],
    ['a host that only starts like loopback', 'browser', { url: 'http://localhost.example.com/', steps: [{ action: 'click', selector: '#send' }] }, false],
    ['steps in a saved login', 'browser', { session: 'cred_x', url: 'http://localhost/', steps: [{ action: 'click', selector: '#send' }] }, false],
    ['a sign-up', 'browser', { session: 'new', url: 'https://example.com/' }, false],
    ['server logs', 'process', { action: 'logs' }, true],
    ['a page fetch', 'web-fetch', { input: 'https://example.com/' }, false],
    ['a push', 'repo-push', { repo: 'a' }, false],
  ])('%s: runs again %s', (_, tool, input, expected) => { expect(runsAgain(tool, input)).toBe(expected); });
  it('never takes waiting on a server for a loop', () => {
    const same = (tool: string) => Array.from({ length: 3 }, (_, i) => ({ tool, argument: '{}', result: { output: { a: 1 }, receiptId: `r${i}` } }));
    expect(repeatsWithoutChange(same('process'))).toBe(false); expect(repeatsWithoutChange(same('shell'))).toBe(false);
    expect(repeatsWithoutChange(same('read'))).toBe(true); expect(repeatsWithoutChange(same('read').slice(1))).toBe(false);
  });
});

describe('a file tool that refuses', () => {
  it('hands a missing file and a stale hash back, and still refuses the stale write', async () => {
    await seed('alpha');
    const result = await run([['read', { path: 'nope' }], ['write', { path: 'f', content: 'lost', expectedHash: 'a'.repeat(64) }], ['read', { path: 'f' }]]);
    expect(result).toMatchObject({ status: 'succeeded', executed: 3, events: ['tool.failed_recoverable', 'tool.failed_recoverable'] });
    expect(result.views[0].result.error).toMatchObject({ recoverable: true, errorCode: 'file_refused', message: 'File not found: nope' });
    expect(result.views[2].result.output.content).toBe('1: alpha');
  });
});

describe('results too long for the prompt', () => {
  it('pages through a long file, long lines and all, to exactly what is in it', async () => {
    const text = ['start', `${'😀é"\\'.repeat(2500)}END`, ...Array.from({ length: 300 }, (_, i) => `line ${i} of the rest`), 'last'].join('\n');
    await seed(text);
    let rebuilt = '', at = { startLine: 1, startColumn: 1 };
    const result = await run(view => {
      if (view) {
        const { content, sha256, next } = view.output;
        expect(sha256).toBe(hash(text));
        content.split('\n').forEach((line: string, index: number) => {
          const number = at.startLine + index;
          expect(line.startsWith(`${number}: `)).toBe(true);
          rebuilt += (number > 1 && (index > 0 || at.startColumn === 1) ? '\n' : '') + line.slice(`${number}: `.length);
        });
        if (!next) return undefined;
        at = next;
      }
      return ['read', { path: 'f', ...at, maxLines: 500 }];
    });
    expect(result.status, result.error).toBe('succeeded');
    expect(result.views.length).toBeGreaterThan(3);
    expect(rebuilt === text).toBe(true);
  });
  it('shows how a long command ended, and where all of its output is', async () => {
    const result = await run([['shell', { command: 'for i in $(seq 1 700); do echo "test $i ok"; done; echo SUMMARY 1 failed' }], view => ['shell', { command: `grep -c ok ${view.output.fullOutput}` }]]);
    const { output, receiptId } = result.views[0].result;
    expect(output.stdout.startsWith('test 1 ok\n')).toBe(true); expect(output.stdout.endsWith('SUMMARY 1 failed\n')).toBe(true);
    expect(output.exitCode).toBe(0); expect(receiptId).toMatch(/^receipt_/);
    expect(result.views[1].result.output.stdout).toBe('700\n');
  });
  it('keeps the hash, exit code and position of older results, within every budget', () => {
    const read = { tool: 'read', argument: '{"path":"f"}', result: { output: { path: 'f', sha256: 'b'.repeat(64), totalLines: 900, startLine: 1, content: Array.from({ length: 200 }, (_, i) => `${i + 1}: ${'y'.repeat(60)}`).join('\n'), truncated: true, next: { startLine: 201, startColumn: 1 } }, outputRefs: ['r1'], receiptId: 'r1' } };
    const shell = { tool: 'shell', argument: '{"command":"npm test"}', result: { output: { stdout: `${'z'.repeat(9000)}\n3 failed`, stderr: '', exitCode: 0, fullOutput: '/tmp/aeeis-output/1.log' }, outputRefs: ['r2'], receiptId: 'r2' } };
    const grep = { tool: 'grep', argument: '{}', result: { output: { matches: Array.from({ length: 200 }, (_, i) => ({ path: 'f', line: i, text: 'm'.repeat(80) })), skippedFiles: 0, truncated: false }, receiptId: 'r3' } };
    const [first, second, last] = boundedObservations([read, shell, grep] as any, () => []).map(item => item.result as any);
    expect(size(first)).toBeLessThanOrEqual(800); expect(size(second)).toBeLessThanOrEqual(800); expect(size(last)).toBeLessThanOrEqual(6000);
    expect(first).toMatchObject({ receiptId: 'r1', output: { path: 'f', sha256: 'b'.repeat(64) } });
    expect(first.output.next.startLine).toBe(first.output.content.split('\n').length + 1);
    expect(second.output).toMatchObject({ exitCode: 0, fullOutput: '/tmp/aeeis-output/1.log' }); expect(second.output.stdout.endsWith('3 failed')).toBe(true);
    expect(last.output.matches.length + last.output.matchesLeftOut).toBe(200);
    // Shortening what is already short changes nothing; shortening further still counts right.
    expect(shortenedMachineResult('grep', last, 6000, size)).toEqual(last);
    const again = shortenedMachineResult('grep', last, 800, size)!.output as any;
    expect(again.matches.length + again.matchesLeftOut).toBe(200);
    const input = boundedExecutorInput('', { fixed: 'x'.repeat(88_000), observations: boundedObservations([read, shell, grep] as any, () => []) });
    expect(size(input)).toBeLessThanOrEqual(EXECUTOR_PROMPT_CHARS + 100);
    expect((input.observations as any[]).map(item => item.result.receiptId)).toEqual(['r1', 'r2', 'r3']);
  });
  it('shows a later step how an earlier command ended, and what a file or a failed command said', () => {
    const lines = Array.from({ length: 800 }, (_, i) => `case ${i + 1} ok`).join('\n');
    const step = (tool: string, id: string, result: object) => ({ taskId: 'earlier', observations: [{ tool, argument: '{}', result: { ...result, receiptId: id } }] });
    const steps = [
      step('shell', 'r1', { output: { stdout: `${lines}\nSUMMARY all passed\nEXIT_CODE=0\n`, stderr: '', outputBytes: 9523, fullOutput: '/tmp/aeeis-output/1.log', fullOutputBytes: 9523, exitCode: 0 } }),
      step('shell', 'r2', { error: { recoverable: true, message: 'Command exited with code 1; files it already changed stay changed.', errorCode: 'command_failed', lastOutput: { stdout: lines.slice(-1500), stderr: `${'at frame\n'.repeat(160)}AssertionError: 5 != 6\n` } } }),
      step('read', 'r3', { output: { path: 'f', sha256: 'c'.repeat(64), totalLines: 800, startLine: 1, content: lines.split('\n').map((line, i) => `${i + 1}: ${line}`).join('\n'), truncated: false } }),
      step('web-fetch', 'r4', { output: { url: 'https://example.com/', text: `${'x'.repeat(5000)}END` } }),
      step('shell', 'r5', { output: { stdout: 'short\n', stderr: '', exitCode: 0 } }),
    ];
    const receipts = receiptsWithEarlierResults(steps.map((_, i) => ({ receiptId: `r${i + 1}` })), steps as any, 'report');
    expect(receipts.every(item => item.resultExcerpt!.length <= EARLIER_RESULT_EXCERPT_CHARS)).toBe(true);
    const [passed, failed, file] = receipts.map(item => item.fromTask && item.resultExcerpt!.endsWith('}') ? JSON.parse(item.resultExcerpt!) : undefined);
    expect(passed).toMatchObject({ exitCode: 0, fullOutput: '/tmp/aeeis-output/1.log' });
    expect(passed.stdout.startsWith('case 1 ok\n')).toBe(true); expect(passed.stdout.endsWith('SUMMARY all passed\nEXIT_CODE=0\n')).toBe(true);
    expect(failed).toMatchObject({ errorCode: 'command_failed', message: expect.stringContaining('code 1') });
    expect(failed.lastOutput.stderr.endsWith('AssertionError: 5 != 6\n')).toBe(true);
    expect(file).toMatchObject({ path: 'f', sha256: 'c'.repeat(64), next: { startLine: file.content.split('\n').length + 1, startColumn: 1 } });
    expect(receipts.map(item => Boolean(item.resultExcerptTruncated))).toEqual([true, true, true, true, false]);
    expect(receipts[3]!.resultExcerpt!.startsWith('{"url":"https://example.com/","text":"xxx')).toBe(true);
  });
  it('leaves results of other tools to the usual rules', () => {
    expect(shortenedMachineResult('web-search', { output: { text: 'x'.repeat(9000) } }, 800, size)).toBeUndefined();
    expect(shortenedMachineResult('shell', { error: { message: 'x'.repeat(9000) } }, 800, size)).toBeUndefined();
  });
});
