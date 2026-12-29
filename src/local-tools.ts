import { createHash, randomUUID } from 'node:crypto';
import { savedSiteFile } from './saved-site.js';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { DEFAULT_HOST, DockerSandbox, SandboxError, sandboxConfigSchema, type HostWait, type MachineView, type RunMachineRecord, type SandboxConfig } from './docker-sandbox.js';
import { readSnapshot, commitSnapshot } from './sandbox-workspace.js';
import { ClaudeCodeTransport, executorConfigSchema } from './executor.js';
import { EXPORT_LIMITS, EXPORT_SKIP, REPO_PUSH_TOOL, REPO_PUSH_VERSION, RepoConnector, reposConfigSchema } from './repo-connector.js';
import { z } from 'zod';
import { CREDENTIAL_ID, keysOf } from './runtime/run-credentials.js';
import { digestProtocol } from './protocol.js';
import { PreviewProxy } from './preview-proxy.js';
import { toolkitUnreachable } from './tool-defaults.js';
import { COMMAND_FAILURES, FILE_REFUSED, FILE_TOOLS, LOCAL_TOOLS_PROVIDER } from './tool-failures.js';
import type { MachineInterrupt, MachineInterruptResult, Receipt, ToolCallContext, ToolDescriptor, ToolGateway, ToolInvocation, ToolResult } from './integrations.js';

const hostId = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/, 'Use a short lowercase host name such as instabox or vps-sg');
/** What may differ between sandbox hosts: how to reach the machine, how it shares previews, and its size. What a Run
 * may do (network, egress, image, relay, workspaces, lifetimes) stays the deployment's, the same on every host. */
const hostOverrideSchema = z.object({
  ssh: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/),
  sshLoginCommand: z.array(z.string().min(1).max(500)).min(1).max(20).optional(),
  sshWaitSeconds: z.number().int().min(0).max(3600).optional(),
  previewPorts: z.array(z.number().int().min(1024).max(65535)).max(5).optional(),
  previewCommand: z.object({ publish: z.array(z.string().min(1).max(500)).min(1).max(20), unpublish: z.array(z.string().min(1).max(500)).min(1).max(20) }).strict().optional(),
  memoryMiB: z.number().int().min(128).max(16384).optional(),
  cpus: z.number().min(0.25).max(16).optional(),
  pids: z.number().int().min(16).max(4096).optional(),
  /** Saved logins (credential vault §5.1): this host's way to the credential host, and its name there. Each host has
   * its own address, so each names its own; a host without them cannot use saved logins. */
  credentialHostUrl: z.string().url().optional(),
  credentialHostName: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/).optional(),
}).strict();
/** Which host each user's machines run on. A key is "<tenant>/<principal>", or "<principal>" for any tenant. */
const assignSchema = z.object({
  default: hostId,
  principals: z.record(z.string().regex(/^[^\s/]{1,200}(?:\/[^\s/]{1,200})?$/), hostId).default({}),
  /** The host whose machines were made before hosts had names. Defaults to `default`. */
  existing: hostId.optional(),
}).strict();
const names = ['read', 'write', 'diff', 'glob', 'grep', 'python', 'shell', 'process', 'browser', 'web-fetch'] as const;
/** Tools that run code in the Run container: what they can reach is whatever the container's network allows. */
const runsCode = (id: string) => ['python', 'shell', 'process', 'browser'].includes(id);
/** A browser step that did not fit the page (no such element, no login form) is the model's to fix, so the engine hands it
 * back as a recoverable failure (its own per-task and per-Run limits apply). Nothing else the container says changes the code. */
function failedCode(toolId: string, output: unknown): string {
  const { errorCode, error } = (output ?? {}) as { errorCode?: unknown; error?: unknown };
  // Only this one command ended; the container and its services go on.
  if ((toolId === 'shell' || toolId === 'python') && typeof errorCode === 'string' && COMMAND_FAILURES.has(errorCode)) return errorCode;
  if (FILE_TOOLS.has(toolId) && errorCode === FILE_REFUSED) return FILE_REFUSED;
  if (toolId !== 'browser') return 'tool_failed';
  return errorCode === 'invalid_input' || (typeof error === 'string' && PAGE_DID_NOT_OPEN.test(error)) ? 'invalid_input' : 'tool_failed';
}
/** runner.py's words when the first page did not open: the site is down or slow, or a dev server is not running yet. No step
 * ran, so the model may start the server or choose another page. A crashed browser or an unreachable proxy stays fatal. */
const PAGE_DID_NOT_OPEN = /^Browser step failed: Page\.goto: (?:Timeout \d+ms exceeded|net::ERR_(?!PROXY_|INSUFFICIENT_RESOURCES|OUT_OF_MEMORY))/;
export const localToolsConfigSchema = z.object({
  schemaVersion: z.literal('local-tools/1'),
  workspaceRoot: z.string().min(1),
  stateDirectory: z.string().min(1),
  tools: z.array(z.enum(names)).min(1).refine(items => new Set(items).size === items.length, 'Duplicate tools'),
  defaultAllowedTools: z.array(z.enum(names)).default([]),
  sandbox: sandboxConfigSchema.prefault({}),
  timeoutMs: z.number().int().min(100).max(600_000).default(120_000),
  webHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)).default([]),
  /** A coding executor as an AEEIS Agent, running in each Run's container. Needs sandbox.modelRelay. */
  executor: executorConfigSchema.optional(),
  /** Named sandbox hosts, each `sandbox` with that host's own access and size. Without it, `sandbox` is the one host. */
  hosts: z.record(hostId, hostOverrideSchema).optional(),
  assign: assignSchema.optional(),
  /** Limits per user, across every host. Required before several users may share the tools (config-validation.ts). */
  perPrincipal: z.object({ maxMachines: z.number().int().min(1).max(50) }).strict().optional(),
  /** GitHub repositories Bots may publish to through `repo-push`. AEEIS holds each token; Run machines never see it. */
  repos: reposConfigSchema.optional(),
}).strict().refine(config => config.defaultAllowedTools.every(name => config.tools.includes(name)), 'Default tools must be enabled')
  .refine(config => !config.executor || config.sandbox.modelRelay, 'The executor needs sandbox.modelRelay')
  .refine(config => !config.hosts === !config.assign, 'hosts and assign go together')
  .refine(config => !config.hosts || !config.sandbox.credentialHostUrl, 'With hosts, each host that uses saved logins names its own credentialHostUrl and credentialHostName')
  .refine(config => {
    const names = Object.values(config.hosts ?? {}).flatMap(host => host.credentialHostName ?? []);
    return new Set(names).size === names.length;
  }, 'Two hosts have the same credentialHostName: the credential host cannot tell them apart')
  .refine(config => !config.hosts || !config.assign || [config.assign.default, config.assign.existing ?? config.assign.default, ...Object.values(config.assign.principals)].every(host => host in config.hosts!), 'assign names a host that is not in hosts');
