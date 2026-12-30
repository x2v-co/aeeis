import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DockerSandbox } from '../src/docker-sandbox.js';
import { CombinedToolGateway, LocalToolGateway } from '../src/local-tools.js';
import { settledArguments } from '../src/runtime/tool-arguments.js';

// Stage 6a-3 (credential vault §5.1, §5.2): a browser call naming a saved login carries a fresh Run pass to the sandbox
// host, and never the credential's values.
const runId = 'run_00000000-0000-4000-8000-000000000001';
const session = `cred_${'b'.repeat(32)}`;
let root: string, gateway: LocalToolGateway;

async function load(sandbox: Record<string, unknown>, tools = ['browser']) {
  const filename = join(root, 'tools.json');
  await writeFile(filename, JSON.stringify({ schemaVersion: 'local-tools/1', workspaceRoot: join(root, 'work'), stateDirectory: join(root, 'state'), tools, defaultAllowedTools: [], webHosts: ['example.com'], sandbox }));
  gateway = await LocalToolGateway.load(filename);
  return gateway;
}
const call = (input: unknown, n = 1) => gateway.invoke({ toolId: 'browser', toolVersion: '3', taskId: 'login', input, purpose: 'Sign in', capabilityGrant: `run:${runId}:browser`, idempotencyKey: `${runId}:login:${n}`, timeoutMs: 30_000 } as any);

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'aeeis-browser-session-')); });
afterEach(async () => { vi.restoreAllMocks(); await gateway?.close(); await rm(root, { recursive: true, force: true }); });