export type LocalToolsConfig = z.infer<typeof localToolsConfigSchema>;
const pathInput = z.string().min(1).max(1000);
const hashInput = z.string().regex(/^[a-f0-9]{64}$/);
/** Stage 6b (credential vault §6): ids of API keys the code calls through the relay. Checked, and the owner asked, before it runs. */
const keysInput = z.array(z.string().regex(CREDENTIAL_ID, 'keys are API key ids from credentials.list (cred_…)')).min(1).max(5).optional();
const schemas = {
  read: z.object({ path: pathInput, startLine: z.number().int().min(1).default(1), startColumn: z.number().int().min(1).max(1_000_000).default(1), maxLines: z.number().int().min(1).max(500).default(200) }).strict(),
  write: z.object({ path: pathInput, content: z.string().max(1_000_000), expectedHash: hashInput.optional() }).strict(),
  diff: z.object({ path: pathInput, content: z.string().max(1_000_000) }).strict(),
  glob: z.object({ pattern: z.string().min(1).max(200).default('**/*'), limit: z.number().int().min(1).max(500).default(100) }).strict(),
  grep: z.object({ pattern: z.string().min(1).max(500), glob: z.string().min(1).max(200).default('**/*'), ignoreCase: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(50) }).strict(),
  python: z.object({ code: z.string().min(1).max(100_000), keys: keysInput }).strict(),
  shell: z.object({ command: z.string().min(1).max(100_000), keys: keysInput }).strict(),
  process: z.discriminatedUnion('action', [
    z.object({ action: z.literal('start'), command: z.string().min(1).max(100_000) }).strict(),
    z.object({ action: z.enum(['list', 'ports']) }).strict(),
    z.object({ action: z.enum(['logs', 'stop']), processId: z.string().regex(/^proc_[a-f0-9]{32}$/) }).strict(),
    z.object({ action: z.literal('preview'), port: z.number().int().min(1024).max(65535) }).strict(),
  ]),
  browser: z.object({
    url: z.string().url().max(2000).refine(value => /^https?:\/\//.test(value), 'Use an http:// or https:// URL').optional(),
    /** Stage 6a-3 (credential vault §5.2): a saved login's id. The steps then run in that credential's login browser on
     * the credential host, which types the values; this container never sees them. */
    session: z.string().refine(value => value === 'new' || CREDENTIAL_ID.test(value), 'session is a saved login id from credentials.list (cred_…), or "new" to sign up for an account').optional(),
    steps: z.array(z.discriminatedUnion('action', [
      z.object({ action: z.literal('click'), selector: z.string().min(1).max(500) }).strict(),
      z.object({ action: z.literal('type'), selector: z.string().min(1).max(500), text: z.string().max(10_000) }).strict(),
      /** One option of a dropdown (or several, for one that takes several), by its value or the words it shows. */
      z.object({ action: z.literal('select'), selector: z.string().min(1).max(500), option: z.union([z.string().max(500), z.array(z.string().max(500)).min(1).max(50)]) }).strict(),
      /** Turns a checkbox on (or off, with checked: false), or picks a radio button. */
      z.object({ action: z.literal('check'), selector: z.string().min(1).max(500), checked: z.boolean().default(true) }).strict(),
      z.object({ action: z.literal('press'), key: z.string().min(1).max(50) }).strict(),
      z.object({ action: z.literal('wait'), selector: z.string().min(1).max(500).optional(), ms: z.number().int().min(0).max(10_000).optional() }).strict(),
      z.object({ action: z.literal('fill_credential'), field: z.enum(['username', 'password', 'totp']), selector: z.string().min(1).max(500) }).strict(),
      z.object({ action: z.literal('sign_in') }).strict(),
      /** Credential vault §5.5: a person does one step the site wants (a code, a captcha). Only with a session, alone. */
      z.object({ action: z.literal('ask_human'), kind: z.enum(['captcha', 'sms', 'app_confirm', 'email', 'other']), reason: z.string().max(200).default('') }).strict(),
      /** Credential vault §5.6: sign up. The login browser types a password made by the vault; nobody else sees it. */
      z.object({
        action: z.literal('new_credential'), label: z.string().trim().min(1).max(80), username: z.string().trim().min(1).max(320),
        selector: z.string().min(1).max(500), confirmSelector: z.string().min(1).max(500).optional(),
        rules: z.object({ length: z.number().int().min(1).max(128).optional(), symbols: z.boolean().optional(), maxLength: z.number().int().min(1).max(128).optional() }).strict().optional(),
      }).strict(),
    ])).max(30).default([]),
    screenshot: z.boolean().default(true),
    fullPage: z.boolean().default(false),
    width: z.number().int().min(320).max(2560).default(1280),
    height: z.number().int().min(320).max(2560).default(800),
  }).strict()
    .refine(input => input.session || input.url, 'url is required unless session names a saved login')
    .refine(input => input.session || !input.steps.some(step => step.action === 'fill_credential' || step.action === 'sign_in'), 'fill_credential and sign_in need session')
    .refine(input => input.session !== 'new' || input.url, 'session "new" opens a new login browser: give the sign-up page as url')
    .refine(input => input.session === 'new' || !input.steps.some(step => step.action === 'new_credential'), 'new_credential needs session "new"')
    .refine(input => input.steps.filter(step => step.action === 'new_credential').length <= 1, 'one new_credential per call: one account per login browser')
    .refine(input => input.session !== 'new' || !input.steps.some(step => step.action === 'ask_human' || step.action === 'fill_credential' || step.action === 'sign_in'), 'in session "new" use new_credential; then call again with the session it returns (cred_…) for ask_human or signing in'),
  'web-fetch': z.object({ input: z.string().url().max(8000) }).strict(),
};
const descriptions: Record<typeof names[number], string> = {
  read: 'Read UTF-8 text in this Run workspace with line numbers and SHA-256. Paths are relative; use glob to discover files. When next is returned there is more: call read again with its startLine and startColumn.',
  write: 'Create a UTF-8 file in this Run workspace. To replace an existing file, first read it and supply its expectedHash. Parent directories are created.',
  diff: 'Preview a unified diff between an existing workspace file (or empty new file) and proposed content. Does not modify files.',
  glob: 'Find files in this Run workspace by glob pattern, e.g. **/*.csv. Returns relative paths. Does not follow symlinks.',
  grep: 'Search literal text (not regex) in workspace files with optional glob and case-insensitivity. Returns paths, line numbers and bounded excerpts.',
  python: 'Run Python 3.12 in this Run persistent Linux container. Installed packages and files persist between calls and AEEIS restarts. Network follows sandbox policy. Put final deliverable files under artifacts/ to export them to the host. No host files or credentials are mounted. Long output comes back shortened, with the path of the full log in fullOutput.',
  shell: 'Execute Bash in /workspace inside this Run persistent Linux container. Can use git, apt, pip, install dependencies and run system commands. Container root is available; no host mounts or Docker socket. Put deliverables in artifacts/. Use process start for persistent services. A command that reaches the time limit is stopped; its file changes and the Run\'s services stay. Long output comes back shortened, with the path of the full log in fullOutput: search it with grep, sed or tail.',
  process: 'Manage background commands in this Run container: start, list, logs (last 24 KB per stream), stop, ports (host loopback mappings). Use returned processId. Services persist between tool calls and AEEIS restarts, until Run completion, idle expiry, timeout or explicit stop. Listen on 0.0.0.0 inside the container to use configured published ports. preview returns a private link to a running dev server, for the configured preview ports; share it with the people reviewing the work.',
  browser: 'Open a page in headless Chromium inside this Run container, optionally click, type, choose, press keys or wait, then return the title, HTTP status, visible text, form fields, console errors and failed requests. A screenshot is saved under artifacts/screenshots/ and its path and SHA-256 are returned. Use http://127.0.0.1:<port> for a dev server started with process start. Each call opens a fresh page. To fill in a form: open the page first and read "form" in the result, one line per field: "<selector> | <kind> | <label> | ...". Copy those selectors exactly, never guess them. Then make one call with the url and all the steps in order: {"action":"type","selector":"...","text":"..."} for text, numbers and dates, {"action":"select","selector":"...","option":"<words or value of the option>"} for a select, {"action":"check","selector":"..."} for a checkbox or radio ("checked":false turns a checkbox off), {"action":"click","selector":"..."} for a button or a list the site draws itself. Without a session nothing typed is kept for the next call, so repeat every step; do not repeat a call that already sent the form. With "session": "<id from credentials.list>", the steps run instead in that saved login\'s own browser, which stays open for this Run between calls (url optional), restores a saved login or else signs in by itself on the site\'s page (clicking its login link when needed), and accepts {"action":"sign_in"} or {"action":"fill_credential","field":"username|password|totp","selector":"..."}: the values are typed for you and hidden in what comes back. The result says signedIn: true or false; false means not signed in, whatever the page shows. A step that does not fit the page comes back as an error, with the page it was on, that you can correct with another call. When the site wants something only a person can give (a code sent to their phone or email, a captcha, a confirmation in an app), call browser with the session and the single step {"action":"ask_human","kind":"captcha|sms|app_confirm|email|other","reason":"<one short line>"}: the Run waits while a person does it in that same browser, then you are told whether they did; look at the page again before going on. At most 3 times per Run; never ask a person for a password. To sign up for an account the Run needs and has none for (only on sites this Run may open, only with details the owner gave you, never an invented identity), call browser with "session": "new", the sign-up page as url, your own steps for the form (type the username or email yourself), and one {"action":"new_credential","label":"<name for the account>","username":"<the username or email>","selector":"<password box>","confirmSelector":"<repeat-password box, if any>"} before the step that submits; a password is made and typed for you (add "rules":{"maxLength":n} only when the site says its passwords are at most n characters). The result names the account in credentialId: use that as session from then on (also for ask_human, e.g. a code sent to the email), and never sign up again for it. signedUp: true once the site shows the new account signed in. At most 3 per Run.',
  'web-fetch': 'Fetch an allowlisted HTTPS URL and return bounded text evidence with source URL, fetch time and content hash. Redirects are rejected.',
};
const screenshotName = /^\d{8}T\d{6}-[a-f0-9]{6}\.png$/;
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const fingerprint = digestProtocol;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
class ToolError extends Error {
  constructor(message: string, readonly outcome: 'failed' | 'unknown' = 'failed', readonly output?: unknown) { super(message); }
}
/** A target the Run's network rules refuse, checked before anything is fetched. The rule still holds; the model may
 * pick another target or a saved login (invalid_input, under the engine's recoverable limits). */
class RefusedTarget extends ToolError {}

/** The user a Run belongs to. */
export interface RunPrincipal { owner: string; tenantId?: string | undefined }
/** Each named host's sandbox settings: the deployment's `sandbox`, with the host's own access and size on top. */
export function hostConfigs(config: LocalToolsConfig): Map<string, SandboxConfig> {
  if (!config.hosts) return new Map([[DEFAULT_HOST, config.sandbox]]);
  return new Map(Object.entries(config.hosts).map(([id, host]) => {
    const merged = { ...config.sandbox, ...host };
    // A host that publishes no previews shares none, whatever the deployment lists.
    if (!host.previewCommand) { delete (merged as Partial<SandboxConfig>).previewCommand; merged.previewPorts = host.previewPorts ?? []; }
    // Nor does a host use saved logins on the deployment's say-so: the credential host knows each sandbox host by its
    // own name and address, and two hosts under one name would sign Run passes the credential host cannot tell apart.
    if (!host.credentialHostName) { delete (merged as Partial<SandboxConfig>).credentialHostUrl; delete (merged as Partial<SandboxConfig>).credentialHostName; }
    const parsed = sandboxConfigSchema.safeParse(merged);
    if (!parsed.success) throw new Error(`Sandbox host ${id}: ${parsed.error.issues.map(issue => issue.message).join('; ')}`);
    return [id, parsed.data];
  }));
}

/** Local tools gateway. All file/code execution uses persistent Run containers on a sandbox host. With several users,
 * each user's machines run on the host `assign` gives them, are labelled as theirs, count against their own limit,
 * and wait only behind their own calls on that host. */
const REPO_PUSH_CAPABILITIES = ['write', 'network'];
export class LocalToolGateway implements ToolGateway {
  /** One queue per user per host: one person's long call or waiting host never holds up another's tools. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly sandboxes: Map<string, DockerSandbox>;
  private readonly defaultHost: string;
  private readonly runHosts = new Map<string, string>();
  private readonly formerNames: readonly string[];
  private closing = false;
  /** Who each Run belongs to; the server sets it. Without it every Run is the single owner's. */
  principalOf: ((runId: string) => Promise<RunPrincipal | undefined>) | undefined;
  /** Stage 6a-3: signs a Run pass naming this sandbox host (credentialHostName); the server sets it. */
  issueRunPass: ((runId: string, host: string) => Promise<string>) | undefined;
  /** Publishes workspace folders to the configured repos. Its effect is outside the Run, so it is never contained. */
  repoConnector: RepoConnector | undefined;
  private constructor(readonly config: LocalToolsConfig) {
    this.repoConnector = config.repos ? new RepoConnector(config.repos) : undefined;
    const existing = config.assign?.existing ?? config.assign?.default ?? DEFAULT_HOST;
    this.defaultHost = config.assign?.default ?? DEFAULT_HOST;
    const hosts = hostConfigs(config);
    // Machines made while the configuration had no hosts are recorded on "default"; once hosts are named, unless one
    // of them is called that, they are the existing host's.
    this.formerNames = config.hosts && !hosts.has(DEFAULT_HOST) ? [DEFAULT_HOST] : [];
    this.sandboxes = new Map([...hosts].map(([id, sandbox]) => [id, new DockerSandbox(sandbox, config.stateDirectory, {
      host: id, unlabeled: id === existing, formerNames: this.formerNames, ...(config.perPrincipal ? { maxRunsPerPrincipal: config.perPrincipal.maxMachines } : {}),
    })]));
  }
  /** The default host's sandbox, for what is the same on every host. */
  private get sandbox(): DockerSandbox { return this.sandboxes.get(this.defaultHost)!; }
  /** Host names and their sandboxes, for checks and operator scripts. */
  hosts(): [string, DockerSandbox][] { return [...this.sandboxes]; }
  async close() {
    this.closing = true;
    await Promise.all([...this.sandboxes.values()].map(sandbox => sandbox.close()));
    await Promise.all([...this.queues.values()]);
  }
  /** A hash of the Run's user, stored and labelled instead of the user's identity. Without `principalOf` the
   * deployment has one owner. With it, a Run whose user cannot be read right now gets no machine at all: running it
   * as someone else would put one user's code on another's host, queue and limit. */
  private async principalKey(runId: string): Promise<{ key: string; hash: string; owner: string; tenant: string }> {
    let principal: RunPrincipal | undefined;
    if (this.principalOf) {
      try { principal = await this.principalOf(runId); } catch { principal = undefined; }
      if (!principal?.owner) throw new ToolError('Could not tell whose task this is right now, so nothing ran; try again shortly');
    }
    const owner = principal?.owner ?? 'owner', tenant = principal?.tenantId ?? 'local';
    const key = `${tenant}/${owner}`;
    return { key, hash: sha(key).slice(0, 16), owner, tenant };
  }
  /** The host a Run's machine is on: where its record says, else where its user is assigned. Fixed once chosen. */
  async hostFor(runId: string): Promise<string> {
    const known = this.runHosts.get(runId);
    if (known) return known;
    let host: string | undefined;
    if (/^run_[a-f0-9-]{36}$/.test(runId)) {
      try {
        const record = JSON.parse(await readFile(join(this.config.stateDirectory, 'sandboxes', `${runId}.json`), 'utf8')) as { host?: unknown };
        const named = typeof record.host === 'string' ? record.host : undefined;
        // The same rule each host uses to claim a record: no name, or a former name, means the existing host.
        if (!named || this.formerNames.includes(named)) host = this.config.assign?.existing ?? this.defaultHost;
        else if (this.sandboxes.has(named)) host = named;
        else throw new ToolError(`This task's machine is on sandbox host "${named}", which is no longer configured`);
      } catch (error) { if (!isMissing(error)) throw error; }
    }
    if (!host) {
      const { owner, tenant } = await this.principalKey(runId);
      host = this.assignedHost(tenant, owner);
    }
    this.runHosts.set(runId, host);
    return host;
  }
  /** Where a new machine for this user goes. */
  private assignedHost(tenant: string, owner: string): string {
    const principals = this.config.assign?.principals ?? {};
    return principals[`${tenant}/${owner}`] ?? principals[owner] ?? this.defaultHost;
  }
  private async sandboxFor(runId: string): Promise<DockerSandbox> { return this.sandboxes.get(await this.hostFor(runId))!; }
  /** Runs `work` after the calls already queued for this Run's user on this Run's host. */
  private async enqueue<T>(runId: string, work: (sandbox: DockerSandbox, principal: string) => Promise<T>): Promise<T> {
    return this.enqueueOn(await this.hostFor(runId), (await this.principalKey(runId)).hash, work);
  }
  private enqueueOn<T>(host: string, hash: string, work: (sandbox: DockerSandbox, principal: string) => Promise<T>): Promise<T> {
    const lane = `${host}:${hash}`;
    const result = (this.queues.get(lane) ?? Promise.resolve()).then(() => work(this.sandboxes.get(host)!, hash));
    const settled = result.catch(() => undefined);
    this.queues.set(lane, settled);
    void settled.then(() => { if (this.queues.get(lane) === settled) this.queues.delete(lane); });
    return result;
  }
  private async saveArtifacts(runId: string, files: import('./sandbox-workspace.js').WorkspaceFile[]) {
    const workspace = join(this.config.workspaceRoot, runId);
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await commitSnapshot(join(workspace, 'artifacts'), files, this.config.sandbox.snapshotMiB * 1024 * 1024);
  }
  release(runId: string): Promise<void> {
    return this.enqueue(runId, sandbox => sandbox.release(runId, files => this.saveArtifacts(runId, files)));
  }
  /**
   * Releases every machine one person holds, kept ones included (stage 4b, suspending someone). Artifacts are saved
   * as on any release. Returns how many were released.
   */
  async releasePrincipal(owner: string, tenantId: string): Promise<number> {
    const hash = sha(`${tenantId}/${owner}`).slice(0, 16);
    const runs = new Set<string>();
    for (const sandbox of this.sandboxes.values()) for (const runId of await sandbox.machinesOf(hash)) runs.add(runId);
    let released = 0;
    for (const runId of runs) {
      try { await this.release(runId); released += 1; }
      catch (error) { console.error('AEEIS: could not release machine of a suspended person', runId, error instanceof Error ? error.message : error); }
    }
    return released;
  }
  /**
   * Stage 4c, removing a member: deletes what these Runs left on this host (exported artifacts, screenshots, saved
   * sites, source archives). Release their machines first; a released machine leaves nothing else here.
   */
  async forgetRuns(runIds: readonly string[]): Promise<void> {
    for (const runId of runIds) {
      if (!/^run_[a-f0-9-]{36}$/.test(runId)) throw new ToolError('Invalid Run identity');
      await rm(join(this.config.workspaceRoot, runId), { recursive: true, force: true });
    }
  }
  /** When each kept machine was last woken; a machine's own idle timer would otherwise end it before its keep does. */
  private readonly touched = new Map<string, number>();
  async reap(status: (runId: string) => Promise<string>) {
    for (const [host, sandbox] of this.sandboxes) for (const run of await sandbox.pendingRuns()) {
      this.runHosts.set(run.runId, host);
      if (run.keepUntil && run.keepUntil > Date.now() && !run.expired) {
        const last = this.touched.get(run.runId) ?? 0;
        if (Date.now() - last >= Math.min(600, sandbox.config.idleSeconds / 3) * 1000) {
          this.touched.set(run.runId, Date.now());
          await sandbox.touch(run.runId).catch(() => false);
        }
        continue;
      }
      this.touched.delete(run.runId);
      if (run.expired || ['succeeded', 'failed', 'cancelled'].includes(await status(run.runId))) await this.release(run.runId);
    }
  }
  async describe(runId: string): Promise<RunMachineRecord | undefined> { return (await this.sandboxFor(runId)).describe(runId); }
  /** Live previews that AEEIS carries itself, for hosts that share no previews of their own. Undefined when the
   * deployment has no previewDomain. Each id is looked up on every host, so a link always reaches its own Run's host. */
  previewProxy(): PreviewProxy | undefined {
    const domain = this.config.sandbox.previewDomain;
    if (!domain) return undefined;
    return new PreviewProxy(domain, async id => {
      for (const sandbox of this.sandboxes.values()) {
        const found = await sandbox.previewTarget(id);
        if (found) return { port: found.port, relay: () => sandbox.previewRelay(found.runId, found.port) };
      }
      return undefined;
    });
  }
  /** Reaches the container directly: the queue may be held by the very call this has to stop. */
  async interruptRun(runId: string, action: MachineInterrupt): Promise<MachineInterruptResult> { return (await this.sandboxFor(runId)).interrupt(runId, action); }
  async observe(runId: string, live: boolean): Promise<MachineView> { return (await this.sandboxFor(runId)).observe(runId, live); }
  /** Whether the host this Run's machine is on is being waited for. Another host's wait is not this Run's business. */
  async hostWait(runId?: string): Promise<HostWait | undefined> { return (runId ? await this.sandboxFor(runId) : this.sandbox).hostWait(); }
  /** The executor, when configured. It uses the sandbox directly: a session lasts far longer than the tool queue should wait. */
  executorTransport(): ClaudeCodeTransport | undefined {
    if (!this.config.executor) return undefined;
    const snapshotBytes = this.config.sandbox.snapshotMiB * 1024 * 1024, root = this.config.workspaceRoot;
    const on = (runId: string) => this.sandboxFor(runId);
    return new ClaudeCodeTransport({
      startExecutor: async (runId, session, workspace) => {
        const { hash } = await this.principalKey(runId);
        return (await on(runId)).startExecutor(runId, session, await readSnapshot(join(root, runId), snapshotBytes), workspace, hash);
      },
      executorRecord: async runId => (await on(runId)).executorRecord(runId), pollExecutor: async (runId, session, offset) => (await on(runId)).pollExecutor(runId, session, offset),
      relayUsage: async (runId, token) => (await on(runId)).relayUsage(runId, token), closeRelay: async (runId, token) => (await on(runId)).closeRelay(runId, token),
      stopExecutor: async (runId, pid) => (await on(runId)).stopExecutor(runId, pid), observe: async (runId, live) => (await on(runId)).observe(runId, live),
      exportArtifacts: async runId => { await this.saveArtifacts(runId, await (await on(runId)).snapshotArtifacts(runId)); },
      screenshots: runId => this.screenshots(runId),
      runShell: async (runId, command) => { const { hash } = await this.principalKey(runId); const response = await (await on(runId)).execute(runId, 'shell', { command }, [], 60_000, undefined, hash); return { ok: response.status === 'completed', output: response.output }; },
      preview: async (runId, port) => { const { hash } = await this.principalKey(runId); const response = await (await on(runId)).execute(runId, 'process', { action: 'preview', port }, [], 120_000, undefined, hash); return response.status === 'completed' ? (response.output as { url?: string }).url : undefined; },
      keepMachine: async (runId, hours) => (await on(runId)).keepMachine(runId, hours),
    }, this.config.executor, join(this.config.stateDirectory, 'executor-evidence'));
  }
  private screenshotDirectory(runId: string) {
    if (!/^run_[a-f0-9-]{36}$/.test(runId)) throw new ToolError('Invalid Run identity');
    return join(this.config.workspaceRoot, runId, 'artifacts', 'screenshots');
  }
  /** Screenshots already exported to this host, newest first. Reading them never touches the sandbox host. */
  async screenshots(runId: string): Promise<{ name: string; bytes: number; capturedAt: string }[]> {
    let names: string[];
    try { names = await readdir(this.screenshotDirectory(runId)); }
    catch (error) { if (isMissing(error)) return []; throw error; }
    const listed = [];
    for (const name of names.filter(item => screenshotName.test(item)).sort().reverse().slice(0, 24)) {
      const info = await lstat(join(this.screenshotDirectory(runId), name)).catch(() => undefined);
      if (info?.isFile()) listed.push({ name, bytes: info.size, capturedAt: info.mtime.toISOString() });
    }
    return listed;
  }
  async sourceArchive(runId: string): Promise<Buffer | undefined> {
    const path = join(this.screenshotDirectory(runId), '..', 'source.tar.gz');
    const info = await lstat(path).catch(() => undefined);
    return info?.isFile() ? readFile(path) : undefined;
  }
  /** What a finished Run left on this host. It outlives the machine, unlike the live preview. */
  async deliverables(runId: string): Promise<{ savedSite: boolean; sourceArchive: boolean }> {
    const artifacts = join(this.screenshotDirectory(runId), '..');
    const [site, source] = await Promise.all([lstat(join(artifacts, 'site', 'index.html')).catch(() => undefined), lstat(join(artifacts, 'source.tar.gz')).catch(() => undefined)]);
    return { savedSite: Boolean(site?.isFile()), sourceArchive: Boolean(source?.isFile()) };
  }
  savedSiteFile(runId: string, path: string) { return savedSiteFile(this.config.workspaceRoot, runId, path); }
  async screenshot(runId: string, name: string): Promise<Buffer | undefined> {
    if (!screenshotName.test(name)) return undefined;
    const path = join(this.screenshotDirectory(runId), name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || info.size > 8 * 1024 * 1024) return undefined;
    return readFile(path);
  }
  static async load(filename: string): Promise<LocalToolGateway> {
    const config = localToolsConfigSchema.parse(JSON.parse(await readFile(filename, 'utf8')));
    config.workspaceRoot = resolve(dirname(filename), config.workspaceRoot);
    config.stateDirectory = resolve(dirname(filename), config.stateDirectory);
    const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + sep);
    if (inside(config.workspaceRoot, config.stateDirectory) || inside(config.stateDirectory, config.workspaceRoot)) throw new Error('Local tool state and workspaces must use separate directories');
    await mkdir(config.workspaceRoot, { recursive: true, mode: 0o700 });
    await mkdir(config.stateDirectory, { recursive: true, mode: 0o700 });
    config.workspaceRoot = await realpath(config.workspaceRoot);
    config.stateDirectory = await realpath(config.stateDirectory);
    if (inside(config.workspaceRoot, config.stateDirectory) || inside(config.stateDirectory, config.workspaceRoot)) throw new Error('Local tool state and workspaces must use separate directories');
    return new LocalToolGateway(config);
  }
  /** The configured tools and versions, without reaching the sandbox host. */
  toolRefs(): { id: string; version: string }[] { return [...this.config.tools.map(id => ({ id, version: id === 'web-fetch' ? '1' : '3' })), ...(this.repoConnector ? [{ id: REPO_PUSH_TOOL, version: REPO_PUSH_VERSION }] : [])]; }
  /** Built from the configuration alone, so listing never reaches a sandbox host: a host that is down must not stop
   * Runs that only use web tools, and the manifest digest stays the same between approval and execution whatever the
   * host is doing. The configured image name is part of the policy; the image each Run's machine actually runs is
   * pinned by that machine's own record, which refuses a changed image (DockerSandbox.ensure). */
  async listTools(): Promise<ToolDescriptor[]> {
    const policy = `Local policy ${fingerprint({ config: this.config, image: null })}`;
    const tools: ToolDescriptor[] = this.config.tools.map(id => ({ id, version: id === 'web-fetch' ? '1' : '3', description: `${descriptions[id]}${id === 'web-fetch' ? ` Allowed hosts: ${this.config.webHosts.join(', ') || '(none)'}.` : ''}${runsCode(id) ? this.networkNote() : ''}`, capabilities: this.capabilities(id), inputSchema: { ...z.toJSONSchema(schemas[id], { io: 'input' }), $comment: policy }, outputSchema: { type: 'object' } }));
    if (this.repoConnector) tools.push({ id: REPO_PUSH_TOOL, version: REPO_PUSH_VERSION, description: this.repoConnector.description(), capabilities: REPO_PUSH_CAPABILITIES, inputSchema: this.repoConnector.inputSchema(), outputSchema: { type: 'object' } });
    return tools;
  }
  /** Before a Run is created: the tools it asks for that need a machine (everything but web-fetch) can only run if
   * the user's sandbox host answers. Web tools never reach the host. One image lookup per host per process, as before. */
  async checkTools(toolIds: string[], principal: { tenantId: string; owner: string }): Promise<void> {
    const needed = toolIds.filter(id => id === REPO_PUSH_TOOL ? Boolean(this.repoConnector) : id !== 'web-fetch' && (this.config.tools as string[]).includes(id));
    if (!needed.length) return;
    const host = this.principalOf ? this.assignedHost(principal.tenantId, principal.owner) : this.assignedHost('local', 'owner');
    try { await this.sandboxes.get(host)!.imageId(); }
    catch (error) {
      const reason = (error instanceof Error ? error.message : 'unavailable').split('\n', 1)[0]!.slice(0, 300);
      throw new ToolError(`Sandbox host "${host}" is unavailable, so ${needed.join(', ')} cannot run right now: ${reason}`);
    }
  }
  /** What an outward call would do and which grant entry may pre-approve it. Only this gateway's own connector answers,
   * never tool metadata, so a remote toolkit cannot make its tool look pre-approved. */
  outwardAction(toolId: string, input: unknown): { scope: string; summary: string } | undefined {
    return toolId === REPO_PUSH_TOOL ? this.repoConnector?.describe(input) : undefined;
  }
  private capabilities(id: string): string[] {
    if (runsCode(id)) return ['execute', 'read', 'write', ...(this.config.sandbox.network === 'none' ? [] : ['network'])];
    return id === 'write' ? ['write'] : id === 'web-fetch' ? ['read', 'network'] : ['read'];
  }
  private networkNote(): string {
    const { network, egressHosts } = this.config.sandbox;
    if (network === 'none') return ' The container has no network.';
    if (network === 'proxied') return ` Outbound traffic goes through a proxy that allows only: ${egressHosts.join(', ') || '(none)'}; other hosts get HTTP 403.`;
    return '';
  }
  /** File tools only touch this Run's container workspace. Code-running tools are confined when the container has
   * no network, or when its only way out is the Run's proxy, which reaches just the operator's egressHosts and no
   * private address. On the open bridge network they can reach any host, so a Work Grant does not let them run unasked. */
  async workspaceContainedTools(): Promise<string[]> {
    const confined = this.config.sandbox.network !== 'bridge';
    return this.config.tools.filter(id => id !== 'web-fetch' && (!runsCode(id) || confined));
  }
  async health(options: { probe?: boolean } = {}) {
    if (!this.config.tools.some(id => id !== 'web-fetch')) return { ready: !this.closing, detail: 'Allowlisted HTTPS tools ready', checkedAt: new Date().toISOString() };
    if (!this.config.hosts) return this.sandbox.health(options);
    const checked = await Promise.all([...this.sandboxes].map(async ([host, sandbox]) => ({ host, ...await sandbox.health(options) })));
    return { ready: checked.every(item => item.ready), detail: checked.map(item => `${item.host}: ${item.detail}`).join(' | '), checkedAt: new Date().toISOString() };
  }

  async invoke(request: ToolInvocation, context?: ToolCallContext): Promise<ToolResult> {
    const workspace = this.config.sandbox.workspaceVolumes ? context?.workspace : undefined;
    const runId = /^run:(run_[a-f0-9-]{36}):/.exec(request.capabilityGrant)?.[1];
    if (request.toolId === REPO_PUSH_TOOL) return this.pushRepo(request, runId, workspace);
    // Without a valid Run there is no host or user to queue for; execute refuses it.
    if (!runId) return this.execute(request, this.sandbox, workspace);
    let host: string, hash: string;
    try {
      host = await this.hostFor(runId); hash = (await this.principalKey(runId)).hash;
    } catch (error) {
      // Only finding the host or the user is turned into a plain failure here: nothing was recorded or ran yet.
      return this.result(request, 'failed', { error: error instanceof Error ? error.message : 'Local tool failed' });
    }
    // A finished Run's release goes through the queue, so waiting for it must happen outside.
    if (workspace) await this.sandboxes.get(host)!.waitForWorkspace(workspace, runId, 60_000).catch(() => undefined);
    // Whatever goes wrong from here on, such as a receipt that cannot be saved after the tool ran, is execute's to
    // report or to throw, so the engine keeps treating it as possibly done.
    return this.enqueueOn(host, hash, (sandbox, principal) => this.execute(request, sandbox, workspace, principal));
  }
  /** Reading the files out goes through the Run's queue like any tool call; the push itself happens here in AEEIS,
   * journaled first so an interrupted push is checked on GitHub, never repeated blind. */
  private async pushRepo(request: ToolInvocation, runId: string | undefined, workspace: string | undefined): Promise<ToolResult> {
    const startedAt = new Date().toISOString();
    const connector = this.repoConnector;
    if (!connector || request.toolVersion !== REPO_PUSH_VERSION) return this.result(request, 'failed', { error: 'Tool/version is not enabled' }, startedAt);
    if (!runId || request.capabilityGrant !== `run:${runId}:${REPO_PUSH_TOOL}` || !request.idempotencyKey.startsWith(runId + ':')) return this.result(request, 'failed', { error: 'Invalid Run capability grant' }, startedAt);
    let previous;
    try { previous = await this.readRecord(request); }
    catch (error) { return this.result(request, 'failed', { error: error instanceof Error ? error.message : 'Local tool failed' }, startedAt); }
    if (previous) return previous.result && previous.result.status !== 'unknown' ? previous.result : this.reconcilePush(request);
    let host: string, hash: string;
    try { host = await this.hostFor(runId); hash = (await this.principalKey(runId)).hash; }
    catch (error) { return this.result(request, 'failed', { error: error instanceof Error ? error.message : 'Local tool failed' }, startedAt); }
    let journalStarted = false;
    try {
      const outcome = await connector.push(request.input, request.idempotencyKey, runId, async path => {
        const files = await this.enqueueOn(host, hash, (sandbox, principal) => sandbox.exportFiles(runId, path, { ...EXPORT_LIMITS, skip: EXPORT_SKIP }, workspace, principal));
        // Recorded only now: from here on the push may reach GitHub.
        await this.durableWrite(this.recordPath(request), JSON.stringify({ requestHash: this.requestHash(request) }));
        journalStarted = true;
        return files;
      });
      const result = this.result(request, outcome.status, outcome.output, startedAt);
      if (journalStarted) await this.saveResult(request, result);
      return result;
    } catch (error) {
      const result = this.result(request, journalStarted ? 'unknown' : 'failed', { error: error instanceof Error ? error.message : 'Local tool failed' }, startedAt);
      if (journalStarted) await this.saveResult(request, result).catch(() => undefined);
      return result;
    }
  }
  /** GitHub, not the journal, says whether an interrupted push landed. A settled answer is saved over the journal. */
  private async reconcilePush(request: ToolInvocation): Promise<ToolResult> {
    const record = await this.readRecord(request);
    if (record?.result && record.result.status !== 'unknown') return record.result;
    if (!this.repoConnector) return this.result(request, 'unknown', { error: 'repo-push is no longer configured, so AEEIS cannot check GitHub' });
    const outcome = await this.repoConnector.reconcile(request.input, request.idempotencyKey);
    const result = this.result(request, outcome.status, outcome.output);
    if (record && outcome.status !== 'unknown') await this.saveResult(request, result);
    return result;
  }
  async reconcile(request: ToolInvocation, _receipt: Receipt): Promise<ToolResult> {
    if (request.toolId === REPO_PUSH_TOOL) return this.reconcilePush(request);
    const record = await this.readRecord(request);
    return record?.result ?? this.result(request, 'unknown', { error: 'No completed local receipt. Inspect the workspace before deciding to retry.' });
  }
  private recordPath(request: ToolInvocation) { return join(this.config.stateDirectory, `${sha(request.idempotencyKey)}.json`); }
  private requestHash(request: ToolInvocation) {
    // Runtime bookkeeping fields must not change the provider idempotency identity.
    return fingerprint({ toolId: request.toolId, toolVersion: request.toolVersion, taskId: request.taskId, input: request.input, purpose: request.purpose, capabilityGrant: request.capabilityGrant, idempotencyKey: request.idempotencyKey });
  }
  private async readRecord(request: ToolInvocation): Promise<{ requestHash: string; result?: ToolResult } | undefined> {
    let record;
    try { record = JSON.parse(await readFile(this.recordPath(request), 'utf8')) as { requestHash: string; result?: ToolResult }; }
    catch (error) { if (isMissing(error)) return undefined; throw error; }
    if (record.requestHash !== this.requestHash(request)) throw new ToolError('Idempotency key conflicts with an earlier invocation');
    return record;
  }
  /** errorCode: set by the caller only for arguments or targets refused before anything ran (invalid_input). */
  private result(request: ToolInvocation, status: ToolResult['status'], output: unknown, startedAt = new Date().toISOString(), errorCode?: 'invalid_input'): ToolResult {
    const receiptId = `receipt_${randomUUID()}`;
    return { status, output, outputRefs: status === 'completed' ? [receiptId] : [], receipt: {
      schemaVersion: 'receipt/1', receiptId, provider: LOCAL_TOOLS_PROVIDER, operation: request.toolId,
      requestHash: this.requestHash(request), responseHash: fingerprint(output), inputRefs: [request.taskId], outputRefs: status === 'completed' ? [receiptId] : [],
      capabilitiesUsed: request.toolId === REPO_PUSH_TOOL ? REPO_PUSH_CAPABILITIES : this.config.tools.includes(request.toolId as typeof names[number]) ? this.capabilities(request.toolId) : [],
      startedAt, completedAt: new Date().toISOString(), status,
      cost: { tokens: 0, money: 0, currency: 'USD' },
      ...(status === 'completed' ? {} : { errorCode: status === 'unknown' ? 'execution_unknown' : errorCode ?? failedCode(request.toolId, output) }),
    } };
  }
  /** The same check `execute` makes first, without a machine. Another gateway's tool, or a version not served here, is not ours to judge. */
  inputProblem(toolId: string, toolVersion: string, input: unknown): string | undefined {
    const tool = this.toolRefs().find(item => item.id === toolId && item.version === toolVersion);
    const schema = tool && Object.hasOwn(schemas, toolId) ? schemas[toolId as keyof typeof schemas] : undefined;
    const parsed = schema?.safeParse(input);
    return parsed && !parsed.success ? wrongArgumentsMessage(parsed.error) : undefined;
  }
  private async execute(request: ToolInvocation, sandbox: DockerSandbox, sharedWorkspace?: string, principal?: string): Promise<ToolResult> {
    const startedAt = new Date().toISOString();
    let journalStarted = false;
    try {
      if (this.closing) throw new ToolError('Local tool service is closing');
      if (request.toolVersion !== (request.toolId === 'web-fetch' ? '1' : '3') || !this.config.tools.includes(request.toolId as typeof names[number])) throw new ToolError('Tool/version is not enabled');
      const grant = /^run:(run_[a-f0-9-]{36}):([a-z-]+)$/.exec(request.capabilityGrant);
      if (!grant || grant[2] !== request.toolId || !request.idempotencyKey.startsWith(grant[1] + ':')) throw new ToolError('Invalid Run capability grant');
      const previous = await this.readRecord(request);
      if (previous) return previous.result ?? this.result(request, 'unknown', { error: 'A previous invocation was interrupted; reconcile before retrying.' }, startedAt);
      const id = request.toolId as typeof names[number];
      const input = schemas[id].parse(request.input);
      const browser = id === 'browser' ? input as z.infer<typeof schemas.browser> : undefined;
      if (browser && !browser.session && browser.steps.some(step => step.action === 'ask_human')) throw new RefusedTarget('ask_human needs a saved login: call browser with "session" and that single step');
      // A saved login's sites are the credential's, enforced on the credential host; the Run's allowlist is not theirs.
      // A sign-up (§5.6) opens what this Run itself may open: the same allowlist, checked here for a clear error.
      if (browser && (!browser.session || browser.session === 'new')) this.checkBrowserUrl(browser.url!);
      if (browser?.session && !sandbox.credentialHost) throw new ToolError('This machine cannot use saved logins: its sandbox host has no credential host');
      const usesKeys = keysOf(id, input).length > 0;
      if (usesKeys && !sandbox.credentialHost) throw new ToolError('This machine cannot use saved API keys: its sandbox host has no credential host');
      const pass = browser?.session || usesKeys ? await this.runPass(grant[1]!, sandbox) : undefined;
      const workspace = join(this.config.workspaceRoot, grant[1]!);
      // Validate host state before recording a possibly side-effecting invocation.
      const files = id === 'web-fetch' ? [] : await readSnapshot(workspace, this.config.sandbox.snapshotMiB * 1024 * 1024);
      await this.durableWrite(this.recordPath(request), JSON.stringify({ requestHash: this.requestHash(request) }));
      journalStarted = true;
      const timeout = Math.max(100, Math.min(request.timeoutMs, this.config.timeoutMs));
      const response = id === 'web-fetch'
        ? { status: 'completed' as const, output: await this.webFetch(input, timeout), files: null }
        : await sandbox.execute(grant[1]!, id, usesKeys ? { ...(input as Record<string, unknown>), keys: undefined } : input, files, timeout, sharedWorkspace, principal, pass);
      if (response.files !== null) await this.saveArtifacts(grant[1]!, response.files);
      const result = this.result(request, response.status, response.output, startedAt);
      await this.saveResult(request, result);
      return result;
    } catch (error) {
      // Arguments that do not fit the tool's schema, or a target the network rules refuse: nothing ran or was fetched,
      // so the model may correct them (engine's recoverable limits apply).
      const wrongArguments = (error instanceof z.ZodError && !journalStarted) || error instanceof RefusedTarget;
      const result = this.result(request, error instanceof ToolError || error instanceof SandboxError ? error.outcome : journalStarted ? 'unknown' : 'failed', {
        error: error instanceof z.ZodError ? wrongArgumentsMessage(error) : error instanceof Error ? error.message : 'Local tool failed',
        ...(error instanceof ToolError && error.output ? { details: error.output } : {}),
      }, startedAt, wrongArguments ? 'invalid_input' : undefined);
      if (journalStarted) await this.saveResult(request, result);
      return result;
    }
  }
  private async saveResult(request: ToolInvocation, result: ToolResult) {
    const target = this.recordPath(request), temporary = `${target}.${randomUUID()}.tmp`;
    await this.durableWrite(temporary, JSON.stringify({ requestHash: this.requestHash(request), result }));
    await rename(temporary, target);
  }
  private async durableWrite(path: string, content: string) {
    const handle = await open(path, 'wx', 0o600);
    try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
  }
  /** Stage 6a-3: whether this Run's sandbox host can use saved logins and API keys: it forwards to a credential host and passes are
   * signed here. A host that cannot be found counts as not ready. */
  async savedLoginsReady(runId: string): Promise<boolean> {
    if (!this.issueRunPass) return false;
    try { return Boolean((await this.sandboxFor(runId)).credentialHost); } catch { return false; }
  }
  /**
   * §5.6: the hosts this Run's own computer may reach, for a sign-up's login browser before the account exists.
   * Undefined when the computer has no allowlist (open internet or no network): no sign-up there.
   */
  async signUpEgress(runId: string): Promise<string[] | undefined> {
    try {
      const { network, egressHosts } = (await this.sandboxFor(runId)).config;
      return network === 'proxied' && egressHosts.length ? [...egressHosts] : undefined;
    } catch { return undefined; }
  }
  /** Stage 6a-3 (§5.1): a pass for this Run on this host, signed by the API. A new one for every call that uses a
   * saved login, so it never runs out while the Run is going. */
  private async runPass(runId: string, sandbox: DockerSandbox): Promise<string> {
    if (!this.issueRunPass) throw new ToolError('Saved logins are not set up on this AEEIS');
    try { return await this.issueRunPass(runId, sandbox.credentialHost!); }
    catch (error) { throw new ToolError(error instanceof Error ? error.message : 'No pass for this Run'); }
  }
  /** The page itself is checked here for a clear error; the proxy (or no network) is what actually enforces it. */
  private checkBrowserUrl(value: string) {
    const url = new URL(value), { network, egressHosts } = this.config.sandbox;
    if (url.username || url.password) throw new RefusedTarget('URLs with credentials are not allowed');
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || network === 'bridge') return;
    const host = url.hostname.toLowerCase();
    const allowed = network === 'proxied' && egressHosts.some(rule => rule.startsWith('*.') ? host.endsWith(rule.slice(1)) : host === rule);
    if (!allowed) throw new RefusedTarget(network === 'none' ? 'The container has no network; open a local port such as http://127.0.0.1:3000' : `${host} is not in the sandbox's allowed hosts; open it with a saved login (session) if one is set up for it`);
  }
  private async webFetch(value: unknown, timeoutMs: number): Promise<unknown> {
    const input = schemas['web-fetch'].parse(value), url = new URL(input.input);
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !this.config.webHosts.includes(url.hostname)) throw new RefusedTarget('URL is outside the configured HTTPS host allowlist; for another site, use the browser tool with a saved login (session) if one is set up for it');
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) { await response.body?.cancel(); throw new ToolError(`HTTP ${response.status}`); }
    const reader = response.body?.getReader();
    if (!reader) throw new ToolError('Empty HTTP response');
    const chunks: Uint8Array[] = []; let size = 0;
    try { for (;;) { const item = await reader.read(); if (item.done) break; size += item.value.length; if (size > 1_000_000) throw new ToolError('Web response exceeds 1 MB'); chunks.push(item.value); } }
    finally { await reader.cancel().catch(() => undefined); }
    const raw = Buffer.concat(chunks).toString('utf8');
    const text = (response.headers.get('content-type') ?? '').includes('html') ? raw.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ') : raw;
    if (/人机识别|验证码|captcha|challenge/i.test(text)) throw new ToolError('Page requires human verification');
    return { url: url.href, fetchedAt: new Date().toISOString(), sha256: sha(raw), content: text.slice(0, 24_000), truncated: text.length > 24_000 };
  }

}