describe('browser with a saved login', () => {
  const proxied = { network: 'proxied', egressHosts: ['example.com'], credentialHostUrl: 'http://100.64.0.20:8743', credentialHostName: 'aeeis-sandbox-2' };

  it('hands the sandbox a pass for this host and does not hold the page to the Run allowlist', async () => {
    await load(proxied);
    const issued: Array<[string, string]> = [];
    gateway.issueRunPass = async (id, host) => { issued.push([id, host]); return `aeeis-pass.1.claims.sig${issued.length}`; };
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({ status: 'completed', output: { title: 'GitHub' }, files: null } as any);
    const result = await call({ session, url: 'https://github.com/login', steps: [{ action: 'sign_in' }] });
    expect(result.status).toBe('completed');
    expect(issued).toEqual([[runId, 'aeeis-sandbox-2']]);
    expect(execute.mock.calls[0]![2]).toMatchObject({ session, steps: [{ action: 'sign_in' }] });
    expect(execute.mock.calls[0]!.at(-1)).toBe('aeeis-pass.1.claims.sig1');
    // A new pass for every call, so a long Run never holds an expired one.
    await call({ session, steps: [{ action: 'fill_credential', field: 'password', selector: '#password' }] }, 2);
    expect(execute.mock.calls[1]!.at(-1)).toBe('aeeis-pass.1.claims.sig2');
  });

  it('still holds a plain browser call to the allowlist and sends no pass', async () => {
    await load(proxied);
    gateway.issueRunPass = vi.fn();
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({ status: 'completed', output: {}, files: null } as any);
    expect((await call({ url: 'https://github.com/login' })).status).toBe('failed');
    expect(execute).not.toHaveBeenCalled();
    await call({ url: 'https://example.com/' }, 2);
    expect(execute.mock.calls[0]!.at(-1)).toBeUndefined();
    expect(gateway.issueRunPass).not.toHaveBeenCalled();
  });

  it('sends the steps that fill in a form, a checkbox turned on unless told otherwise', async () => {
    await load(proxied);
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({ status: 'completed', output: {}, files: null } as any);
    const steps = [{ action: 'select', selector: '#size', option: 'Large' }, { action: 'select', selector: '#tags', option: ['red', 'blue'] }, { action: 'check', selector: '#terms' }, { action: 'check', selector: '#news', checked: false }];
    expect((await call({ url: 'https://example.com/', steps })).status).toBe('completed');
    expect(execute.mock.calls[0]![2]).toMatchObject({ steps: [steps[0], steps[1], { ...steps[2], checked: true }, steps[3]] });
    expect(await call({ url: 'https://example.com/', steps: [{ action: 'select', selector: '#size' }] }, 2)).toMatchObject({ status: 'failed', receipt: { errorCode: 'invalid_input' } });
  });

  it.each([
    ['a session without a url', { session }, 'completed'],
    ['no url and no session', {}, 'failed'],
    ['sign_in without a session', { url: 'https://example.com/', steps: [{ action: 'sign_in' }] }, 'failed'],
    ['fill_credential without a session', { url: 'https://example.com/', steps: [{ action: 'fill_credential', field: 'password', selector: '#p' }] }, 'failed'],
    ['a session that is not a credential id', { session: '../../etc', url: 'https://example.com/' }, 'failed'],
    ['an unknown credential field', { session, steps: [{ action: 'fill_credential', field: 'pin', selector: '#p' }] }, 'failed'],
    // §5.5: a person helps only in a saved login's own browser.
    ['ask_human with a session', { session, steps: [{ action: 'ask_human', kind: 'sms', reason: 'a code' }] }, 'completed'],
    ['ask_human without a session', { url: 'https://example.com/', steps: [{ action: 'ask_human', kind: 'sms' }] }, 'failed'],
    ['ask_human of an unknown kind', { session, steps: [{ action: 'ask_human', kind: 'password' }] }, 'failed'],
  ])('checks the input: %s', async (_label, input, status) => {
    await load(proxied);
    gateway.issueRunPass = async () => 'aeeis-pass.1.claims.sig';
    vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({ status: 'completed', output: {}, files: null } as any);
    expect((await call(input)).status).toBe(status);
  });

  it('hands a command that names API keys the Run’s pass, and keeps the ids out of the container (§6)', async () => {
    await load(proxied, ['shell']);
    expect(gateway.toolRefs().map(tool => tool.id)).toEqual(['shell']);
    gateway.issueRunPass = async () => 'aeeis-pass.1.claims.sig';
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({ status: 'completed', output: {}, files: null } as any);
    const shell = (input: unknown, n: number) => gateway.invoke({ toolId: 'shell', toolVersion: '3', taskId: 'work', input, purpose: 'Call', capabilityGrant: `run:${runId}:shell`, idempotencyKey: `${runId}:keys:${n}`, timeoutMs: 5000 } as any);
    expect((await shell({ command: 'curl x', keys: [session] }, 1)).status).toBe('completed');
    expect(execute.mock.calls[0]![2]).toEqual({ command: 'curl x', keys: undefined });
    expect(execute.mock.calls[0]![7]).toBe('aeeis-pass.1.claims.sig');
    expect((await shell({ command: 'ls' }, 2)).status).toBe('completed');
    expect(execute.mock.calls[1]![7]).toBeUndefined();
    expect((await shell({ command: 'ls', keys: ['cred_x'] }, 3)).status).toBe('failed');
  });

  it('says saved logins are ready only with a credential host and a pass signer', async () => {
    await load(proxied);
    expect(await gateway.savedLoginsReady(runId)).toBe(false);
    gateway.issueRunPass = async () => 'aeeis-pass.1.claims.sig';
    expect(await gateway.savedLoginsReady(runId)).toBe(true);
    await gateway.close();
    await load({ network: 'proxied', egressHosts: ['example.com'] });
    gateway.issueRunPass = async () => 'aeeis-pass.1.claims.sig';
    expect(await gateway.savedLoginsReady(runId)).toBe(false);
  });

  it('refuses a saved login on a host with no credential host, or when no pass can be signed', async () => {
    await load({ network: 'proxied', egressHosts: ['example.com'] });
    gateway.issueRunPass = async () => 'aeeis-pass.1.claims.sig';
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute');
    const none = await call({ session, url: 'https://github.com/login' });
    expect(none).toMatchObject({ status: 'failed', output: { error: expect.stringContaining('no credential host') } });
    await gateway.close();
    await load(proxied);
    gateway.issueRunPass = async () => { throw new Error('This Run has finished'); };
    const finished = await call({ session, url: 'https://github.com/login' });
    expect(finished).toMatchObject({ status: 'failed', output: { error: 'This Run has finished' } });
    expect(execute).not.toHaveBeenCalled();
  });

  it('hands back arguments that do not fit the tool and a page the network rules refuse, since nothing ran', async () => {
    await load(proxied);
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute');
    // What the model sent in the Run that first hit this (run_e0576b18): the browser's input wrapped as web-fetch's.
    const wrong = await call({ input: '1' });
    expect(wrong).toMatchObject({ status: 'failed', receipt: { errorCode: 'invalid_input' } });
    expect((wrong.output as { error: string }).error).toContain('Invalid tool arguments');
    // A url off the allowlist (run_9c00af68 opened its site without the saved login): the rule holds, the model picks again.
    const refused = await call({ url: 'https://github.com/login' }, 2);
    expect(refused).toMatchObject({ status: 'failed', receipt: { errorCode: 'invalid_input' } });
    expect((refused.output as { error: string }).error).toBe("github.com is not in the sandbox's allowed hosts; open it with a saved login (session) if one is set up for it");
    expect((await call({ url: 'https://user:pw@github.com/' }, 4)).receipt.errorCode).toBe('invalid_input');
    expect(execute).not.toHaveBeenCalled();
  });

  it('marks a step that did not fit the page as the model’s to correct, and nothing else', async () => {
    await load(proxied);
    gateway.issueRunPass = async () => 'aeeis-pass.1.claims.sig';
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute');
    execute.mockResolvedValueOnce({ status: 'failed', output: { error: 'Login browser step failed: 这个页面上没有登录框', errorCode: 'invalid_input' }, files: null } as any);
    expect((await call({ session, url: 'https://github.com/', steps: [{ action: 'sign_in' }] })).receipt.errorCode).toBe('invalid_input');
    execute.mockResolvedValueOnce({ status: 'failed', output: { error: 'Login browser step failed: 不能再用这条凭据了' }, files: null } as any);
    expect((await call({ session, steps: [{ action: 'sign_in' }] }, 2)).receipt.errorCode).toBe('tool_failed');
    // Only the browser's own code counts, and only this one.
    execute.mockResolvedValueOnce({ status: 'failed', output: { error: 'x', errorCode: 'rate_limited' }, files: null } as any);
    expect((await call({ session, steps: [] }, 3)).receipt.errorCode).toBe('tool_failed');
  });

  it('hands back a page that did not open, but not a crashed browser, a dead proxy or a message that only mentions one', async () => {
    await load(proxied);
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute');
    const codes: Record<string, string[]> = {
      invalid_input: ['net::ERR_NAME_NOT_RESOLVED at https://example.com/', 'net::ERR_CONNECTION_REFUSED at http://127.0.0.1:3000/', 'net::ERR_TUNNEL_CONNECTION_FAILED at https://example.com/', 'Timeout 60000ms exceeded.'].map(text => `Browser step failed: Page.goto: ${text}`),
      tool_failed: ['Browser step failed: Page.goto: Page crashed', 'Browser step failed: Page.goto: Target page, context or browser has been closed', 'Browser step failed: Page.goto: net::ERR_PROXY_CONNECTION_FAILED at https://example.com/',
        'Browser step failed: Page.click: net::ERR_CONNECTION_REFUSED', 'Something else: Page.goto: Timeout 1ms exceeded'],
    };
    let n = 10;
    for (const [code, errors] of Object.entries(codes)) for (const error of errors) {
      execute.mockResolvedValueOnce({ status: 'failed', output: { error }, files: null } as any);
      expect((await call({ url: 'http://127.0.0.1:3000/' }, n++)).receipt.errorCode, error).toBe(code);
    }
  });

  it('signs up (§5.6) only from session "new" on a page this Run may open, with one new_credential and nothing a saved login does', async () => {
    await load({ ...proxied, egressHosts: ['example.com', '*.example.com'] });
    gateway.issueRunPass = async () => 'aeeis-pass.1.claims.sig';
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute').mockResolvedValue({ status: 'completed', output: { credentialId: session, signedUp: false }, files: null } as any);
    const step = { action: 'new_credential', label: 'Example', username: 'bot-demo@example.org', selector: '#password', confirmSelector: '#password2' };
    const signUp = { session: 'new', url: 'https://signup.example.com/join', steps: [{ action: 'type', selector: '#email', text: 'bot-demo@example.org' }, step, { action: 'click', selector: '[type=submit]' }] };
    expect((await call(signUp)).status).toBe('completed');
    expect(execute.mock.calls[0]![2]).toMatchObject({ session: 'new', steps: [{ action: 'type' }, { action: 'new_credential', username: 'bot-demo@example.org' }, { action: 'click' }] });
    expect(execute.mock.calls[0]!.at(-1)).toBe('aeeis-pass.1.claims.sig');
    let n = 2;
    const refused = async (input: unknown) => {
      const result = await call(input, n++);
      expect(result).toMatchObject({ status: 'failed', receipt: { errorCode: 'invalid_input' } });
      return (result.output as { error: string }).error;
    };
    // Only what the Run itself may open.
    expect(await refused({ ...signUp, url: 'https://github.com/join' })).toContain('github.com is not in the sandbox');
    expect(await refused({ session: 'new', steps: [step] })).toContain('give the sign-up page as url');
    expect(await refused({ ...signUp, steps: [step, step] })).toContain('one new_credential per call');
    expect(await refused({ session, steps: [step] })).toContain('new_credential needs session "new"');
    expect(await refused({ url: 'https://signup.example.com/', steps: [step] })).toContain('new_credential needs session "new"');
    expect(await refused({ ...signUp, steps: [{ action: 'ask_human', kind: 'email', reason: '' }] })).toContain('the session it returns');
    expect(await refused({ ...signUp, steps: [{ action: 'fill_credential', field: 'password', selector: '#p' }] })).toContain('the session it returns');
    expect(await refused({ ...signUp, session: 'newer' })).toContain('"new" to sign up');
    expect(await refused({ ...signUp, steps: [{ ...step, rules: { colour: 'red' } }] })).toContain('Invalid tool arguments');
    expect((await call({ ...signUp, steps: [{ ...step, rules: { maxLength: 12, symbols: false } }] }, n++)).status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(2);
  });
});

describe('arguments that do not fit any local tool', () => {
  it('can be told apart without a machine, so that nobody is asked about a call that cannot run', async () => {
    await load({ network: 'proxied', egressHosts: ['example.com'] }, ['shell', 'browser']);
    const combined = new CombinedToolGateway([gateway]);
    for (const tools of [gateway, combined]) {
      // As sent on 2026-12-17: the command under the wrong name.
      expect(tools.inputProblem('shell', '3', { input: 'curl x' })).toMatch(/^Invalid tool arguments: command: .*Unrecognized key: "input"/);
      expect(tools.inputProblem('shell', '3', { command: 'curl x', keys: [session] })).toBeUndefined();
      expect(tools.inputProblem('shell', '3', { command: 'curl x', keys: ['GitHub'] })).toContain('keys.0');
      // Not served here, or another version: not judged.
      for (const [id, version] of [['python', '3'], ['shell', '2'], ['web-search', '1'], ['constructor', '3']] as const) expect(tools.inputProblem(id, version, {})).toBeUndefined();
    }
  });

  it('come back as the model’s to correct, with a readable message, for every tool and not only the browser', async () => {
    const filename = join(root, 'tools.json');
    await writeFile(filename, JSON.stringify({ schemaVersion: 'local-tools/1', workspaceRoot: join(root, 'work'), stateDirectory: join(root, 'state'), tools: ['read', 'shell', 'python', 'browser', 'web-fetch'], defaultAllowedTools: [], webHosts: ['allowed.example'], sandbox: {} }));
    gateway = await LocalToolGateway.load(filename);
    const execute = vi.spyOn(DockerSandbox.prototype, 'execute');
    const invoke = (toolId: string, input: unknown, n: number) => gateway.invoke({ toolId, toolVersion: '3', taskId: 'work', input, purpose: 'Check', capabilityGrant: `run:${runId}:${toolId}`, idempotencyKey: `${runId}:work:${n}`, timeoutMs: 30_000 } as any);
    for (const [n, [toolId, input]] of ([['shell', { cmd: 'ls' }], ['python', {}], ['read', { path: 1 }]] as const).entries()) {
      const result = await invoke(toolId, input, n);
      expect(result, toolId).toMatchObject({ status: 'failed', receipt: { errorCode: 'invalid_input' } });
      expect((result.output as { error: string }).error).toMatch(/^Invalid tool arguments: [^:]/);
    }
    // Errors on the whole input read without an empty path in front of them.
    const browser = await invoke('browser', { input: '1' }, 9);
    expect((browser.output as { error: string }).error).toBe('Invalid tool arguments: Unrecognized key: "input"; url is required unless session names a saved login');
    // web-fetch's host allowlist is checked before any request goes out.
    const fetch = vi.spyOn(globalThis, 'fetch');
    const offList = await gateway.invoke({ toolId: 'web-fetch', toolVersion: '1', taskId: 'work', input: { input: 'https://cn.toolkit.fun/' }, purpose: 'Check', capabilityGrant: `run:${runId}:web-fetch`, idempotencyKey: `${runId}:work:10`, timeoutMs: 30_000 } as any);
    expect(offList).toMatchObject({ status: 'failed', receipt: { errorCode: 'invalid_input' } });
    expect((offList.output as { error: string }).error).toContain('use the browser tool with a saved login (session)');
    expect(fetch).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('arguments in the wrong wrapping', () => {
  it('fit the real tools once they are settled', async () => {
    await load({ network: 'proxied', egressHosts: ['example.com'] }, ['shell', 'browser', 'process', 'python', 'read']);
    const schemas = new Map((await gateway.listTools()).map(tool => [tool.id, tool.inputSchema]));
    const logs = { action: 'logs', processId: `proc_${'a'.repeat(32)}` };
    for (const [id, input, expected] of [
      ['process', { input: JSON.stringify(logs) }, logs], ['process', { ...logs, purpose: 'look' }, logs],
      ['shell', { input: 'ls -l' }, { command: 'ls -l' }], ['shell', { command: 'ls', purpose: 'look' }, { command: 'ls' }],
      ['python', { input: 'print(1)' }, { code: 'print(1)' }], ['read', { input: 'a.txt' }, { path: 'a.txt' }],
      ['browser', { input: '{"url":"https://example.com/"}' }, { url: 'https://example.com/' }],
    ] as const) {
      expect(gateway.inputProblem(id, '3', input), id).toBeDefined();
      const settled = settledArguments(id, input, schemas.get(id));
      expect(settled).toEqual(expected);
      expect(gateway.inputProblem(id, '3', settled), id).toBeUndefined();
    }
  });
});