function wrongArgumentsMessage(error: z.ZodError): string {
  return 'Invalid tool arguments: ' + error.issues.map(issue => issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message).join('; ');
}

/** How long a remote service that could not be reached is left alone before it is asked for its tools again. */
const OUTAGE_RETRY_MS = 30_000;

/** Keeps remote tools available alongside local tools, rejecting ambiguous IDs. */
export class CombinedToolGateway implements ToolGateway {
  /** Gateways whose service could not be reached and had no earlier list. Not asked again before `until`: each
   * question can take 15 seconds, and a Run lists its tools before every step. */
  private readonly outages = new Map<ToolGateway, { error: Error; until: number }>();
  constructor(private readonly gateways: ToolGateway[]) {}
  /** One gateway's tools. A remote service that is down must not take the local tools away (2026-12-29: toolkit.fun was
   * down when AEEIS restarted, and shell and browser were gone too), so only what its configuration names is left. Any
   * other failure, such as a bad signature or a refused token, still fails the listing. */
  private async toolsOf(gateway: ToolGateway): Promise<ToolDescriptor[]> {
    if (!gateway.configuredTools) return gateway.listTools();
    const known = this.outages.get(gateway);
    if (known && Date.now() < known.until) return gateway.configuredTools();
    try {
      const tools = await gateway.listTools();
      this.outages.delete(gateway);
      return tools;
    } catch (error) {
      if (!toolkitUnreachable(error)) { this.outages.delete(gateway); throw error; }
      this.outages.set(gateway, { error: error as Error, until: Date.now() + OUTAGE_RETRY_MS });
      return gateway.configuredTools();
    }
  }
  listingOutage(): Error | undefined { return this.outages.values().next().value?.error; }
  /** One gateway may offer several versions of a tool; two gateways offering the same ID would make routing ambiguous. */
  async listTools(): Promise<ToolDescriptor[]> {
    const lists = await Promise.all(this.gateways.map(gateway => this.toolsOf(gateway)));
    const owner = new Map<string, number>();
    lists.forEach((tools, index) => { for (const tool of tools) {
      if ((owner.get(tool.id) ?? index) !== index) throw new Error(`Duplicate tool ID across local and remote gateways: ${tool.id}`);
      owner.set(tool.id, index);
    } });
    return lists.flat();
  }
  private async gateway(request: ToolInvocation) {
    // One gateway at a time, the local one first: a local tool does not wait for the remote Registry. listTools, which
    // every Run goes through before it runs, refuses an ID that two gateways offer.
    for (const gateway of this.gateways) if ((await this.toolsOf(gateway)).some(tool => tool.id === request.toolId && tool.version === request.toolVersion)) return gateway;
    throw this.listingOutage() ?? new Error('Tool is not configured');
  }
  async invoke(request: ToolInvocation, context?: ToolCallContext) { return (await this.gateway(request)).invoke(request, context); }
  async workspaceContainedTools(): Promise<string[]> {
    return (await Promise.all(this.gateways.map(gateway => gateway.workspaceContainedTools?.() ?? Promise.resolve([])))).flat();
  }
  /** Every gateway sees every id and checks only its own (ids are unique across gateways). */
  async checkTools(toolIds: string[], principal: { tenantId: string; owner: string }): Promise<void> {
    for (const gateway of this.gateways) await gateway.checkTools?.(toolIds, principal);
  }
  /** Tool IDs are unique across gateways (listTools refuses duplicates), so at most one gateway answers. */
  inputProblem(toolId: string, toolVersion: string, input: unknown): string | undefined {
    for (const gateway of this.gateways) { const found = gateway.inputProblem?.(toolId, toolVersion, input); if (found) return found; }
    return undefined;
  }
  outwardAction(toolId: string, input: unknown): { scope: string; summary: string } | undefined {
    for (const gateway of this.gateways) { const found = gateway.outwardAction?.(toolId, input); if (found) return found; }
    return undefined;
  }
  async interruptRun(runId: string, action: MachineInterrupt): Promise<MachineInterruptResult> {
    const results = await Promise.all(this.gateways.map(gateway => gateway.interruptRun?.(runId, action) ?? Promise.resolve({ confirmed: true })));
    return results.find(result => !result.confirmed) ?? { confirmed: true };
  }
  async reconcile(request: ToolInvocation, receipt: Receipt) {
    const gateway = await this.gateway(request);
    if (!gateway.reconcile) throw new Error('Provider does not support reconciliation');
    return gateway.reconcile(request, receipt);
  }
  async health() {
    try {
      const health = await Promise.all(this.gateways.map(async gateway => gateway.health
        ? gateway.health()
        : { ready: true, detail: `${(await gateway.listTools()).length} configured tools` }));
      return { ready: health.every(item => item.ready), detail: health.map(item => item.detail).join('; ') };
    } catch (error) { return { ready: false, detail: error instanceof Error ? error.message : 'Tool discovery failed' }; }
  }
}
