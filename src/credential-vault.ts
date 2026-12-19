import { createHmac, randomBytes, randomInt } from 'node:crypto';
import pg from 'pg';
import { getDomain } from 'tldts';
import { z } from 'zod';
import { withPostgresMigrationLock } from './adapters/postgres-migration.js';
import { postgresAdvisoryXactLock } from './adapters/postgres-lock.js';
import { createPostgresPool } from './adapters/postgres-pool.js';
import { batchLimit, type PersonScope } from './person-purge.js';
import { ContentCipher, InMemoryContentKeyStore, PostgresContentKeyStore, dataKeysMigration, parseMasterKey, type ContentKeyStore } from './content-encryption.js';

/**
 * The credential vault, stage 6a-1 of docs/design/2026-12-05-credential-vault.md: what a credential is, how it is
 * sealed and stored, and the two checks of §5.3 that decide whether a Run may use one (eligibility and permission).
 * Stage 6a-2 adds what the credential host calls: a value leaves only through `fillForHost`, one field at the moment
 * the login browser types it, after checks 1 and 2 here and checks 3 and 4 on the page; and the password goes into the
 * Run's redaction table through `openForHost`. Nothing returns a value to the settings page or to a model.
 *
 * Values are sealed with their own master key (`AEEIS_VAULT_KEY_FILE`), never the content key (§4). Without
 * PostgreSQL or that key the vault stays off: file stores are plaintext.
 */
export const SECRET_MIN_CHARS = 8;
export const SECRET_MAX_BYTES = 8 * 1024;
export const CREDENTIALS_PER_OWNER = 200;
export const LABEL_MAX = 80;

const identity = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/);
export const credentialIdSchema = z.string().regex(/^cred_[a-f0-9]{32}$/);
const grantIdSchema = z.string().regex(/^cgr_[a-f0-9]{32}$/);
const isoDate = z.string().datetime({ offset: true });
const noControl = (value: string) => !/[\u0000-\u001f\u007f]/.test(value);

export class CredentialProblem extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, message: string, readonly code?: string) { super(message); this.name = 'CredentialProblem'; }
}

/** An exact `https://host[:port]` origin, lower-cased, no path. */
export const credentialOriginSchema = z.string().max(300).transform((value, context) => {
  let url: URL;
  try { url = new URL(value.trim()); } catch { context.addIssue({ code: 'custom', message: `网站要写成 https://example.com 这样：${value.slice(0, 80)}` }); return z.NEVER; }
  if (url.protocol !== 'https:' || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    context.addIssue({ code: 'custom', message: `网站只写 https:// 加域名，不带路径：${value.slice(0, 80)}` });
    return z.NEVER;
  }
  return url.origin;
});

// ---------------------------------------------------------------------------------------------------------------
// blockedPaths (§3): `[METHOD ][origin]path`, prefix match, `*` is one segment.

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
export interface BlockedPath { method?: string; origin?: string; segments: string[] }
const BLOCKED_PATH = /^(?:([A-Z]+) )?(https:\/\/[^/\s]+)?(\/[^\s?#]*)$/;

/** Path segments as compared: percent-decoded, lower-cased, empty segments dropped (`//a//b` and `/a%2Fb` are `/a/b`). */
export function pathSegments(path: string): string[] {
  // Decoded before splitting, so an encoded slash (`%2F`) separates segments as a plain one does.
  return path.split('/').flatMap(segment => {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* keep as written */ }
    return decoded.toLowerCase().split('/');
  }).filter(Boolean);
}

export function parseBlockedPath(text: string): BlockedPath {
  const match = BLOCKED_PATH.exec(text.trim());
  if (!match) throw new CredentialProblem(400, `挡住的页面写成 \`[请求方法] [来源]路径\`，比如 \`/settings/tokens\` 或 \`POST https://api.github.com/app/installations/*/access_tokens\`：${text.slice(0, 80)}`);
  const [, method, origin, path] = match;
  if (method && !(METHODS as readonly string[]).includes(method)) throw new CredentialProblem(400, `不认识的请求方法：${method}`);
  const parsedOrigin = origin ? credentialOriginSchema.safeParse(origin) : undefined;
  if (parsedOrigin && !parsedOrigin.success) throw new CredentialProblem(400, parsedOrigin.error.issues[0]!.message);
  const segments = pathSegments(path!);
  if (!segments.length) throw new CredentialProblem(400, '挡住整个网站等于不能用这条凭据；至少写一段路径');
  return { ...(method ? { method } : {}), ...(parsedOrigin?.success ? { origin: parsedOrigin.data } : {}), segments };
}

const blockedPathSchema = z.string().trim().min(2).max(300).superRefine((value, context) => {
  try { parseBlockedPath(value); } catch (error) { context.addIssue({ code: 'custom', message: (error as Error).message }); }
});

/** Token and key pages of the common code hosts; they apply only to the credential's own origins. */
export const DEFAULT_BLOCKED_PATHS: readonly string[] = [
  '/settings/tokens', '/settings/personal-access-tokens', '/settings/keys', '/settings/apps/new',
  '/-/user_settings/personal_access_tokens', '/-/profile/personal_access_tokens',
  'POST /app/installations/*/access_tokens',
];
/** Stage 6b (§6): the calls of the common code hosts that hand out new tokens or keys, for API keys. */
export const DEFAULT_API_BLOCKED_PATHS: readonly string[] = [
  'POST /app/installations/*/access_tokens', '/authorizations', 'POST /user/keys', 'POST /repos/*/*/keys',
  'POST /api/v4/personal_access_tokens', 'POST /api/v4/user/personal_access_tokens', 'POST /api/v4/users/*/personal_access_tokens',
  'POST /api/v4/users/*/impersonation_tokens', 'POST /api/v4/projects/*/access_tokens', 'POST /api/v4/groups/*/access_tokens', 'POST /api/v4/user/keys',
];

/**
 * §6.2: one of git's smart HTTP requests, and for which repo. Only these three go through a git key: the ref list, a
 * fetch (a read, though sent as POST) and a push.
 */
export function gitCall(url: URL, method: string): { repo: string; push: boolean } | undefined {
  const match = /^\/(.+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
  if (!match) return undefined;
  const [, repo, endpoint] = match;
  if (!gitRepoSchema.safeParse(repo).success) return undefined;
  if (endpoint === 'info/refs') {
    const service = url.searchParams.get('service');
    if ((method !== 'GET' && method !== 'HEAD') || [...url.searchParams.keys()].length !== 1 || (service !== 'git-upload-pack' && service !== 'git-receive-pack')) return undefined;
    return { repo: repo!, push: service === 'git-receive-pack' };
  }
  if (method !== 'POST' || url.search) return undefined;
  return { repo: repo!, push: endpoint === 'git-receive-pack' };
}

/** Whether the page or request is one the owner blocked. Unparseable rules block nothing; the schema refuses them. */
export function isBlocked(rules: readonly string[], target: URL, method: string, credentialOrigins: readonly string[]): string | undefined {
  const segments = pathSegments(target.pathname);
  for (const text of rules) {
    let rule: BlockedPath;
    try { rule = parseBlockedPath(text); } catch { continue; }
    if (rule.method && rule.method !== method.toUpperCase()) continue;
    if (rule.origin ? rule.origin !== target.origin : !credentialOrigins.includes(target.origin)) continue;
    if (rule.segments.length > segments.length) continue;
    // Prefix by segment, except that the last rule segment is a prefix of its segment: `/settings/token` blocks `/settings/tokens`.
    const last = rule.segments.length - 1;
    if (rule.segments.every((want, index) => want === '*' || (index === last ? segments[index]!.startsWith(want) : segments[index] === want))) return text;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// Records

export const credentialStatusSchema = z.enum(['active', 'signing_up', 'unconfirmed', 'awaiting_acceptance', 'frozen']);
export type CredentialStatus = z.infer<typeof credentialStatusSchema>;
export const approvalSchema = z.enum(['first_use', 'each_run', 'auto']);

export const credentialPolicySchema = z.object({
  /** Personal: empty means all of the owner's Bots. Channel: every Bot in the group. */
  bots: z.array(identity).max(50).default([]),
  /** Personal credentials only: the groups whose Runs may use it besides the owner's private Runs (stage 6b). */
  rooms: z.array(identity).max(50).default([]),
  approval: approvalSchema.default('first_use'),
  blockedPaths: z.array(blockedPathSchema).max(50).default([...DEFAULT_BLOCKED_PATHS]),
}).strict();
export type CredentialPolicy = z.infer<typeof credentialPolicySchema>;
/**
 * A change to some policy fields. No defaults here: a field left out keeps its stored value (a `.partial()` of the
 * policy schema would still fill every missing field with its default and overwrite the owner's choices).
 */
export const policyPatchSchema = z.object({
  bots: z.array(identity).max(50).optional(),
  rooms: z.array(identity).max(50).optional(),
  approval: approvalSchema.optional(),
  blockedPaths: z.array(blockedPathSchema).max(50).optional(),
}).strict();

/** §6.2: a repo as `owner/name` (GitLab groups may nest: `group/sub/name`), without `.git`. */
export const gitRepoSchema = z.string().trim().max(200).transform(value => value.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, ''))
  .refine(value => /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){1,4}$/.test(value) && !value.split('/').some(part => part === '.' || part === '..'), '仓库写成 owner/name，比如 x2v-co/aeeis');
export const apiKeyGitSchema = z.object({
  /** Where git goes, `https://host` with no path. */
  host: z.string().url(),
  repos: z.array(gitRepoSchema).min(1, '至少写一个仓库').max(20),
  /** Basic sign-in's user name; the value is the password. */
  username: z.string().trim().min(1).max(100).regex(/^[\x21-\x39\x3b-\x7e]+$/, 'git 用户名只用英文字母、数字和符号，不带冒号'),
}).strict();
export type ApiKeyGit = z.infer<typeof apiKeyGitSchema>;
/** Text answers are searched anyway, and a wildcard would pass everything: only named non-text types. */
const passTypeSchema = z.string().trim().toLowerCase().max(100)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/, '类型写成 application/pdf 这样，不带 * 和参数')
  .refine(type => !/^(?:text\/|application\/(?:json|xml|javascript|x-www-form-urlencoded|.*\+(?:json|xml|yaml)))/.test(type), '文本类的响应本来就放行，不用写')
  .refine(type => !type.startsWith('application/x-git-'), 'git 的类型在「用于 git」里开');
export const passTypesSchema = z.array(passTypeSchema).max(10).transform(types => [...new Set(types)]);
/** Where git goes by default for a key's host: GitHub's API and git are on different hosts. */
export function defaultGitHost(origin: string): string {
  return new URL(origin).host === 'api.github.com' ? 'https://github.com' : new URL(origin).origin;
}
/** GitHub takes any user name with a token; GitLab wants `oauth2`. */
export function defaultGitUsername(host: string): string {
  return /(^|\.)gitlab\./.test(new URL(host).host) ? 'oauth2' : 'x-access-token';
}
const gitInputSchema = z.object({
  host: z.lazy(() => credentialOriginSchema).optional(),
  repos: z.array(gitRepoSchema).min(1, '至少写一个仓库').max(20),
  username: apiKeyGitSchema.shape.username.optional(),
}).strict();

/** Headers the relay sets or drops itself, or that say where and how a request goes: never where a key is put. */
const RESERVED_HEADERS = /^(?:host|connection|content-.*|transfer-encoding|te|trailer|upgrade|expect|cookie|accept.*|range|if-.*|forwarded|via|proxy-.*|x-forwarded-.*|x-http-method.*|x-method-override|x-original-.*|x-rewrite-.*|x-aeeis-.*|user-agent)$/i;
/** Stage 6b (§6): where an API key goes, and whether it may change things. */
export const apiKeyUseSchema = z.object({
  header: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/, '请求头只写名字，比如 X-Api-Key').refine(name => !RESERVED_HEADERS.test(name), '这个请求头不能放 API Key'),
  /** `Bearer ` in front of the value. */
  bearer: z.boolean(),
  /** Off: GET and HEAD only. */
  changes: z.boolean(),
  /** §6.2: the same key also used by `git`, on `host`, for these repos only. */
  git: z.lazy(() => apiKeyGitSchema).optional(),
  /** §6.2: answer types passed on as they are, without the secret search. */
  passTypes: z.lazy(() => passTypesSchema).optional(),
}).strict();
export type ApiKeyUse = z.infer<typeof apiKeyUseSchema>;

export const credentialSchema = z.object({
  schemaVersion: z.literal(1),
  id: credentialIdSchema,
  tenantId: identity,
  ownerKind: z.enum(['user', 'channel']),
  /** A person's id, or the group's room id. */
  ownerId: identity,
  label: z.string().trim().min(1).max(LABEL_MAX).refine(noControl),
  /** A website login (6a), or an API key used through the relay (6b). */
  kind: z.enum(['login', 'api_key']),
  /** API keys only, and always there for one. */
  apiKey: apiKeyUseSchema.optional(),
  origins: z.array(z.string().url()).min(1).max(20),
  /**
   * Other hosts these sites' login pages load from (§5.1, e.g. `github.githubassets.com`): the login browser may fetch
   * from them, never type into them.
   */
  auxiliaryHosts: z.array(z.string()).max(20).optional(),
  source: z.literal('builtin'),
  policy: credentialPolicySchema,
  status: credentialStatusSchema,
  /** Frozen when its owner was removed from the workspace (§7): the status to go back to if the removal is taken back. */
  frozenFrom: z.enum(['active', 'signing_up', 'unconfirmed', 'awaiting_acceptance']).optional(),
  /** Goes up whenever the value changes. */
  version: z.number().int().positive(),
  /** The masked username; the whole one is sealed with the value. */
  usernameHint: z.string().max(120),
  hasTotp: z.boolean(),
  createdBy: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('person'), id: identity }).strict(),
    z.object({ kind: z.literal('bot'), botId: identity, runId: z.string().min(1).max(200) }).strict(),
  ]),
  /** §5.6: a Bot's sign-up made the password shorter than 16 because the site said so: 「密码较弱」. */
  weakPassword: z.literal(true).optional(),
  /**
   * §5.6: sites a Bot's sign-up ended up signed in on that are not the sign-up page's registrable domain. Not used
   * until the owner adds them (「加上」): a page that sets a cookie after a redirect proves nothing about who runs it.
   */
  suggestedOrigins: z.array(z.string().url()).max(20).optional(),
  /** §5.6: when the Run that signed up ended without the sign-up recognised. Deleted 30 days later unless kept. */
  unconfirmedAt: isoDate.optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
  lastUsedAt: isoDate.optional(),
  /** Set when a value was found where it should not have been (§8): the settings page suggests changing it. */
  rotateSuggested: z.literal(true).optional(),
  /** The last time the hourly login limit refused a password fill (§5.2), and in which Run: the owner is told, by push and in Settings. */
  fillLimited: z.object({ at: isoDate, runId: z.string().min(1).max(200) }).strict().optional(),
}).strict().refine(credential => (credential.kind === 'api_key') === Boolean(credential.apiKey), 'Only an API key says where it goes')
  .refine(credential => credential.kind === 'login' || credential.origins.length === 1, 'An API key is for one host');
export type Credential = z.infer<typeof credentialSchema>;

const loginSecretSchema = z.object({
  kind: z.literal('login'),
  username: z.string().min(1).max(320),
  password: z.string().min(1).max(SECRET_MAX_BYTES),
  /** Base32 TOTP seed. */
  totp: z.string().regex(/^[A-Z2-7]{16,128}$/).optional(),
}).strict();
const apiKeySecretSchema = z.object({ kind: z.literal('api_key'), value: z.string().min(1).max(SECRET_MAX_BYTES) }).strict();
export const credentialSecretSchema = z.discriminatedUnion('kind', [loginSecretSchema, apiKeySecretSchema]);
export type LoginSecret = z.infer<typeof loginSecretSchema>;
export type CredentialSecret = z.infer<typeof credentialSecretSchema>;

export const credentialGrantSchema = z.object({
  id: grantIdSchema,
  tenantId: identity,
  credentialId: credentialIdSchema,
  botId: identity,
  /** Null for private Runs; the group when a personal credential is used there, or the channel's own room. */
  roomId: identity.nullable(),
  scope: z.enum(['lasting', 'run']),
  runId: z.string().min(1).max(200).optional(),
  grantedBy: identity,
  grantedAt: isoDate,
  revokedAt: isoDate.optional(),
  revokedReason: z.string().max(200).optional(),
}).strict().refine(grant => (grant.scope === 'run') === Boolean(grant.runId), 'Only a one-Run grant names its Run');
export type CredentialGrant = z.infer<typeof credentialGrantSchema>;

export const credentialActionSchema = z.enum([
  'create', 'update', 'delete', 'grant', 'revoke', 'fill', 'session_restore', 'sign_up', 'signed_up', 'keep',
  'api', 'use_denied', 'fill_denied', 'path_denied', 'reveal_denied', 'leak_redacted', 'secret_pattern_redacted', 'session_saved',
]);
export const credentialFieldSchema = z.enum(['username', 'password', 'totp']);
export type CredentialField = z.infer<typeof credentialFieldSchema>;
export const credentialUseSchema = z.object({
  tenantId: identity,
  credentialId: credentialIdSchema,
  action: credentialActionSchema,
  /** A person's id, or `bot:<id>` when a Bot acted in a Run. */
  actor: z.string().min(1).max(210),
  runId: z.string().min(1).max(200).optional(),
  botId: identity.optional(),
  origin: z.string().max(300).optional(),
  /** Which field a `fill` or `fill_denied` was for: password fills are what the hourly limit counts (§5.2). */
  field: credentialFieldSchema.optional(),
  outcome: z.enum(['ok', 'denied', 'failed']),
  reason: z.string().max(300).optional(),
  at: isoDate,
}).strict();
export type CredentialUse = z.infer<typeof credentialUseSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Values (§8)

/**
 * What is stored and later typed: a leading BOM and line breaks at either end are dropped (pasting brings them);
 * spaces are kept, they may be part of the password. Then 8 characters to 8 KB, no control characters.
 */
export function normalizeSecret(raw: string, what = '密码'): { value: string; edgeSpaces: boolean } {
  const value = raw.replace(/^[\r\n]*﻿/, '').replace(/^[\r\n]+|[\r\n]+$/g, '');
  if ([...value].length < SECRET_MIN_CHARS) throw new CredentialProblem(400, `${what}至少 ${SECRET_MIN_CHARS} 个字符：太短的值没法从输出里可靠地抹掉`);
  if (Buffer.byteLength(value, 'utf8') > SECRET_MAX_BYTES) throw new CredentialProblem(400, `${what}最多 8 KB`);
  if (!noControl(value)) throw new CredentialProblem(400, `${what}不能含控制字符（中间的换行、制表符也不行）`);
  return { value, edgeSpaces: /^\s|\s$/u.test(value) };
}

/** An API key as it goes into a header: printable ASCII, spaces around it dropped, and a pasted `Bearer ` too. */
export function normalizeApiKey(raw: string, bearer: boolean): string {
  const trimmed = normalizeSecret(raw.replace(/^\uFEFF/, '').trim(), 'API Key').value;
  const value = bearer ? normalizeSecret(trimmed.replace(/^Bearer\s+/i, ''), 'API Key').value : trimmed;
  if (!/^[\x20-\x7e]+$/.test(value)) throw new CredentialProblem(400, 'API Key 只能是英文字母、数字和符号：它要放进请求头');
  return value;
}

function normalizeTotp(raw: string): string {
  const seed = raw.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]{16,128}$/.test(seed)) throw new CredentialProblem(400, '两步验证密钥要写网站给的那串字母数字（Base32，16 位以上）');
  return seed;
}

function normalizeUsername(raw: string): string {
  const value = raw.replace(/^[\r\n]*﻿/, '').replace(/^[\r\n]+|[\r\n]+$/g, '');
  if (!value.trim() || value.length > 320 || !noControl(value)) throw new CredentialProblem(400, '用户名不能是空的、不能超过 320 个字符，也不能含控制字符');
  return value;
}

/** `alice@example.com` → `al***@ex***.com`; `alice` → `al***`. Enough to tell two accounts apart. */
export function maskUsername(username: string): string {
  const keep = (part: string) => { const chars = [...part]; return chars.length <= 2 ? `${chars[0] ?? ''}***` : `${chars.slice(0, 2).join('')}***`; };
  const at = username.lastIndexOf('@');
  if (at <= 0) return keep(username);
  const domain = username.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return `${keep(username.slice(0, at))}@${dot > 0 ? `${keep(domain.slice(0, dot))}${domain.slice(dot)}` : keep(domain)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// The two checks before every use (§5.3, §7)

export interface RunUseContext {
  tenantId: string;
  runId: string;
  botId: string;
  /** Whose Bot it is. */
  botOwner: string;
  /** Whom the Run works for: the chat's person, or the schedule's owner. */
  requester: string;
  /** Set for group Runs (`source.kind === 'room'` or `task.roomId`). */
  roomId?: string;
}
export type UseDecision =
  | { ok: true; via: 'auto' | 'lasting' | 'run' | 'signing_up' }
  | { ok: false; needsApproval: boolean; reason: string };

/** Check 1: may this Run use this credential at all. Undefined when it may. */
export function ineligibility(credential: Credential, run: RunUseContext): string | undefined {
  if (credential.tenantId !== run.tenantId) return '这条凭据不在这个工作区';
  if (credential.status === 'signing_up') {
    if (credential.createdBy.kind !== 'bot' || credential.createdBy.runId !== run.runId) return '这条凭据还在注册中，只有建它的那个 Run 能用';
  } else if (credential.status !== 'active') {
    return { unconfirmed: credential.ownerKind === 'channel' ? '这条频道凭据没确认注册成功，群主或编辑在「频道凭据」里决定留下以后才能用' : '这条凭据没确认注册成功，主人在设置里决定留下以后才能用', awaiting_acceptance: '这条凭据等群主或编辑收下', frozen: '这条凭据已冻结' }[credential.status];
  }
  if (credential.ownerKind === 'user') {
    if (credential.ownerId !== run.botOwner) return '只能用这个 Bot 主人自己的凭据';
    if (run.roomId) { if (!credential.policy.rooms.includes(run.roomId)) return '主人没让这条凭据在这个群里用'; }
    else if (run.requester !== credential.ownerId) return '别人借用 Bot 的对话里不能用主人的凭据';
  } else if (!run.roomId || run.roomId !== credential.ownerId) {
    return '频道凭据只在它那个群里的 Run 用';
  }
  if (credential.policy.bots.length && !credential.policy.bots.includes(run.botId)) return '这个 Bot 不在能用这条凭据的名单里';
  return undefined;
}

/** Check 2: is there a permission that covers this Run. Assumes check 1 passed. */
export function permission(credential: Credential, grants: readonly CredentialGrant[], run: RunUseContext): UseDecision {
  if (credential.status === 'signing_up') return { ok: true, via: 'signing_up' };
  if (credential.policy.approval === 'auto') return { ok: true, via: 'auto' };
  const live = grants.filter(grant => grant.credentialId === credential.id && grant.tenantId === run.tenantId && grant.botId === run.botId && !grant.revokedAt);
  if (live.some(grant => grant.scope === 'run' && grant.runId === run.runId)) return { ok: true, via: 'run' };
  if (credential.policy.approval === 'first_use' && live.some(grant => grant.scope === 'lasting' && grant.roomId === (run.roomId ?? null))) return { ok: true, via: 'lasting' };
  return { ok: false, needsApproval: true, reason: credential.policy.approval === 'each_run' ? '这条凭据每个 Run 都要主人允许' : '这个 Bot 第一次用这条凭据，要主人允许' };
}

export function decideUse(credential: Credential, grants: readonly CredentialGrant[], run: RunUseContext): UseDecision {
  const reason = ineligibility(credential, run);
  return reason ? { ok: false, needsApproval: false, reason } : permission(credential, grants, run);
}

/**
 * A login the login browser saved (§5.4): Playwright's `storageState` (cookies and localStorage) and where it was made.
 * As secret as the password: whoever has the cookies is signed in.
 */
export const SAVED_LOGIN_MAX_BYTES = 512 * 1024;
export const savedLoginSchema = z.object({
  origin: z.string().url().max(300),
  state: z.object({ cookies: z.array(z.record(z.string(), z.unknown())).max(2000), origins: z.array(z.record(z.string(), z.unknown())).max(200) }).passthrough()
    .refine(state => Buffer.byteLength(JSON.stringify(state)) <= SAVED_LOGIN_MAX_BYTES, 'A saved login is at most 512 KB'),
  /** The earliest expiry among the login's cookies; none when they are all session cookies (§5.4: the site decides). */
  expiresAt: isoDate.optional(),
  savedAt: isoDate,
}).strict();
export type SavedLogin = z.infer<typeof savedLoginSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Sealing: the vault's own master key, its own data keys (`aeeis_vault_keys`).

export class VaultCipher {
  constructor(private readonly cipher: ContentCipher) {}
  /** The value is bound to the credential and its version: an old envelope cannot be put back under a newer record. */
  sealSecret(credential: Pick<Credential, 'tenantId' | 'id' | 'version'>, secret: CredentialSecret): Promise<string> {
    return this.cipher.seal({ aggregate: 'credential-secret', tenantId: credential.tenantId, id: `${credential.id}#${credential.version}` }, credentialSecretSchema.parse(secret));
  }
  async openSecret(credential: Pick<Credential, 'tenantId' | 'id' | 'version'>, sealed: string): Promise<CredentialSecret> {
    return credentialSecretSchema.parse(await this.cipher.open({ aggregate: 'credential-secret', tenantId: credential.tenantId, id: `${credential.id}#${credential.version}` }, sealed));
  }
  sealRecord(credential: Credential): Promise<string> {
    return this.cipher.seal({ aggregate: 'credential', tenantId: credential.tenantId, id: credential.id }, credentialSchema.parse(credential));
  }
  async openRecord(tenantId: string, id: string, sealed: string): Promise<Credential> {
    const record = credentialSchema.parse(await this.cipher.open({ aggregate: 'credential', tenantId, id }, sealed));
    if (record.tenantId !== tenantId || record.id !== id) throw new Error('A credential record does not match its row');
    return record;
  }
  /** A saved login is bound to the credential's version: a new password leaves no old login that still opens. */
  sealSession(credential: Pick<Credential, 'tenantId' | 'id' | 'version'>, session: SavedLogin): Promise<string> {
    return this.cipher.seal({ aggregate: 'credential-session', tenantId: credential.tenantId, id: `${credential.id}#${credential.version}` }, savedLoginSchema.parse(session));
  }
  async openSession(credential: Pick<Credential, 'tenantId' | 'id' | 'version'>, sealed: string): Promise<SavedLogin> {
    return savedLoginSchema.parse(await this.cipher.open({ aggregate: 'credential-session', tenantId: credential.tenantId, id: `${credential.id}#${credential.version}` }, sealed));
  }
  rewrap() { return this.cipher.rewrap(); }
}

export function vaultCipher(master: Buffer, store: ContentKeyStore = new InMemoryContentKeyStore(), previous: Buffer[] = []): VaultCipher {
  return new VaultCipher(new ContentCipher(master, store, previous));
}

// ---------------------------------------------------------------------------------------------------------------
// Storage

export interface CredentialChange {
  credential: Credential;
  /** A new value; the record's version must be one higher than before. */
  secret?: CredentialSecret;
  /**
   * Grants to revoke in the same write: all of them when origins change, the lasting ones when approval becomes
   * each_run, and those of Bots or groups the policy no longer names. `match` sees each live grant.
   */
  revoke?: { match: (grant: CredentialGrant) => boolean; reason: string };
  /** Saved logins to drop in the same write: the origins, the username or the password changed (§5: 改密码时登录态一起删). */
  dropSessions?: boolean;
}

/** `limited_first`: the first refusal in the window, decided under the credential's lock, so the owner is told exactly once. */
export type FillOutcome = 'ok' | 'limited' | 'limited_first' | 'gone';
export interface CredentialStore {
  init?(): Promise<void>;
  list(tenantId: string, ownerKind: Credential['ownerKind'], ownerId: string): Promise<Credential[]>;
  get(tenantId: string, id: string): Promise<Credential | undefined>;
  /** The value, opened at the moment of use. Undefined when the credential is gone. */
  secret(tenantId: string, id: string): Promise<{ credential: Credential; secret: CredentialSecret } | undefined>;
  /** Refuses when the owner already has CREDENTIALS_PER_OWNER. */
  insert(credential: Credential, secret: CredentialSecret, use: CredentialUse): Promise<void>;
  /** One change at a time per credential, across processes; `work` sees the current record. */
  update(tenantId: string, id: string, work: (current: Credential) => CredentialChange, use: (next: Credential) => CredentialUse): Promise<Credential>;
  /** Removes the credential, its saved logins and its grants. Uses stay: they are the record of what happened. */
  delete(tenantId: string, id: string, use: CredentialUse): Promise<boolean>;
  grants(tenantId: string, credentialId: string): Promise<CredentialGrant[]>;
  addGrant(grant: CredentialGrant, use: CredentialUse): Promise<void>;
  revokeGrant(tenantId: string, credentialId: string, grantId: string, at: string, reason: string, use: CredentialUse): Promise<boolean>;
  recordUse(use: CredentialUse): Promise<void>;
  /** Newest first. */
  uses(tenantId: string, credentialId: string, limit: number): Promise<CredentialUse[]>;
  /** Member removal (§7): up to `limit` of the person's own credentials, with their saved logins, grants and uses; then the uses of credentials they deleted earlier. 0 when done. */
  purgePerson(scope: PersonScope, limit: number): Promise<number>;
  /** The same for the credentials of groups that are being deleted (§7). */
  purgeRooms(tenantId: string, roomIds: readonly string[], limit: number): Promise<number>;
  /** The groups of the tenant that have any credential of their own. */
  roomsWithCredentials(tenantId: string): Promise<string[]>;
  /** The newest saved login that has not expired at `now`, opened; undefined when there is none. */
  loadSession(tenantId: string, id: string, now: string): Promise<SavedLogin | undefined>;
  /**
   * Keeps one saved login per origin, sealed under the credential's version. False, and nothing saved, when the
   * credential is gone or its value changed since `version` (the login was made with a password that is no longer it).
   */
  saveSession(tenantId: string, id: string, version: number, session: SavedLogin, use: CredentialUse): Promise<boolean>;
  /** Drops the credential's saved logins, e.g. when restoring one fell back to the login page. */
  dropSessions(tenantId: string, id: string): Promise<void>;
  /**
   * Records a password fill unless `limit` of them already happened since `since`, across all Runs (§5.2). Counted and
   * written under the credential's lock, so two Runs at once cannot both take the last one. `limited` records a
   * `fill_denied` instead; `gone` records nothing (the credential was deleted meanwhile).
   */
  recordFill(use: CredentialUse, limit: number, since: string, denied: CredentialUse): Promise<FillOutcome>;
  close?(): Promise<void>;
}

function revokeIn(grants: CredentialGrant[], match: (grant: CredentialGrant) => boolean, at: string, reason: string): CredentialGrant[] {
  return grants.map(grant => !grant.revokedAt && match(grant) ? { ...grant, revokedAt: at, revokedReason: reason } : grant);
}
function checkedChange(current: Credential, change: CredentialChange): Credential {
  const next = credentialSchema.parse(change.credential);
  if (next.id !== current.id || next.tenantId !== current.tenantId || next.ownerKind !== current.ownerKind || next.ownerId !== current.ownerId) throw new Error('A credential cannot move to another tenant or owner');
  if (change.secret ? next.version !== current.version + 1 : next.version !== current.version) throw new Error('A credential version changes exactly when its value does');
  return next;
}

/** Tests and the vault's own checks: the same sealing as PostgreSQL, rows kept in memory. */
export class InMemoryCredentialStore implements CredentialStore {
  private readonly rows = new Map<string, { record: string; secret: string; tenantId: string; ownerKind: string; ownerId: string }>();
  private grantRows: CredentialGrant[] = [];
  /** Each use with its credential's owner, as PostgreSQL keeps it: a removal finds uses of deleted credentials too. */
  private useRows: Array<{ use: CredentialUse; ownerKind: string; ownerId: string }> = [];
  /** Saved logins by credential, then origin: sealed, as at rest in PostgreSQL. */
  private readonly sessionRows = new Map<string, Map<string, { sealed: string; expiresAt?: string; savedAt: string }>>();
  private pushUse(use: CredentialUse, owner: { ownerKind: string; ownerId: string }): void { this.useRows.push({ use: credentialUseSchema.parse(use), ownerKind: owner.ownerKind, ownerId: owner.ownerId }); }
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly cipher: VaultCipher) {}
  private key(tenantId: string, id: string) { return `${tenantId}\u0000${id}`; }
  private serial<T>(work: () => Promise<T>): Promise<T> { const next = this.tail.then(work); this.tail = next.catch(() => undefined); return next; }
  /** What is at rest, for tests that look for plaintext. */
  dump(): string { return JSON.stringify([...this.rows.values()]); }
  async list(tenantId: string, ownerKind: Credential['ownerKind'], ownerId: string): Promise<Credential[]> {
    const rows = [...this.rows.entries()].filter(([, row]) => row.tenantId === tenantId && row.ownerKind === ownerKind && row.ownerId === ownerId);
    return (await Promise.all(rows.map(([key, row]) => this.cipher.openRecord(tenantId, key.split('\u0000')[1]!, row.record)))).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  async get(tenantId: string, id: string): Promise<Credential | undefined> {
    const row = this.rows.get(this.key(tenantId, id));
    return row ? this.cipher.openRecord(tenantId, id, row.record) : undefined;
  }
  async secret(tenantId: string, id: string) {
    const row = this.rows.get(this.key(tenantId, id));
    if (!row) return undefined;
    const credential = await this.cipher.openRecord(tenantId, id, row.record);
    return { credential, secret: await this.cipher.openSecret(credential, row.secret) };
  }
  insert(credential: Credential, secret: CredentialSecret, use: CredentialUse): Promise<void> {
    return this.serial(async () => {
      const parsed = credentialSchema.parse(credential);
      if ([...this.rows.values()].filter(row => row.tenantId === parsed.tenantId && row.ownerKind === parsed.ownerKind && row.ownerId === parsed.ownerId).length >= CREDENTIALS_PER_OWNER) throw new CredentialProblem(409, `最多存 ${CREDENTIALS_PER_OWNER} 条凭据`);
      if (this.rows.has(this.key(parsed.tenantId, parsed.id))) throw new CredentialProblem(409, '这条凭据已经存在');
      this.rows.set(this.key(parsed.tenantId, parsed.id), { record: await this.cipher.sealRecord(parsed), secret: await this.cipher.sealSecret(parsed, secret), tenantId: parsed.tenantId, ownerKind: parsed.ownerKind, ownerId: parsed.ownerId });
      this.pushUse(use, parsed);
    });
  }
  update(tenantId: string, id: string, work: (current: Credential) => CredentialChange, use: (next: Credential) => CredentialUse): Promise<Credential> {
    return this.serial(async () => {
      const row = this.rows.get(this.key(tenantId, id));
      if (!row) throw new CredentialProblem(404, '没有这条凭据');
      const current = await this.cipher.openRecord(tenantId, id, row.record);
      const change = work(current);
      const next = checkedChange(current, change);
      this.rows.set(this.key(tenantId, id), { ...row, record: await this.cipher.sealRecord(next), secret: change.secret ? await this.cipher.sealSecret(next, change.secret) : row.secret });
      if (change.dropSessions) this.sessionRows.delete(this.key(tenantId, id));
      if (change.revoke) {
        const at = next.updatedAt;
        this.grantRows = [...this.grantRows.filter(grant => !(grant.tenantId === tenantId && grant.credentialId === id)), ...revokeIn(this.grantRows.filter(grant => grant.tenantId === tenantId && grant.credentialId === id), change.revoke.match, at, change.revoke.reason)];
      }
      this.pushUse(use(next), next);
      return next;
    });
  }
  delete(tenantId: string, id: string, use: CredentialUse): Promise<boolean> {
    return this.serial(async () => {
      const row = this.rows.get(this.key(tenantId, id));
      if (!row) return false;
      this.rows.delete(this.key(tenantId, id));
      this.sessionRows.delete(this.key(tenantId, id));
      this.grantRows = this.grantRows.filter(grant => !(grant.tenantId === tenantId && grant.credentialId === id));
      this.pushUse(use, row);
      return true;
    });
  }
  async grants(tenantId: string, credentialId: string): Promise<CredentialGrant[]> {
    return structuredClone(this.grantRows.filter(grant => grant.tenantId === tenantId && grant.credentialId === credentialId));
  }
  addGrant(grant: CredentialGrant, use: CredentialUse): Promise<void> {
    return this.serial(async () => {
      const row = this.rows.get(this.key(grant.tenantId, grant.credentialId));
      if (!row) throw new CredentialProblem(404, '没有这条凭据');
      this.grantRows.push(credentialGrantSchema.parse(grant));
      this.pushUse(use, row);
    });
  }
  revokeGrant(tenantId: string, credentialId: string, grantId: string, at: string, reason: string, use: CredentialUse): Promise<boolean> {
    return this.serial(async () => {
      const grant = this.grantRows.find(item => item.tenantId === tenantId && item.credentialId === credentialId && item.id === grantId && !item.revokedAt);
      const row = this.rows.get(this.key(tenantId, credentialId));
      if (!grant || !row) return false;
      grant.revokedAt = at; grant.revokedReason = reason;
      this.pushUse(use, row);
      return true;
    });
  }
  recordUse(use: CredentialUse): Promise<void> {
    return this.serial(async () => { const row = this.rows.get(this.key(use.tenantId, use.credentialId)); if (row) this.pushUse(use, row); });
  }
  async uses(tenantId: string, credentialId: string, limit: number): Promise<CredentialUse[]> {
    return this.useRows.map(row => row.use).filter(use => use.tenantId === tenantId && use.credentialId === credentialId).reverse().slice(0, limit).map(use => ({ ...use }));
  }
  purgePerson(scope: PersonScope, limit: number): Promise<number> { return this.purge(scope.tenantId, 'user', [scope.owner], limit); }
  purgeRooms(tenantId: string, roomIds: readonly string[], limit: number): Promise<number> { return this.purge(tenantId, 'channel', roomIds, limit); }
  async roomsWithCredentials(tenantId: string): Promise<string[]> {
    return [...new Set([...this.rows.values()].filter(row => row.tenantId === tenantId && row.ownerKind === 'channel').map(row => row.ownerId))];
  }
  private purge(tenantId: string, ownerKind: Credential['ownerKind'], owners: readonly string[], limit: number): Promise<number> {
    return this.serial(async () => {
      const ids = [...this.rows.entries()].filter(([, row]) => row.tenantId === tenantId && row.ownerKind === ownerKind && owners.includes(row.ownerId))
        .slice(0, batchLimit(limit)).map(([key]) => key.split('\u0000')[1]!);
      if (ids.length) {
        for (const id of ids) { this.rows.delete(this.key(tenantId, id)); this.sessionRows.delete(this.key(tenantId, id)); }
        const gone = (item: { tenantId: string; credentialId: string }) => item.tenantId === tenantId && ids.includes(item.credentialId);
        this.grantRows = this.grantRows.filter(grant => !gone(grant));
        this.useRows = this.useRows.filter(row => !gone(row.use));
        return ids.length;
      }
      // No credential left: the uses of ones the owner deleted earlier.
      const orphaned = this.useRows.filter(row => row.use.tenantId === tenantId && row.ownerKind === ownerKind && owners.includes(row.ownerId)).slice(0, batchLimit(limit));
      this.useRows = this.useRows.filter(row => !orphaned.includes(row));
      return orphaned.length;
    });
  }
  async loadSession(tenantId: string, id: string, now: string): Promise<SavedLogin | undefined> {
    const row = this.rows.get(this.key(tenantId, id));
    const saved = [...(this.sessionRows.get(this.key(tenantId, id))?.values() ?? [])].filter(item => !item.expiresAt || item.expiresAt > now).sort((a, b) => b.savedAt.localeCompare(a.savedAt))[0];
    if (!row || !saved) return undefined;
    return this.cipher.openSession(await this.cipher.openRecord(tenantId, id, row.record), saved.sealed);
  }
  saveSession(tenantId: string, id: string, version: number, session: SavedLogin, use: CredentialUse): Promise<boolean> {
    return this.serial(async () => {
      const row = this.rows.get(this.key(tenantId, id));
      if (!row) return false;
      const credential = await this.cipher.openRecord(tenantId, id, row.record);
      if (credential.version !== version) return false;
      const parsed = savedLoginSchema.parse(session);
      const sessions = this.sessionRows.get(this.key(tenantId, id)) ?? new Map();
      sessions.set(parsed.origin, { sealed: await this.cipher.sealSession(credential, parsed), savedAt: parsed.savedAt, ...(parsed.expiresAt ? { expiresAt: parsed.expiresAt } : {}) });
      this.sessionRows.set(this.key(tenantId, id), sessions);
      this.pushUse(use, row);
      return true;
    });
  }
  dropSessions(tenantId: string, id: string): Promise<void> {
    return this.serial(async () => { this.sessionRows.delete(this.key(tenantId, id)); });
  }
  recordFill(use: CredentialUse, limit: number, since: string, denied: CredentialUse): Promise<FillOutcome> {
    return this.serial(async () => {
      const row = this.rows.get(this.key(use.tenantId, use.credentialId));
      if (!row) return 'gone' as const;
      const recent = this.useRows.filter(item => item.use.tenantId === use.tenantId && item.use.credentialId === use.credentialId && item.use.action === 'fill' && item.use.field === 'password' && item.use.at >= since).length;
      const allowed = recent < limit;
      const refusedBefore = !allowed && this.useRows.some(item => item.use.tenantId === use.tenantId && item.use.credentialId === use.credentialId && item.use.action === 'fill_denied' && item.use.reason === denied.reason && item.use.at >= since);
      this.pushUse(allowed ? use : denied, row);
      return allowed ? 'ok' as const : refusedBefore ? 'limited' as const : 'limited_first' as const;
    });
  }
  /** Tests: whether saved logins are at rest for a credential. */
  sessionCount(tenantId: string, id: string): number { return this.sessionRows.get(this.key(tenantId, id))?.size ?? 0; }
}

export const credentialTablesMigration = `${dataKeysMigration('aeeis_vault_keys')}
CREATE TABLE IF NOT EXISTS aeeis_credentials (
  tenant_id text NOT NULL, id text NOT NULL, owner_kind text NOT NULL CHECK (owner_kind IN ('user', 'channel')), owner_id text NOT NULL,
  status text NOT NULL, version integer NOT NULL CHECK (version > 0), record text NOT NULL, secret text NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS aeeis_credentials_owner_idx ON aeeis_credentials(tenant_id, owner_kind, owner_id);
CREATE TABLE IF NOT EXISTS aeeis_credential_sessions (
  tenant_id text NOT NULL, credential_id text NOT NULL, origin text NOT NULL, sealed_state text NOT NULL,
  created_at timestamptz NOT NULL, expires_at timestamptz,
  PRIMARY KEY (tenant_id, credential_id, origin)
);
CREATE TABLE IF NOT EXISTS aeeis_credential_grants (
  tenant_id text NOT NULL, id text NOT NULL, credential_id text NOT NULL, state jsonb NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS aeeis_credential_grants_credential_idx ON aeeis_credential_grants(tenant_id, credential_id);
CREATE TABLE IF NOT EXISTS aeeis_credential_uses (
  tenant_id text NOT NULL, id bigserial NOT NULL, credential_id text NOT NULL, at timestamptz NOT NULL, state jsonb NOT NULL,
  owner_kind text NOT NULL, owner_id text NOT NULL,
  PRIMARY KEY (tenant_id, id)
);
-- owner_kind/owner_id: the credential's owner on every use, so removing a member also finds the uses of credentials
-- they deleted earlier. No server had the vault on before these columns, so there is no upgrade step.
CREATE INDEX IF NOT EXISTS aeeis_credential_uses_credential_idx ON aeeis_credential_uses(tenant_id, credential_id, at DESC);
CREATE INDEX IF NOT EXISTS aeeis_credential_uses_owner_idx ON aeeis_credential_uses(tenant_id, owner_kind, owner_id);`;

type Queryable = pg.Pool | pg.PoolClient;
type CredentialOwner = Pick<Credential, 'ownerKind' | 'ownerId'>;
async function insertUse(client: Queryable, use: CredentialUse, owner: CredentialOwner): Promise<void> {
  const parsed = credentialUseSchema.parse(use);
  await client.query('INSERT INTO aeeis_credential_uses(tenant_id, credential_id, at, state, owner_kind, owner_id) VALUES($1,$2,$3,$4,$5,$6)', [parsed.tenantId, parsed.credentialId, parsed.at, parsed, owner.ownerKind, owner.ownerId]);
}
/** The lock `insert` counts an owner's credentials under; `purgePerson` takes it too, so a credential saved during a removal is not missed. */
const ownerLockKey = (owner: CredentialOwner) => `owner:${owner.ownerKind}:${owner.ownerId}`;

/**
 * The record (label, origins, policy, masked username) and the value are each sealed with the vault key. Only the
 * tenant, owner, status and version are in the clear. Grants and uses carry no secret and stay readable.
 */
export class PostgresCredentialStore implements CredentialStore {
  private readonly pool: pg.Pool;
  constructor(connectionString: string, private readonly cipher: VaultCipher) { this.pool = createPostgresPool(connectionString); }
  /** The vault's data keys live in the same database; the cipher needs a store before `init`. */
  static keyStore(connectionString: string): { keys: PostgresContentKeyStore; close(): Promise<void> } {
    const pool = createPostgresPool(connectionString, { max: 2 });
    return { keys: new PostgresContentKeyStore(pool, 'aeeis_vault_keys'), close: () => pool.end() };
  }
  async init(): Promise<void> {
    await withPostgresMigrationLock(this.pool, 'credential-vault', async client => { await client.query(credentialTablesMigration); });
  }
  private async transaction<T>(tenantId: string, id: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await postgresAdvisoryXactLock(client, 'aeeis:credential', `${tenantId}\u0000${id}`);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  async list(tenantId: string, ownerKind: Credential['ownerKind'], ownerId: string): Promise<Credential[]> {
    const result = await this.pool.query<{ id: string; record: string }>('SELECT id, record FROM aeeis_credentials WHERE tenant_id=$1 AND owner_kind=$2 AND owner_id=$3', [tenantId, ownerKind, ownerId]);
    return (await Promise.all(result.rows.map(row => this.cipher.openRecord(tenantId, row.id, row.record)))).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
  async get(tenantId: string, id: string): Promise<Credential | undefined> {
    const result = await this.pool.query<{ record: string }>('SELECT record FROM aeeis_credentials WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
    return result.rows[0] ? this.cipher.openRecord(tenantId, id, result.rows[0].record) : undefined;
  }
  async secret(tenantId: string, id: string) {
    const result = await this.pool.query<{ record: string; secret: string }>('SELECT record, secret FROM aeeis_credentials WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
    const row = result.rows[0];
    if (!row) return undefined;
    const credential = await this.cipher.openRecord(tenantId, id, row.record);
    return { credential, secret: await this.cipher.openSecret(credential, row.secret) };
  }
  async insert(credential: Credential, secret: CredentialSecret, use: CredentialUse): Promise<void> {
    const parsed = credentialSchema.parse(credential);
    const [record, sealed] = [await this.cipher.sealRecord(parsed), await this.cipher.sealSecret(parsed, secret)];
    // The per-owner limit is counted under the owner's lock.
    await this.transaction(parsed.tenantId, ownerLockKey(parsed), async client => {
      const count = await client.query<{ n: string }>('SELECT count(*) AS n FROM aeeis_credentials WHERE tenant_id=$1 AND owner_kind=$2 AND owner_id=$3', [parsed.tenantId, parsed.ownerKind, parsed.ownerId]);
      if (Number(count.rows[0]?.n ?? 0) >= CREDENTIALS_PER_OWNER) throw new CredentialProblem(409, `最多存 ${CREDENTIALS_PER_OWNER} 条凭据`);
      await client.query('INSERT INTO aeeis_credentials(tenant_id, id, owner_kind, owner_id, status, version, record, secret, updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [parsed.tenantId, parsed.id, parsed.ownerKind, parsed.ownerId, parsed.status, parsed.version, record, sealed, parsed.updatedAt]);
      await insertUse(client, use, parsed);
    });
  }
  async update(tenantId: string, id: string, work: (current: Credential) => CredentialChange, use: (next: Credential) => CredentialUse): Promise<Credential> {
    return this.transaction(tenantId, id, async client => {
      const found = await client.query<{ record: string; secret: string }>('SELECT record, secret FROM aeeis_credentials WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      if (!found.rows[0]) throw new CredentialProblem(404, '没有这条凭据');
      const current = await this.cipher.openRecord(tenantId, id, found.rows[0].record);
      const change = work(current);
      const next = checkedChange(current, change);
      const secret = change.secret ? await this.cipher.sealSecret(next, change.secret) : found.rows[0].secret;
      await client.query('UPDATE aeeis_credentials SET status=$3, version=$4, record=$5, secret=$6, updated_at=$7 WHERE tenant_id=$1 AND id=$2',
        [tenantId, id, next.status, next.version, await this.cipher.sealRecord(next), secret, next.updatedAt]);
      if (change.revoke) {
        const grants = await client.query<{ id: string; state: unknown }>('SELECT id, state FROM aeeis_credential_grants WHERE tenant_id=$1 AND credential_id=$2', [tenantId, id]);
        for (const grant of revokeIn(grants.rows.map(row => credentialGrantSchema.parse(row.state)), change.revoke.match, next.updatedAt, change.revoke.reason)) {
          await client.query('UPDATE aeeis_credential_grants SET state=$3 WHERE tenant_id=$1 AND id=$2', [tenantId, grant.id, grant]);
        }
      }
      if (change.dropSessions) await client.query('DELETE FROM aeeis_credential_sessions WHERE tenant_id=$1 AND credential_id=$2', [tenantId, id]);
      await insertUse(client, use(next), next);
      return next;
    });
  }
  async delete(tenantId: string, id: string, use: CredentialUse): Promise<boolean> {
    return this.transaction(tenantId, id, async client => {
      const removed = await client.query<{ owner_kind: Credential['ownerKind']; owner_id: string }>('DELETE FROM aeeis_credentials WHERE tenant_id=$1 AND id=$2 RETURNING owner_kind, owner_id', [tenantId, id]);
      const owner = removed.rows[0];
      if (!owner) return false;
      await client.query('DELETE FROM aeeis_credential_sessions WHERE tenant_id=$1 AND credential_id=$2', [tenantId, id]);
      await client.query('DELETE FROM aeeis_credential_grants WHERE tenant_id=$1 AND credential_id=$2', [tenantId, id]);
      await insertUse(client, use, { ownerKind: owner.owner_kind, ownerId: owner.owner_id });
      return true;
    });
  }
  /** The credential's owner, read under its lock; undefined when it is gone. */
  private async ownerOf(client: pg.PoolClient, tenantId: string, id: string): Promise<CredentialOwner | undefined> {
    const found = await client.query<{ owner_kind: Credential['ownerKind']; owner_id: string }>('SELECT owner_kind, owner_id FROM aeeis_credentials WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
    const row = found.rows[0];
    return row ? { ownerKind: row.owner_kind, ownerId: row.owner_id } : undefined;
  }
  async grants(tenantId: string, credentialId: string): Promise<CredentialGrant[]> {
    const result = await this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_credential_grants WHERE tenant_id=$1 AND credential_id=$2', [tenantId, credentialId]);
    return result.rows.map(row => credentialGrantSchema.parse(row.state));
  }
  async addGrant(grant: CredentialGrant, use: CredentialUse): Promise<void> {
    const parsed = credentialGrantSchema.parse(grant);
    await this.transaction(parsed.tenantId, parsed.credentialId, async client => {
      const owner = await this.ownerOf(client, parsed.tenantId, parsed.credentialId);
      if (!owner) throw new CredentialProblem(404, '没有这条凭据');
      await client.query('INSERT INTO aeeis_credential_grants(tenant_id, id, credential_id, state) VALUES($1,$2,$3,$4)', [parsed.tenantId, parsed.id, parsed.credentialId, parsed]);
      await insertUse(client, use, owner);
    });
  }
  async revokeGrant(tenantId: string, credentialId: string, grantId: string, at: string, reason: string, use: CredentialUse): Promise<boolean> {
    return this.transaction(tenantId, credentialId, async client => {
      const found = await client.query<{ state: unknown }>('SELECT state FROM aeeis_credential_grants WHERE tenant_id=$1 AND credential_id=$2 AND id=$3', [tenantId, credentialId, grantId]);
      const grant = found.rows[0] ? credentialGrantSchema.parse(found.rows[0].state) : undefined;
      const owner = await this.ownerOf(client, tenantId, credentialId);
      if (!grant || grant.revokedAt || !owner) return false;
      await client.query('UPDATE aeeis_credential_grants SET state=$3 WHERE tenant_id=$1 AND id=$2', [tenantId, grantId, { ...grant, revokedAt: at, revokedReason: reason }]);
      await insertUse(client, use, owner);
      return true;
    });
  }
  /** Under the credential's lock, and only while it exists: a use never outlives its credential's purge. */
  async recordUse(use: CredentialUse): Promise<void> {
    const parsed = credentialUseSchema.parse(use);
    await this.transaction(parsed.tenantId, parsed.credentialId, async client => {
      const owner = await this.ownerOf(client, parsed.tenantId, parsed.credentialId);
      if (owner) await insertUse(client, parsed, owner);
    });
  }
  async uses(tenantId: string, credentialId: string, limit: number): Promise<CredentialUse[]> {
    const result = await this.pool.query<{ state: unknown }>('SELECT state FROM aeeis_credential_uses WHERE tenant_id=$1 AND credential_id=$2 ORDER BY at DESC, id DESC LIMIT $3', [tenantId, credentialId, limit]);
    return result.rows.map(row => credentialUseSchema.parse(row.state));
  }
  async purgePerson(scope: PersonScope, limit: number): Promise<number> {
    if (!scope.tenantId || !scope.owner) throw new Error('A person purge needs both a tenant and a person');
    return this.purgeOwner(scope.tenantId, { ownerKind: 'user', ownerId: scope.owner }, limit);
  }
  async purgeRooms(tenantId: string, roomIds: readonly string[], limit: number): Promise<number> {
    if (!tenantId) throw new Error('A group purge needs a tenant');
    if (!roomIds.length) return 0;
    // Most groups have none: find the next one that does, uses of credentials deleted earlier included.
    const next = await this.pool.query<{ owner_id: string }>(`SELECT owner_id FROM aeeis_credentials WHERE tenant_id=$1 AND owner_kind='channel' AND owner_id = ANY($2::text[])
      UNION SELECT owner_id FROM aeeis_credential_uses WHERE tenant_id=$1 AND owner_kind='channel' AND owner_id = ANY($2::text[]) LIMIT 1`, [tenantId, roomIds]);
    return next.rows[0] ? this.purgeOwner(tenantId, { ownerKind: 'channel', ownerId: next.rows[0].owner_id }, limit) : 0;
  }
  async roomsWithCredentials(tenantId: string): Promise<string[]> {
    return (await this.pool.query<{ owner_id: string }>("SELECT DISTINCT owner_id FROM aeeis_credentials WHERE tenant_id=$1 AND owner_kind='channel'", [tenantId])).rows.map(row => row.owner_id);
  }
  private async purgeOwner(tenantId: string, owner: CredentialOwner, limit: number): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // The owner lock first, as `insert` takes it: a credential being saved now is either seen here or waits for this batch.
      await postgresAdvisoryXactLock(client, 'aeeis:credential', `${tenantId}\u0000${ownerLockKey(owner)}`);
      const found = await client.query<{ id: string }>('SELECT id FROM aeeis_credentials WHERE tenant_id=$1 AND owner_kind=$2 AND owner_id=$3 ORDER BY id LIMIT $4', [tenantId, owner.ownerKind, owner.ownerId, batchLimit(limit)]);
      // The same lock every other write to a credential takes, in id order: a grant or use being written now lands
      // before the delete (and goes with it) or finds the credential gone.
      for (const row of found.rows) await postgresAdvisoryXactLock(client, 'aeeis:credential', `${tenantId}\u0000${row.id}`);
      const ids = found.rows.map(row => row.id);
      if (ids.length) {
        for (const table of ['aeeis_credential_sessions', 'aeeis_credential_grants', 'aeeis_credential_uses']) {
          await client.query(`DELETE FROM ${table} WHERE tenant_id=$1 AND credential_id = ANY($2::text[])`, [tenantId, ids]);
        }
        await client.query('DELETE FROM aeeis_credentials WHERE tenant_id=$1 AND id = ANY($2::text[])', [tenantId, ids]);
        await client.query('COMMIT');
        return ids.length;
      }
      // No credential left: the uses of ones the owner deleted earlier, which no credential id leads to any more.
      const orphaned = await client.query(`DELETE FROM aeeis_credential_uses WHERE tenant_id=$1 AND id IN (
        SELECT id FROM aeeis_credential_uses WHERE tenant_id=$1 AND owner_kind=$2 AND owner_id=$3 LIMIT $4)`, [tenantId, owner.ownerKind, owner.ownerId, batchLimit(limit)]);
      await client.query('COMMIT');
      return orphaned.rowCount ?? 0;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  async loadSession(tenantId: string, id: string, now: string): Promise<SavedLogin | undefined> {
    const found = await this.pool.query<{ record: string; sealed_state: string }>(`SELECT c.record, s.sealed_state FROM aeeis_credential_sessions s
      JOIN aeeis_credentials c ON c.tenant_id = s.tenant_id AND c.id = s.credential_id
      WHERE s.tenant_id=$1 AND s.credential_id=$2 AND (s.expires_at IS NULL OR s.expires_at > $3) ORDER BY s.created_at DESC LIMIT 1`, [tenantId, id, now]);
    const row = found.rows[0];
    if (!row) return undefined;
    const credential = await this.cipher.openRecord(tenantId, id, row.record);
    // Sealed under an older version: made with a password that is no longer it. Never opened, whatever is left of it.
    return this.cipher.openSession(credential, row.sealed_state).catch(() => undefined);
  }
  async saveSession(tenantId: string, id: string, version: number, session: SavedLogin, use: CredentialUse): Promise<boolean> {
    const parsed = savedLoginSchema.parse(session);
    return this.transaction(tenantId, id, async client => {
      const found = await client.query<{ record: string; owner_kind: Credential['ownerKind']; owner_id: string }>('SELECT record, owner_kind, owner_id FROM aeeis_credentials WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      const row = found.rows[0];
      if (!row) return false;
      const credential = await this.cipher.openRecord(tenantId, id, row.record);
      if (credential.version !== version) return false;
      await client.query(`INSERT INTO aeeis_credential_sessions(tenant_id, credential_id, origin, sealed_state, created_at, expires_at) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT (tenant_id, credential_id, origin) DO UPDATE SET sealed_state=EXCLUDED.sealed_state, created_at=EXCLUDED.created_at, expires_at=EXCLUDED.expires_at`,
      [tenantId, id, parsed.origin, await this.cipher.sealSession(credential, parsed), parsed.savedAt, parsed.expiresAt ?? null]);
      await insertUse(client, use, { ownerKind: row.owner_kind, ownerId: row.owner_id });
      return true;
    });
  }
  async dropSessions(tenantId: string, id: string): Promise<void> {
    await this.transaction(tenantId, id, async client => { await client.query('DELETE FROM aeeis_credential_sessions WHERE tenant_id=$1 AND credential_id=$2', [tenantId, id]); });
  }
  async recordFill(use: CredentialUse, limit: number, since: string, denied: CredentialUse): Promise<FillOutcome> {
    const parsed = credentialUseSchema.parse(use);
    return this.transaction(parsed.tenantId, parsed.credentialId, async (client): Promise<FillOutcome> => {
      const owner = await this.ownerOf(client, parsed.tenantId, parsed.credentialId);
      if (!owner) return 'gone';
      const count = await client.query<{ n: string }>(`SELECT count(*) AS n FROM aeeis_credential_uses WHERE tenant_id=$1 AND credential_id=$2 AND at >= $3
        AND state->>'action' = 'fill' AND state->>'field' = 'password'`, [parsed.tenantId, parsed.credentialId, since]);
      const allowed = Number(count.rows[0]?.n ?? 0) < limit;
      const refusedBefore = !allowed && (await client.query(`SELECT 1 FROM aeeis_credential_uses WHERE tenant_id=$1 AND credential_id=$2 AND at >= $3
        AND state->>'action' = 'fill_denied' AND state->>'reason' = $4 LIMIT 1`, [parsed.tenantId, parsed.credentialId, since, denied.reason ?? ''])).rowCount! > 0;
      await insertUse(client, allowed ? parsed : denied, owner);
      return allowed ? 'ok' : refusedBefore ? 'limited' : 'limited_first';
    });
  }
  async close(): Promise<void> { await this.pool.end(); }
}

// ---------------------------------------------------------------------------------------------------------------
// The service: the signed-in person's own credentials (6a), and those of the groups they manage (§7.2, 6b).

export interface VaultScope { owner: string; tenantId: string }
/** What the settings page shows. Never the username or the value. */
export interface CredentialView {
  id: string; label: string; kind: Credential['kind']; apiKey?: ApiKeyUse; origins: string[]; auxiliaryHosts: string[]; status: CredentialStatus; policy: CredentialPolicy;
  usernameHint: string; hasTotp: boolean; createdAt: string; updatedAt: string; lastUsedAt?: string; rotateSuggested?: true;
  fillLimited?: { at: string; runId: string };
  createdBy: Credential['createdBy'];
  weakPassword?: true; suggestedOrigins?: string[]; unconfirmedAt?: string;
}
/** What `credentials.list` gives the model (§5.2). The masked username only in the owner's own private Runs. */
export interface RunCredentialView { id: string; label: string; kind?: Credential['kind']; origins: string[]; /** §7.2: the group's own, not the Bot owner's. */ group?: true; usernameHint?: string; hasTotp: boolean; /** API keys: whether more than GET and HEAD goes through. */ changes?: boolean; /** §6.2 */ git?: { host: string; repos: string[] }; passTypes?: string[] }

/** A plain host name for `auxiliaryHosts`: lower-case letters, digits, dots and hyphens; no port, no address. */
export const auxiliaryHostSchema = z.string().trim().toLowerCase().max(253)
  .regex(/^(?=.*[a-z])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/, '附属主机只写域名，比如 github.githubassets.com');

export const createCredentialSchema = z.object({
  label: z.string().trim().min(1, '起个名字，比如「GitHub 工作号」').max(LABEL_MAX).refine(noControl, '名字不能含控制字符'),
  origins: z.array(credentialOriginSchema).min(1, '至少写一个网站').max(20),
  username: z.string().max(400),
  password: z.string().max(SECRET_MAX_BYTES + 16),
  totp: z.string().max(200).optional(),
  auxiliaryHosts: z.array(auxiliaryHostSchema).max(20).optional(),
  policy: policyPatchSchema.optional(),
  /** The page asked 「首尾有空格，确定吗」 and the person said yes. */
  confirmEdgeSpaces: z.boolean().optional(),
}).strict();
export const updateCredentialSchema = z.object({
  label: createCredentialSchema.shape.label.optional(),
  origins: createCredentialSchema.shape.origins.optional(),
  username: z.string().max(400).optional(),
  password: z.string().max(SECRET_MAX_BYTES + 16).optional(),
  /** Null removes the two-step key. */
  totp: z.string().max(200).nullable().optional(),
  auxiliaryHosts: z.array(auxiliaryHostSchema).max(20).optional(),
  policy: policyPatchSchema.optional(),
  confirmEdgeSpaces: z.boolean().optional(),
}).strict();

/** Stage 6b (§6): an API key. `value` goes in and never comes back out. */
export const createApiKeySchema = z.object({
  kind: z.literal('api_key'),
  label: createCredentialSchema.shape.label,
  origin: credentialOriginSchema,
  value: z.string().max(SECRET_MAX_BYTES + 16),
  header: apiKeyUseSchema.shape.header.default('Authorization'),
  bearer: z.boolean().default(true),
  changes: z.boolean().default(false),
  git: gitInputSchema.optional(),
  passTypes: passTypesSchema.optional(),
  policy: policyPatchSchema.optional(),
}).strict();
export const updateApiKeySchema = z.object({
  label: createCredentialSchema.shape.label.optional(),
  origin: credentialOriginSchema.optional(),
  value: z.string().max(SECRET_MAX_BYTES + 16).optional(),
  header: apiKeyUseSchema.shape.header.optional(),
  bearer: z.boolean().optional(),
  changes: z.boolean().optional(),
  /** null: no longer for git. */
  git: gitInputSchema.nullable().optional(),
  passTypes: passTypesSchema.optional(),
  policy: policyPatchSchema.optional(),
}).strict();

/** The git settings to keep, with the defaults filled in. */
function gitSettings(origin: string, input: z.infer<typeof gitInputSchema> | null | undefined, before?: ApiKeyGit): ApiKeyGit | undefined {
  if (input === null) return undefined;
  if (input === undefined) return before ? { ...before, repos: [...before.repos] } : undefined;
  const host = input.host ?? before?.host ?? defaultGitHost(origin);
  const repos = [...new Map(input.repos.map(repo => [repo.toLowerCase(), repo])).values()];
  return { host, repos, username: input.username ?? (before && before.host === host ? before.username : defaultGitUsername(host)) };
}

export interface CredentialVaultDeps {
  /** The person's own live Bots; `policy.bots` may only name these. */
  ownedBotIds(scope: VaultScope): Promise<string[]>;
  now?: () => Date;
  /** Tells a credential's owner something they should know now, e.g. that the hourly login limit refused a fill (§5.2). */
  notifyOwner?(credential: Credential, message: string): Promise<void>;
  /**
   * §5.6: whether a Run has ended (or is gone). Lets the settings page show a sign-up as unconfirmed even when the
   * engine's own notice at the end of that Run was lost (a restart). Missing: only the engine's notice counts.
   */
  runEnded?(tenantId: string, runId: string): Promise<boolean>;
  /**
   * §7 (6b): the groups a person is an active member of and that are not archived. A personal credential works in a
   * group Run only while its owner is still in that group, checked at every use. Missing: no group can be named or used.
   */
  activeRooms?(tenantId: string, principalId: string): Promise<Array<{ id: string; title: string }>>;
  /**
   * §7.2 (6b): a group as it is now, read for its own credentials at every use and every change. Undefined when there is
   * no such group (a private chat is not one). Missing or failing: the group's credentials cannot be used or managed.
   */
  groupRoom?(tenantId: string, roomId: string): Promise<CredentialRoom | undefined>;
}
/** `people` leaves the owner out; `bots` are the owner's own live Bots that are in the group: the only ones that work there. */
export interface CredentialRoom { title: string; owner: string; active: boolean; people: Array<{ id: string; role: 'editor' | 'viewer' }>; bots: Array<{ id: string; name: string }> }
/** The 「频道凭据」 page (§7.2). Someone who may not manage gets names and sites only. */
export interface RoomCredentials {
  canManage: boolean; canApprove: boolean; archived: boolean; bots: Array<{ id: string; name: string }>;
  credentials: Array<CredentialView | Pick<CredentialView, 'id' | 'label' | 'kind' | 'origins' | 'status'>>;
}

// ---------------------------------------------------------------------------------------------------------------
// What the credential host gets (§5.1–5.4). Every call carries the Run, from a pass the API signed.

/** Password fills per credential per hour, across all Runs (§5.2). Restoring a saved login does not count. */
export const FILLS_PER_HOUR = 5;
const ONLY_OWNER_AUTO = '只有群主能设成「不问，直接用」';
const NOT_A_LOGIN = '这是 API Key，不是网站登录：在 shell 或 python 里用 keys';
export const FILL_LIMIT_REASON = '这个账号这一小时登录太多次';
/** What the login browser needs to know about a credential. Never the username or a value. */
export interface HostCredential { id: string; label: string; origins: string[]; auxiliaryHosts: string[]; blockedPaths: string[]; hasTotp: boolean; version: number }
export type UseRefusal = { ok: false; needsApproval: boolean; reason: string; limited?: true };
/** `redact`: the values this Run must hide from now on (§8), with the label the placeholder shows. Restoring alone fetches them too. */
/** `signingUp`: the account was made by this Run and its sign-up is not recognised yet (§5.6), so the browser goes on looking. */
export type HostOpen = { ok: true; credential: HostCredential; session?: SavedLogin; redact: Array<{ label: string; value: string }>; signingUp?: true } | UseRefusal;
export type HostFill = { ok: true; value: string } | UseRefusal;
/** One request through the relay (§6), as the credential host asks for it. */
export const keyRequestSchema = z.object({ method: z.enum(METHODS), path: z.string().min(1).max(8000), git: z.boolean().optional() }).strict();
/**
 * `target` is the path to send: the one that was checked. `redact`: what to hide in the answer. `pass`: answer types
 * passed on as they are (§6.2), `git` for a git request.
 */
export type HostKeyUse = { ok: true; label: string; origin: string; target: string; header: { name: string; value: string }; redact: string[]; pass: string[] } | UseRefusal;
/** What the login browser may report about a credential it has open (§5.3, §5.4, §8). */
export const hostReportSchema = z.object({
  action: z.enum(['use_denied', 'fill_denied', 'path_denied', 'leak_redacted', 'secret_pattern_redacted']),
  reason: z.string().min(1).max(300),
  origin: z.string().max(300).optional(),
  field: credentialFieldSchema.optional(),
}).strict();
export type HostReport = z.infer<typeof hostReportSchema>;

function base32Bytes(seed: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const char of seed) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
/** RFC 6238 with the usual settings (SHA-1, 30 seconds, 6 digits). Computed here, so the seed never leaves the API. */
export function totpCode(seed: string, atMs: number, step = 30, digits = 6): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 1000 / step)));
  const mac = createHmac('sha1', base32Bytes(seed)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const number = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(number).padStart(digits, '0');
}

// ---------------------------------------------------------------------------------------------------------------
// A Bot signing up on a site (§5.6)

/** Accounts one Run may sign up for. */
export const SIGN_UPS_PER_RUN = 3;
/** How long a sign-up nobody confirmed is kept for the owner to decide (§3). */
export const UNCONFIRMED_KEEP_DAYS = 30;
export const SIGN_UP_PASSWORD = { default: 20, min: 16, max: 64 } as const;
/** No quotes, backslashes or spaces: characters every site takes and no form or shell mangles. */
const PASSWORD_SYMBOLS = '!#$%&*+-=?@^_~';
const PASSWORD_SETS = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789'];

/**
 * What the model may ask of the password (§5.6). It can only make it stronger, or fit a site that says it takes no
 * more than `maxLength`: never below 16 otherwise, never below 8 (what the redaction table can hide, §8).
 */
export const signUpRulesSchema = z.object({
  length: z.number().int().min(1).max(128).optional(),
  symbols: z.boolean().optional(),
  /** The site's own limit, when it says one. */
  maxLength: z.number().int().min(1).max(128).optional(),
}).strict();
export type SignUpRules = z.infer<typeof signUpRulesSchema>;

/** A password from the operating system's random source, with letters, digits and (unless told not to) symbols. */
export function generatePassword(rules: SignUpRules = {}, pick: (below: number) => number = randomInt): { password: string; weak: boolean } {
  let length = Math.min(Math.max(rules.length ?? SIGN_UP_PASSWORD.default, SIGN_UP_PASSWORD.min), SIGN_UP_PASSWORD.max);
  if (rules.maxLength !== undefined && rules.maxLength < length) length = Math.max(rules.maxLength, SECRET_MIN_CHARS);
  const sets = rules.symbols === false ? PASSWORD_SETS : [...PASSWORD_SETS, PASSWORD_SYMBOLS];
  const all = sets.join('');
  // One of each kind, the rest from all of them, then shuffled so the kinds are not always in front.
  const chars = [...sets.map(set => set[pick(set.length)]!), ...Array.from({ length: length - sets.length }, () => all[pick(all.length)]!)];
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const other = pick(index + 1);
    [chars[index], chars[other]] = [chars[other]!, chars[index]!];
  }
  return { password: chars.join(''), weak: length < SIGN_UP_PASSWORD.min };
}

/** The registrable domain (eTLD+1), counting private suffixes such as github.io as public: `a.github.io` and `b.github.io` are two sites. */
export function registrableDomain(url: string): string | undefined {
  try { return getDomain(new URL(url).hostname, { allowPrivateDomains: true }) ?? undefined; } catch { return undefined; }
}
export const sameSite = (a: string, b: string): boolean => { const left = registrableDomain(a); return Boolean(left) && left === registrableDomain(b); };

export const signUpSchema = z.object({
  label: z.string().trim().min(1).max(LABEL_MAX).refine(noControl),
  username: z.string().max(400),
  /** The sign-up page, as the login browser sees it when it reaches `new_credential`. */
  origin: z.string().max(2000),
  /** The page the call opened: the site the owner's card named. The account must be on that registrable domain. */
  asked: z.string().max(2000).optional(),
  rules: signUpRulesSchema.optional(),
}).strict();
export const signedUpSchema = z.object({
  /** The page on which the login was recognised. */
  origin: z.string().max(2000),
  /** Hosts the pages loaded from during the sign-up: the ones that become auxiliary hosts. */
  hosts: z.array(z.string().max(253)).max(200).default([]),
}).strict();
/** What a Run's sign-up gets back. `weakPassword`: tell the model (and the card) the site forced a short one. */
export type HostSignUp = { ok: true; credential: HostCredential; redact: Array<{ label: string; value: string }>; weakPassword?: true } | UseRefusal;

const originOf = (url: string): string | undefined => { try { const parsed = new URL(url); return parsed.origin === 'null' ? undefined : parsed.origin; } catch { return undefined; } };
/** The Run's Bot's owner, or its group, owns this credential: the only ones a Run may report about. */
const reportable = (credential: Credential, run: RunUseContext) => credential.tenantId === run.tenantId && (credential.ownerKind === 'user' ? credential.ownerId === run.botOwner : credential.ownerId === run.roomId);
/** Whose a sign-up by this Run is (§5.6, §7.3): the group's in a group Run, otherwise the Bot's owner's. */
const signUpOwner = (run: Pick<RunUseContext, 'botOwner' | 'roomId'>): Pick<Credential, 'ownerKind' | 'ownerId'> =>
  run.roomId ? { ownerKind: 'channel', ownerId: run.roomId } : { ownerKind: 'user', ownerId: run.botOwner };

/** The stored policy with a patch applied, duplicates dropped. */
export type PolicyPatch = { [K in keyof CredentialPolicy]?: CredentialPolicy[K] | undefined };
export function mergePolicy(base: CredentialPolicy, patch: PolicyPatch | undefined): CredentialPolicy {
  const given = Object.fromEntries(Object.entries(patch ?? {}).filter(([, value]) => value !== undefined));
  const policy = credentialPolicySchema.parse({ ...base, ...given });
  return { ...policy, bots: [...new Set(policy.bots)], rooms: [...new Set(policy.rooms)], blockedPaths: [...new Set(policy.blockedPaths.map(item => item.trim()))] };
}

/**
 * Which permissions a change takes away (§3, §7). A permission was given for the origins, approval, Bots and groups as
 * they were; one that no longer fits is revoked, so putting a Bot or group back later asks again.
 */
export function revocation(before: Credential, after: Credential, originsChanged: boolean): CredentialChange['revoke'] {
  if (originsChanged) return { match: () => true, reason: '网站改了' };
  const reasons: string[] = [];
  const toEachRun = after.policy.approval === 'each_run' && before.policy.approval !== 'each_run';
  if (toEachRun) reasons.push('改成每个 Run 都问');
  const botGone = (grant: CredentialGrant) => after.policy.bots.length > 0 && !after.policy.bots.includes(grant.botId);
  // A personal credential's group permission goes with the group; a channel credential's room is its owner.
  const roomGone = (grant: CredentialGrant) => after.ownerKind === 'user' && grant.roomId !== null && !after.policy.rooms.includes(grant.roomId);
  const match = (grant: CredentialGrant) => (toEachRun && grant.scope === 'lasting') || botGone(grant) || roomGone(grant);
  if (before.policy.bots.join() !== after.policy.bots.join()) reasons.push('能用的 Bot 改了');
  if (before.policy.rooms.join() !== after.policy.rooms.join()) reasons.push('能用的群改了');
  return reasons.length ? { match, reason: reasons.join('；') } : undefined;
}

/** §7.2: whether a group credential can now do or reach something it could not when it was allowed. Bots and asking are looked at apart. */
export function reachesMore(before: Credential, after: Credential): boolean {
  const added = (old: readonly string[] = [], next: readonly string[] = []) => next.some(item => !old.includes(item));
  const lower = (items: readonly string[] = []) => items.map(item => item.toLowerCase());
  const [was, is] = [before.apiKey, after.apiKey];
  return added(before.origins, after.origins) || added(before.auxiliaryHosts, after.auxiliaryHosts) || added(after.policy.blockedPaths, before.policy.blockedPaths)
    || Boolean(is && ((is.changes && !was?.changes) || added(was?.passTypes, is.passTypes)
      || (is.git && (is.git.host !== was?.git?.host || added(lower(was?.git?.repos), lower(is.git.repos))))));
}
const moreBots = (before: CredentialPolicy, after: CredentialPolicy) => before.bots.length > 0 && (!after.bots.length || after.bots.some(bot => !before.bots.includes(bot)));

export const newCredentialId = () => `cred_${randomBytes(16).toString('hex')}`;
export const newGrantId = () => `cgr_${randomBytes(16).toString('hex')}`;

export class CredentialVault {
  constructor(private readonly store: CredentialStore, private readonly deps: CredentialVaultDeps) {}
  private now(): string { return (this.deps.now?.() ?? new Date()).toISOString(); }

  static view(credential: Credential): CredentialView {
    return {
      id: credential.id, label: credential.label, kind: credential.kind, ...(credential.apiKey ? { apiKey: { ...credential.apiKey } } : {}), origins: [...credential.origins], auxiliaryHosts: [...(credential.auxiliaryHosts ?? [])], status: credential.status,
      policy: structuredClone(credential.policy), usernameHint: credential.usernameHint, hasTotp: credential.hasTotp,
      ...(credential.weakPassword ? { weakPassword: true as const } : {}), ...(credential.suggestedOrigins?.length ? { suggestedOrigins: [...credential.suggestedOrigins] } : {}),
      ...(credential.unconfirmedAt ? { unconfirmedAt: credential.unconfirmedAt } : {}),
      createdAt: credential.createdAt, updatedAt: credential.updatedAt, createdBy: credential.createdBy,
      ...(credential.lastUsedAt ? { lastUsedAt: credential.lastUsedAt } : {}), ...(credential.rotateSuggested ? { rotateSuggested: true as const } : {}),
      ...(credential.fillLimited ? { fillLimited: { ...credential.fillLimited } } : {}),
    };
  }

  /** §7 (6b): the groups the person is in now, which a personal credential may name in `policy.rooms`. */
  async rooms(scope: VaultScope): Promise<Array<{ id: string; title: string }>> {
    const rooms = await this.deps.activeRooms?.(scope.tenantId, scope.owner);
    if (!rooms) throw new CredentialProblem(503, '现在查不到你在哪些群里，稍后再试');
    return rooms.map(room => ({ id: room.id, title: room.title }));
  }

  /** What the login browser is told about a credential (never the username or a value). */
  private static hostView(credential: Credential): HostCredential {
    return { id: credential.id, label: credential.label, origins: [...credential.origins], auxiliaryHosts: [...(credential.auxiliaryHosts ?? [])], blockedPaths: [...credential.policy.blockedPaths], hasTotp: credential.hasTotp, version: credential.version };
  }

  private async mine(scope: VaultScope, id: string): Promise<Credential> {
    if (!credentialIdSchema.safeParse(id).success) throw new CredentialProblem(404, '没有这条凭据');
    const credential = await this.store.get(scope.tenantId, id);
    // Someone else's credential reads as missing: its existence is not theirs to learn.
    if (!credential || credential.ownerKind !== 'user' || credential.ownerId !== scope.owner) throw new CredentialProblem(404, '没有这条凭据');
    return credential;
  }

  /** A group as it is now; undefined when there is none. A group that cannot be read right now is an error, never a yes. */
  private async group(tenantId: string, roomId: string): Promise<CredentialRoom | undefined> {
    const read = this.deps.groupRoom;
    if (!read) throw new CredentialProblem(503, '现在查不到这个群，稍后再试');
    return read(tenantId, roomId).catch(() => { throw new CredentialProblem(503, '现在查不到这个群，稍后再试'); });
  }
  private static role(room: CredentialRoom | undefined, person: string): 'owner' | 'editor' | 'viewer' | undefined {
    return room?.owner === person ? 'owner' : room?.people.find(item => item.id === person)?.role;
  }
  /** §7.2: the group, for someone who may manage its credentials. Not in it: it reads as missing. `change`: not while it is archived. */
  private async managedRoom(scope: VaultScope, roomId: string, missing: string, change: boolean): Promise<CredentialRoom> {
    const room = await this.group(scope.tenantId, roomId);
    const role = CredentialVault.role(room, scope.owner);
    if (!room || !role) throw new CredentialProblem(404, missing);
    if (role === 'viewer') throw new CredentialProblem(403, '只有群主和编辑能管频道凭据');
    if (change && !room.active) throw new CredentialProblem(409, '这个群归档了，先恢复才能加或改频道凭据');
    return room;
  }
  /** A credential this person may manage: their own, or one of a group they own or edit (then with the group). */
  private async managed(scope: VaultScope, id: string, change = false): Promise<{ credential: Credential; room?: CredentialRoom }> {
    const credential = credentialIdSchema.safeParse(id).success ? await this.store.get(scope.tenantId, id) : undefined;
    if (credential?.ownerKind !== 'channel') return { credential: await this.mine(scope, id) };
    return { credential, room: await this.managedRoom(scope, credential.ownerId, '没有这条凭据', change) };
  }
  /** The same record as was checked: an id never moves to another owner, so this only says so once more under the lock. */
  private static same(credential: Credential, checked: Credential): void {
    if (credential.ownerKind !== checked.ownerKind || credential.ownerId !== checked.ownerId) throw new CredentialProblem(404, '没有这条凭据');
  }

  /**
   * §7.2: what a change to a group's credential does beyond the change. Editors manage these, but only the owner lets
   * Bots use them, so a change that reaches more takes every permission away, and an editor can neither set 「不问」
   * nor widen a credential that has it: it goes back to asking.
   */
  private static roomChange(before: Credential, after: Credential, isOwner: boolean): { credential: Credential; revoke?: NonNullable<CredentialChange['revoke']> } {
    const more = reachesMore(before, after);
    let credential = after;
    if (!isOwner && after.policy.approval === 'auto') {
      if (before.policy.approval !== 'auto') throw new CredentialProblem(403, ONLY_OWNER_AUTO);
      if (more || moreBots(before.policy, after.policy)) credential = { ...after, policy: { ...after.policy, approval: 'first_use' } };
    }
    return { credential, ...(more ? { revoke: { match: () => true, reason: '能做的事变多了' } } : {}) };
  }

  private async checkedPolicy(scope: VaultScope, base: CredentialPolicy, patch: PolicyPatch | undefined, room?: CredentialRoom): Promise<CredentialPolicy> {
    if (room) {
      if (patch?.rooms?.length) throw new CredentialProblem(400, '频道凭据只在它自己的群里用，不能再写别的群');
      const known = new Set([...base.bots, ...room.bots.map(bot => bot.id)]);
      if (patch?.bots?.some(bot => !known.has(bot))) throw new CredentialProblem(400, '只能选这个群里群主的 Bot');
      return mergePolicy(base, patch);
    }
    if (patch?.bots?.length) {
      const own = new Set(await this.deps.ownedBotIds(scope));
      if (patch.bots.some(bot => !own.has(bot))) throw new CredentialProblem(400, '只能选你自己的 Bot');
    }
    // §7 (6b): only groups the owner is in now. One they have since left may stay on the list (it simply does not work).
    if (patch?.rooms?.length) {
      const before = new Set(base.rooms);
      const rooms = await this.deps.activeRooms?.(scope.tenantId, scope.owner);
      if (!rooms) throw new CredentialProblem(503, '现在查不到你在哪些群里，稍后再试');
      const mine = new Set(rooms.map(room => room.id));
      if (patch.rooms.some(room => !mine.has(room) && !before.has(room))) throw new CredentialProblem(400, '只能选你现在在的群');
    }
    return mergePolicy(base, patch);
  }

  private static password(raw: string, confirmEdgeSpaces: boolean | undefined): string {
    const { value, edgeSpaces } = normalizeSecret(raw);
    if (edgeSpaces && !confirmEdgeSpaces) throw new CredentialProblem(400, '密码首尾有空格，确定吗？确定的话再存一次', 'edge_spaces');
    return value;
  }

  async list(scope: VaultScope): Promise<CredentialView[]> {
    const settled: Credential[] = [];
    for (const credential of await this.store.list(scope.tenantId, 'user', scope.owner)) {
      const current = await this.settleSignUp(credential);
      if (current) settled.push(current);
    }
    return settled.map(CredentialVault.view);
  }

  /**
   * §5.6: a sign-up whose Run ended becomes unconfirmed; one nobody kept for 30 days is deleted. Undefined when it was
   * deleted here.
   */
  private async settleSignUp(credential: Credential): Promise<Credential | undefined> {
    let current = credential;
    if (current.status === 'signing_up' && current.createdBy.kind === 'bot' && this.deps.runEnded
      && await this.deps.runEnded(current.tenantId, current.createdBy.runId).catch(() => false)) {
      current = await this.unconfirm(current) ?? current;
    }
    if (current.status === 'unconfirmed' && current.unconfirmedAt
      && Date.parse(this.now()) - Date.parse(current.unconfirmedAt) > UNCONFIRMED_KEEP_DAYS * 24 * 60 * 60_000) {
      await this.store.delete(current.tenantId, current.id, { tenantId: current.tenantId, credentialId: current.id, action: 'delete', actor: 'aeeis', outcome: 'ok', reason: `${UNCONFIRMED_KEEP_DAYS} 天没人决定留不留`, at: this.now() });
      return undefined;
    }
    return current;
  }

  private async unconfirm(credential: Credential): Promise<Credential | undefined> {
    const at = this.now();
    const actor = credential.createdBy.kind === 'bot' ? `bot:${credential.createdBy.botId}` : 'aeeis';
    try {
      return await this.store.update(credential.tenantId, credential.id, current => current.status !== 'signing_up' ? { credential: current } : {
        credential: { ...current, status: 'unconfirmed', unconfirmedAt: at, updatedAt: at },
        // Whatever it signed in to stays with the Run that is gone: a kept account signs in again.
        dropSessions: true,
      }, () => ({ tenantId: credential.tenantId, credentialId: credential.id, action: 'update', actor, outcome: 'ok', reason: 'Run 结束了，没认出注册成功', at }));
    } catch (error) {
      if (error instanceof CredentialProblem && error.status === 404) return undefined;
      throw error;
    }
  }

  /** §5.6: the Run ended. What it was still signing up for waits for the owner, and nobody may use it meanwhile. */
  async endSignUps(run: Pick<RunUseContext, 'tenantId' | 'runId' | 'botOwner' | 'roomId'>): Promise<number> {
    const owner = signUpOwner(run);
    const open = (await this.store.list(run.tenantId, owner.ownerKind, owner.ownerId))
      .filter(credential => credential.status === 'signing_up' && credential.createdBy.kind === 'bot' && credential.createdBy.runId === run.runId);
    for (const credential of open) await this.unconfirm(credential);
    return open.length;
  }

  /**
   * 「留下」 on a sign-up nobody confirmed: it becomes usable, and the Bot that made it may use it without asking (§5.3).
   * A group's (§7.3): its owner and editors decide, but only the owner's yes lets the Bot use it, and only a Bot that is
   * still the owner's and in the group. Otherwise the first use asks the owner.
   */
  async keep(scope: VaultScope, id: string): Promise<CredentialView> {
    const { credential, room } = await this.managed(scope, id, true);
    if (credential.status !== 'unconfirmed') throw new CredentialProblem(409, '只有没确认注册成功的凭据要决定留不留');
    const at = this.now();
    const next = await this.store.update(scope.tenantId, id, current => {
      if (current.status !== 'unconfirmed') throw new CredentialProblem(409, '这条凭据刚被改过，刷新后再试');
      const { unconfirmedAt: _unconfirmedAt, ...rest } = current;
      return { credential: { ...rest, status: 'active', updatedAt: at } };
    }, () => ({ tenantId: scope.tenantId, credentialId: id, action: 'keep', actor: scope.owner, outcome: 'ok', at }));
    const botId = next.createdBy.kind === 'bot' ? next.createdBy.botId : undefined;
    if (botId && (!room || (room.owner === scope.owner && room.bots.some(bot => bot.id === botId)))) {
      await this.store.addGrant({ id: newGrantId(), tenantId: scope.tenantId, credentialId: id, botId, roomId: room ? next.ownerId : null, scope: 'lasting', grantedBy: scope.owner, grantedAt: at },
        { tenantId: scope.tenantId, credentialId: id, action: 'grant', actor: scope.owner, botId, outcome: 'ok', at });
    }
    return CredentialVault.view(next);
  }

  /**
   * 「加上」 for a site a sign-up ended on (§5.6). Not a change of sites in the sense of §7: the owner says yes to the
   * site and to the account as it is, so the Bot's permission stays. For a group's account only the group's owner may:
   * the password goes to one more site without being typed again (§7.2 asks an editor for it).
   */
  async addSuggestedOrigin(scope: VaultScope, id: string, input: unknown): Promise<CredentialView> {
    const { origin } = z.object({ origin: z.string().max(300) }).strict().parse(input);
    const { room } = await this.managed(scope, id, true);
    if (room && room.owner !== scope.owner) throw new CredentialProblem(403, '注册时到过的网站只有群主能加上');
    const at = this.now();
    const next = await this.store.update(scope.tenantId, id, current => {
      if (!current.suggestedOrigins?.includes(origin)) throw new CredentialProblem(404, '这个网站不在待加的名单里');
      if (current.origins.length >= 20) throw new CredentialProblem(409, '一条凭据最多 20 个网站');
      const rest = current.suggestedOrigins.filter(item => item !== origin);
      const updated: Credential = { ...current, origins: [...current.origins, origin], updatedAt: at };
      if (rest.length) updated.suggestedOrigins = rest; else delete updated.suggestedOrigins;
      return { credential: updated };
    }, () => ({ tenantId: scope.tenantId, credentialId: id, action: 'update', actor: scope.owner, outcome: 'ok', origin, reason: '加上了注册时到过的网站', at }));
    return CredentialVault.view(next);
  }

  /** §7.2: the group's credentials, for anyone in it. Values never; usernames, policy and use only for those who manage them. */
  async listRoom(scope: VaultScope, roomId: string): Promise<RoomCredentials> {
    const room = await this.group(scope.tenantId, roomId);
    const role = CredentialVault.role(room, scope.owner);
    if (!room || !role) throw new CredentialProblem(404, '没有这个群');
    const credentials = (await this.settledInRoom(scope.tenantId, roomId)).map(CredentialVault.view);
    const canManage = role !== 'viewer';
    return {
      canManage, canApprove: role === 'owner', archived: !room.active, bots: canManage ? room.bots : [],
      credentials: canManage ? credentials : credentials.map(({ id, label, kind, origins, status }) => ({ id, label, kind, origins, status })),
    };
  }

  /** §7.2: adds a credential that belongs to the group. Only its owner may start it as 「不问」. */
  async createInRoom(scope: VaultScope, roomId: string, input: unknown): Promise<CredentialView> {
    const room = await this.managedRoom(scope, roomId, '没有这个群', true);
    return this.createFor(scope, input, { id: roomId, room });
  }

  /** A group's credentials, with the sign-ups of ended Runs settled as a person's own are (§5.6). */
  private async settledInRoom(tenantId: string, roomId: string): Promise<Credential[]> {
    const settled: Credential[] = [];
    for (const credential of await this.store.list(tenantId, 'channel', roomId)) {
      const current = await this.settleSignUp(credential);
      if (current) settled.push(current);
    }
    return settled;
  }

  /** §7.2: every credential of the groups this person manages: what needs attention is told to them as to a credential's owner (§5.2, §5.6). */
  async managedInRooms(scope: VaultScope): Promise<Array<{ credential: CredentialView; roomId: string; isOwner: boolean; archived: boolean }>> {
    const found: Array<{ credential: CredentialView; roomId: string; isOwner: boolean; archived: boolean }> = [];
    for (const roomId of await this.store.roomsWithCredentials(scope.tenantId)) {
      const room = await this.group(scope.tenantId, roomId);
      const role = CredentialVault.role(room, scope.owner);
      if (!room || (role !== 'owner' && role !== 'editor')) continue;
      for (const credential of await this.settledInRoom(scope.tenantId, roomId)) found.push({ credential: CredentialVault.view(credential), roomId, isOwner: role === 'owner', archived: !room.active });
    }
    return found;
  }

  /**
   * §7: a Bot was taken out of a group, so what it was allowed there ends: the group's credentials and its owner's own
   * ones used there. Putting it back asks again. Returns how many permissions went.
   */
  async botLeft(tenantId: string, roomId: string, botId: string, actor: string): Promise<number> {
    const owner = (await this.group(tenantId, roomId))?.owner;
    const credentials = [...await this.store.list(tenantId, 'channel', roomId), ...(owner ? await this.store.list(tenantId, 'user', owner) : [])];
    let revoked = 0;
    for (const credential of credentials) for (const grant of await this.store.grants(tenantId, credential.id)) {
      if (grant.revokedAt || grant.botId !== botId || grant.roomId !== roomId) continue;
      const at = this.now();
      if (await this.store.revokeGrant(tenantId, credential.id, grant.id, at, 'Bot 被移出了这个群', { tenantId, credentialId: credential.id, action: 'revoke', actor, outcome: 'ok', reason: 'Bot 被移出了这个群', at, botId })) revoked++;
    }
    return revoked;
  }

  private static ownerFields(scope: VaultScope, target: { id: string } | undefined): Pick<Credential, 'ownerKind' | 'ownerId'> {
    return target ? { ownerKind: 'channel', ownerId: target.id } : { ownerKind: 'user', ownerId: scope.owner };
  }

  private async createApiKey(scope: VaultScope, input: unknown, target: { id: string; room: CredentialRoom } | undefined): Promise<CredentialView> {
    const body = createApiKeySchema.parse(input);
    const value = normalizeApiKey(body.value, body.bearer);
    const at = this.now();
    const git = gitSettings(body.origin, body.git);
    const credential: Credential = {
      schemaVersion: 1, id: newCredentialId(), tenantId: scope.tenantId, ...CredentialVault.ownerFields(scope, target),
      label: body.label, kind: 'api_key', apiKey: { header: body.header, bearer: body.bearer, changes: body.changes, ...(git ? { git } : {}), ...(body.passTypes?.length ? { passTypes: body.passTypes } : {}) }, origins: [body.origin], source: 'builtin',
      policy: await this.checkedPolicy(scope, credentialPolicySchema.parse({ blockedPaths: [...DEFAULT_API_BLOCKED_PATHS] }), body.policy, target?.room),
      status: 'active', version: 1, usernameHint: '', hasTotp: false,
      createdBy: { kind: 'person', id: scope.owner }, createdAt: at, updatedAt: at,
    };
    await this.store.insert(credential, { kind: 'api_key', value }, { tenantId: scope.tenantId, credentialId: credential.id, action: 'create', actor: scope.owner, outcome: 'ok', at });
    return CredentialVault.view(credential);
  }

  private async updateApiKey(scope: VaultScope, checked: Credential, room: CredentialRoom | undefined, input: unknown): Promise<CredentialView> {
    const id = checked.id;
    const body = updateApiKeySchema.parse(input);
    await this.checkedPolicy(scope, checked.policy, { bots: body.policy?.bots, rooms: body.policy?.rooms }, room);
    const at = this.now();
    const next = await this.store.update(scope.tenantId, id, credential => {
      CredentialVault.same(credential, checked);
      if (!credential.apiKey) throw new CredentialProblem(404, '没有这条凭据');
      if (credential.status === 'frozen') throw new CredentialProblem(409, '这条凭据已冻结，不能改');
      const origin = body.origin ?? credential.origins[0]!;
      const git = gitSettings(origin, body.git, credential.apiKey.git);
      const passTypes = body.passTypes ?? credential.apiKey.passTypes ?? [];
      const apiKey: ApiKeyUse = { header: body.header ?? credential.apiKey.header, bearer: body.bearer ?? credential.apiKey.bearer, changes: body.changes ?? credential.apiKey.changes, ...(git ? { git } : {}), ...(passTypes.length ? { passTypes } : {}) };
      const secret = body.value === undefined ? undefined : { kind: 'api_key' as const, value: normalizeApiKey(body.value, apiKey.bearer) };
      const updated: Credential = { ...credential, label: body.label ?? credential.label, origins: [origin], apiKey, policy: mergePolicy(credential.policy, body.policy), updatedAt: at, ...(secret ? { version: credential.version + 1 } : {}) };
      if (secret) delete updated.rotateSuggested;
      // Reaching more than before (another git host, a repo added) is asked again, like another site.
      const before = credential.apiKey.git;
      const wider = Boolean(git && (!before || before.host !== git.host || git.repos.some(repo => !before.repos.some(item => item.toLowerCase() === repo.toLowerCase()))));
      if (!room) {
        const revoke = revocation(credential, updated, origin !== credential.origins[0] || wider);
        return { credential: updated, ...(secret ? { secret } : {}), ...(revoke ? { revoke } : {}) };
      }
      // §7.2: nobody sends the group's key to a host it was not kept for without having the key. A service's own git host is the same service.
      const newHost = origin !== credential.origins[0] || Boolean(git && git.host !== before?.host && git.host !== defaultGitHost(origin));
      if (newHost && !secret) throw new CredentialProblem(400, '换了主机，要把 API Key 重新填一次', 'secret_needed');
      const change = CredentialVault.roomChange(credential, updated, room.owner === scope.owner);
      const revoke = change.revoke ?? revocation(credential, change.credential, origin !== credential.origins[0]);
      return { credential: change.credential, ...(secret ? { secret } : {}), ...(revoke ? { revoke } : {}) };
    }, credential => ({ tenantId: scope.tenantId, credentialId: credential.id, action: 'update', actor: scope.owner, outcome: 'ok', at }));
    return CredentialVault.view(next);
  }

  create(scope: VaultScope, input: unknown): Promise<CredentialView> { return this.createFor(scope, input, undefined); }

  private async createFor(scope: VaultScope, input: unknown, target: { id: string; room: CredentialRoom } | undefined): Promise<CredentialView> {
    const approval = (input as { policy?: { approval?: unknown } } | null)?.policy?.approval;
    if (target && approval === 'auto' && target.room.owner !== scope.owner) throw new CredentialProblem(403, ONLY_OWNER_AUTO);
    if ((input as { kind?: unknown } | null)?.kind === 'api_key') return this.createApiKey(scope, input, target);
    const body = createCredentialSchema.parse(input);
    const username = normalizeUsername(body.username);
    const password = CredentialVault.password(body.password, body.confirmEdgeSpaces);
    const totp = body.totp?.trim() ? normalizeTotp(body.totp) : undefined;
    const at = this.now();
    const credential: Credential = {
      schemaVersion: 1, id: newCredentialId(), tenantId: scope.tenantId, ...CredentialVault.ownerFields(scope, target),
      label: body.label, kind: 'login', origins: [...new Set(body.origins)], source: 'builtin',
      ...(body.auxiliaryHosts?.length ? { auxiliaryHosts: [...new Set(body.auxiliaryHosts)] } : {}),
      policy: await this.checkedPolicy(scope, credentialPolicySchema.parse({}), body.policy, target?.room),
      status: 'active', version: 1, usernameHint: maskUsername(username), hasTotp: Boolean(totp),
      createdBy: { kind: 'person', id: scope.owner }, createdAt: at, updatedAt: at,
    };
    await this.store.insert(credential, { kind: 'login', username, password, ...(totp ? { totp } : {}) },
      { tenantId: scope.tenantId, credentialId: credential.id, action: 'create', actor: scope.owner, outcome: 'ok', at });
    return CredentialVault.view(credential);
  }

  async update(scope: VaultScope, id: string, input: unknown): Promise<CredentialView> {
    const { credential: mine, room } = await this.managed(scope, id, true);
    if (mine.kind === 'api_key') return this.updateApiKey(scope, mine, room, input);
    const body = updateCredentialSchema.parse(input);
    const valueChanges = body.username !== undefined || body.password !== undefined || body.totp !== undefined;
    // Bot checks and value checks happen before the lock; the change itself is decided on the current record.
    const policyPatch = body.policy;
    // Only the Bots are checked here; the merge happens on the record as it is under the lock.
    await this.checkedPolicy(scope, mine.policy, { bots: policyPatch?.bots, rooms: policyPatch?.rooms }, room);
    const password = body.password !== undefined ? CredentialVault.password(body.password, body.confirmEdgeSpaces) : undefined;
    const username = body.username !== undefined ? normalizeUsername(body.username) : undefined;
    const totp = body.totp === undefined ? undefined : body.totp === null || !body.totp.trim() ? null : normalizeTotp(body.totp);
    const current = valueChanges ? await this.store.secret(scope.tenantId, id) : undefined;
    const at = this.now();
    const next = await this.store.update(scope.tenantId, id, credential => {
      CredentialVault.same(credential, mine);
      if (credential.status === 'frozen') throw new CredentialProblem(409, '这条凭据已冻结，不能改');
      // §7.3: the owner allowed the account the Bot is making. Changed meanwhile, that permission would cover something else.
      if (room && credential.status === 'signing_up') throw new CredentialProblem(409, 'Bot 正在注册这个账号，注册完再改');
      if (valueChanges && (!current || current.credential.version !== credential.version)) throw new CredentialProblem(409, '这条凭据刚被改过，刷新后再试');
      const policy = mergePolicy(credential.policy, policyPatch);
      const origins = body.origins ? [...new Set(body.origins)] : credential.origins;
      const originsChanged = origins.length !== credential.origins.length || origins.some(origin => !credential.origins.includes(origin));
      // §7.2: nobody points the group's login at another site without having it: all of it is typed again, the two-step key too.
      if (room && origins.some(origin => !credential.origins.includes(origin))
        && (username === undefined || password === undefined || (credential.hasTotp && totp === undefined))) {
        throw new CredentialProblem(400, credential.hasTotp ? '加了网站，要把用户名、密码和两步验证密钥重新填一次（或者去掉两步验证密钥）' : '加了网站，要把用户名和密码重新填一次', 'secret_needed');
      }
      const stored = current?.secret.kind === 'login' ? current.secret : undefined;
      const secret = valueChanges && stored ? {
        kind: 'login' as const,
        username: username ?? stored.username,
        password: password ?? stored.password,
        ...(totp === null ? {} : totp ? { totp } : stored.totp ? { totp: stored.totp } : {}),
      } : undefined;
      const updated: Credential = {
        ...credential, label: body.label ?? credential.label, origins, policy, updatedAt: at,
        ...(body.auxiliaryHosts ? { auxiliaryHosts: [...new Set(body.auxiliaryHosts)] } : {}),
        ...(secret ? { version: credential.version + 1, usernameHint: maskUsername(secret.username), hasTotp: Boolean(secret.totp) } : {}),
      };
      // A changed value means the person already acted on the warning.
      if (secret && password !== undefined) delete updated.rotateSuggested;
      // §7: a permission was given for the origins as they were. Switching to each_run drops the lasting ones (§3).
      const change = room ? CredentialVault.roomChange(credential, updated, room.owner === scope.owner) : { credential: updated };
      const revoke = change.revoke ?? revocation(credential, change.credential, originsChanged);
      return { credential: change.credential, ...(secret ? { secret } : {}), ...(revoke ? { revoke } : {}), ...(originsChanged || (secret && (username !== undefined || password !== undefined)) ? { dropSessions: true } : {}) };
    }, credential => ({ tenantId: scope.tenantId, credentialId: credential.id, action: 'update', actor: scope.owner, outcome: 'ok', at }));
    return CredentialVault.view(next);
  }

  async remove(scope: VaultScope, id: string): Promise<void> {
    await this.managed(scope, id);
    const removed = await this.store.delete(scope.tenantId, id, { tenantId: scope.tenantId, credentialId: id, action: 'delete', actor: scope.owner, outcome: 'ok', at: this.now() });
    if (!removed) throw new CredentialProblem(404, '没有这条凭据');
  }

  /**
   * Member removal (§7), at 「移出」: every credential of the person is frozen (nobody may use it), its saved logins are
   * deleted and every permission given for it is withdrawn. Deleting comes 30 days later with the rest of the person.
   * Each credential is one write, so a removal that stops half way is finished by doing it again. Returns how many
   * are frozen now.
   */
  async freezePerson(scope: PersonScope, actor: string): Promise<number> {
    const at = this.now();
    let frozen = 0;
    for (const credential of await this.store.list(scope.tenantId, 'user', scope.owner)) {
      if (credential.status === 'frozen') { frozen++; continue; }
      await this.store.update(scope.tenantId, credential.id, current => current.status === 'frozen' ? { credential: current } : {
        credential: { ...current, status: 'frozen', frozenFrom: current.status, updatedAt: at },
        revoke: { match: () => true, reason: '主人被移出工作区' }, dropSessions: true,
      }, () => ({ tenantId: scope.tenantId, credentialId: credential.id, action: 'update', actor, outcome: 'ok', reason: '主人被移出工作区，已冻结', at }));
      frozen++;
    }
    return frozen;
  }

  /** 「撤回移出」: the person's frozen credentials go back to what they were. Withdrawn permissions and deleted saved logins stay gone. */
  async unfreezePerson(scope: PersonScope, actor: string): Promise<number> {
    const at = this.now();
    let thawed = 0;
    for (const credential of await this.store.list(scope.tenantId, 'user', scope.owner)) {
      if (credential.status !== 'frozen') continue;
      await this.store.update(scope.tenantId, credential.id, current => {
        if (current.status !== 'frozen') return { credential: current };
        const { frozenFrom, ...rest } = current;
        return { credential: { ...rest, status: frozenFrom ?? 'active', updatedAt: at } };
      }, () => ({ tenantId: scope.tenantId, credentialId: credential.id, action: 'update', actor, outcome: 'ok', reason: '撤回了移出，已解冻', at }));
      thawed++;
    }
    return thawed;
  }

  /** How many of the person's credentials are frozen: the 成员 page says so, without names or contents. */
  async frozenCount(scope: PersonScope): Promise<number> {
    return (await this.store.list(scope.tenantId, 'user', scope.owner)).filter(credential => credential.status === 'frozen').length;
  }

  /**
   * 清掉登录态 (§10): the saved login for this credential is deleted, so the next use signs in again with the password.
   * Recorded as an update with its reason, an action every version of the uses list can read.
   */
  async clearSessions(scope: VaultScope, id: string): Promise<void> {
    await this.managed(scope, id);
    await this.store.dropSessions(scope.tenantId, id);
    await this.store.recordUse({ tenantId: scope.tenantId, credentialId: id, action: 'update', actor: scope.owner, outcome: 'ok', reason: '清掉了登录态', at: this.now() });
  }

  async grants(scope: VaultScope, id: string): Promise<CredentialGrant[]> {
    await this.managed(scope, id);
    return (await this.store.grants(scope.tenantId, id)).sort((a, b) => b.grantedAt.localeCompare(a.grantedAt));
  }

  async revokeGrant(scope: VaultScope, id: string, grantId: string): Promise<void> {
    const { room } = await this.managed(scope, id);
    const at = this.now();
    // The use names the Bot that loses it, as the grant's use did, so the list can say whose permission went.
    const grant = (await this.store.grants(scope.tenantId, id)).find(item => item.id === grantId);
    const revoked = await this.store.revokeGrant(scope.tenantId, id, grantId, at, room ? '群主或编辑撤回' : '主人撤回', { tenantId: scope.tenantId, credentialId: id, action: 'revoke', actor: scope.owner, outcome: 'ok', at, ...(grant ? { botId: grant.botId } : {}) });
    if (!revoked) throw new CredentialProblem(404, '没有这条允许，或者已经撤回了');
  }

  async uses(scope: VaultScope, id: string, limit = 50): Promise<CredentialUse[]> {
    await this.managed(scope, id);
    return this.store.uses(scope.tenantId, id, Math.min(Math.max(1, limit), 200));
  }

  /**
   * The owner's answer on an approval card: 「允许」 is lasting, 「只允许这一次」 is this Run. The card names the Bot
   * and, for a group Run, the group; both must still be eligible when the person answers.
   */
  async grant(scope: VaultScope, id: string, run: RunUseContext, kind: 'lasting' | 'run'): Promise<CredentialGrant> {
    const { credential, room } = await this.managed(scope, id);
    if (room && room.owner !== scope.owner) throw new CredentialProblem(403, '频道凭据只有群主能允许');
    const reason = ineligibility(credential, run) ?? await this.roomRefusal(credential, run);
    if (reason) throw new CredentialProblem(409, reason);
    // Under each_run only this Run's permission counts, and auto needs none: a lasting one would wake up unseen later.
    if (kind === 'lasting' && credential.policy.approval !== 'first_use') throw new CredentialProblem(409, credential.policy.approval === 'each_run' ? '这条凭据每个 Run 都问，只能允许这一次' : '这条凭据不用问，不需要允许');
    const at = this.now();
    const grant: CredentialGrant = {
      id: newGrantId(), tenantId: scope.tenantId, credentialId: id, botId: run.botId, roomId: run.roomId ?? null, scope: kind,
      ...(kind === 'run' ? { runId: run.runId } : {}), grantedBy: scope.owner, grantedAt: at,
    };
    await this.store.addGrant(grant, { tenantId: scope.tenantId, credentialId: id, action: 'grant', actor: scope.owner, runId: run.runId, botId: run.botId, outcome: 'ok', at });
    return grant;
  }

  /** Checks 1 and 2 of §5.3 on the current record and grants. A refusal is recorded as `use_denied`. */
  async check(run: RunUseContext, id: string): Promise<UseDecision> {
    const credential = credentialIdSchema.safeParse(id).success ? await this.store.get(run.tenantId, id) : undefined;
    if (!credential) return { ok: false, needsApproval: false, reason: '没有这条凭据' };
    const refused = ineligibility(credential, run) ?? await this.roomRefusal(credential, run);
    const decision: UseDecision = refused ? { ok: false, needsApproval: false, reason: refused } : permission(credential, await this.store.grants(run.tenantId, id), run);
    // Waiting for the owner is not a refusal; the approval card records its own answer.
    if (!decision.ok && !decision.needsApproval) {
      await this.store.recordUse({ tenantId: run.tenantId, credentialId: id, action: 'use_denied', actor: `bot:${run.botId}`, runId: run.runId, botId: run.botId, outcome: 'denied', reason: decision.reason.slice(0, 300), at: this.now() });
    }
    return decision;
  }

  /**
   * §7: a personal credential in a group Run needs its owner still in that group, and the group not archived. Checked
   * here and not in `ineligibility`, which reads only the record. Undefined when it may go on. A group's own credential
   * (§7.2) needs the group not archived, and a Bot of the group's present owner that is still in it.
   */
  private async roomRefusal(credential: Credential, run: RunUseContext): Promise<string | undefined> {
    if (!run.roomId) return undefined;
    if (credential.ownerKind === 'channel') return this.groupRefusal(run, run.roomId);
    const rooms = await this.deps.activeRooms?.(run.tenantId, credential.ownerId).catch(() => undefined);
    if (!rooms) return '现在查不到你在哪些群里，群里先不用这条凭据';
    return rooms.some(room => room.id === run.roomId) ? undefined : '凭据的主人已经不在这个群里，或者这个群归档了';
  }

  private async groupRefusal(run: RunUseContext, roomId: string): Promise<string | undefined> {
    let room: CredentialRoom | undefined;
    try { room = await this.group(run.tenantId, roomId); } catch { return '现在查不到这个群，先不用频道凭据'; }
    if (!room) return '这个群已经没有了';
    if (!room.active) return '这个群归档了，频道凭据先不能用';
    if (room.owner !== run.botOwner) return '频道凭据现在只给群主的 Bot 用';
    return room.bots.some(bot => bot.id === run.botId) ? undefined : '这个 Bot 已经不在这个群里';
  }

  private use(run: RunUseContext, id: string, action: CredentialUse['action'], outcome: CredentialUse['outcome'], extra: Partial<Pick<CredentialUse, 'origin' | 'field' | 'reason'>> = {}): CredentialUse {
    return { tenantId: run.tenantId, credentialId: id, action, actor: `bot:${run.botId}`, runId: run.runId, botId: run.botId, outcome, at: this.now(), ...extra };
  }

  /** Records a use that worked, and when it was: kept on the credential at most once a minute, for 「上次用」 in Settings. */
  private async recordUsed(credential: Credential, use: CredentialUse): Promise<void> {
    if (credential.lastUsedAt && Date.parse(use.at) - Date.parse(credential.lastUsedAt) < 60_000) return this.store.recordUse(use);
    await this.store.update(credential.tenantId, credential.id, current => ({ credential: { ...current, lastUsedAt: use.at } }), () => use);
  }

  /**
   * One request with an API key (§6), checked as it is made: checks 1 and 2, the method (reading only unless the owner
   * let it change things), and the paths the owner blocked. The value goes to the credential host, which puts it into
   * the header; the path sent is the one checked here.
   */
  async useKeyForHost(run: RunUseContext, id: string, input: unknown): Promise<HostKeyUse> {
    const request = keyRequestSchema.parse(input);
    const decision = await this.check(run, id);
    if (!decision.ok) return decision;
    const found = await this.store.secret(run.tenantId, id);
    if (!found) return { ok: false, needsApproval: false, reason: '没有这条凭据' };
    const { credential, secret } = found;
    if (secret.kind !== 'api_key' || !credential.apiKey) return { ok: false, needsApproval: false, reason: '这是网站登录，不是 API Key：用 browser 的 session' };
    const git = request.git ? credential.apiKey.git : undefined;
    if (request.git && !git) return { ok: false, needsApproval: false, reason: '这条 Key 没开 git：主人在设置里「用于 git」写上仓库' };
    const origin = git ? git.host : credential.origins[0]!;
    const deny = async (reason: string): Promise<UseRefusal> => {
      await this.store.recordUse(this.use(run, id, 'path_denied', 'denied', { origin, reason: reason.slice(0, 300) }));
      return { ok: false, needsApproval: false, reason };
    };
    let url: URL | undefined;
    if (request.path.startsWith('/')) try { url = new URL(origin + request.path); } catch { /* refused below */ }
    // `..` left after parsing is one the server may still resolve (`%2e%2e%2f`): the path would not be the one checked.
    if (!url || url.origin !== origin || pathSegments(url.pathname).some(part => part === '.' || part === '..' || part.includes('\\'))) return deny('地址写得不对：只写这个主机上的路径，不带 ..');
    const shown = `${git ? 'git ' : ''}${request.method} ${url.pathname}`.slice(0, 200);
    if (git) {
      const call = gitCall(url, request.method);
      if (!call) return deny(`git 只走 clone、fetch 和 push 的地址，没发 ${shown}`);
      if (!git.repos.some(repo => repo.toLowerCase() === call.repo.toLowerCase())) return deny(`这条 Key 没给仓库 ${call.repo.slice(0, 120)}，只给了 ${git.repos.join('、').slice(0, 300)}`);
      if (call.push && !credential.apiKey.changes) return deny(`这条 Key 只开了读取：能 clone、fetch，不能 push ${call.repo.slice(0, 120)}。要推送，主人在设置里打开「能改东西」`);
    } else if (!credential.apiKey.changes && request.method !== 'GET' && request.method !== 'HEAD') return deny(`这条 Key 只开了读取（GET），没发 ${shown}。要改东西，主人在设置里打开`);
    // A rule with no host is for the host the request goes to (git's, for git). Git hosts read repo names in any case,
    // so for git a rule written in one case holds for the others.
    const hosts = git ? [git.host] : credential.origins;
    const lowerPath = (rule: string) => rule.replace(/(?<![:/])\/(?!\/).*$/, path => path.toLowerCase());
    const blocked = git
      ? isBlocked(credential.policy.blockedPaths.map(lowerPath), new URL(url.origin + url.pathname.toLowerCase() + url.search), request.method, hosts)
      : isBlocked(credential.policy.blockedPaths, url, request.method, hosts);
    if (blocked) return deny(`主人挡住了这个接口：${shown}`);
    try { await this.recordUsed(credential, this.use(run, id, 'api', 'ok', { origin, reason: shown })); }
    catch (error) { if (error instanceof CredentialProblem) return { ok: false, needsApproval: false, reason: error.message }; throw error; }
    // A value kept with its scheme (`Basic …`, `token …`) is hidden without it too: that part is the secret.
    const bare = secret.value.split(/\s+/).at(-1)!;
    const basic = git ? Buffer.from(`${git.username}:${bare}`).toString('base64') : '';
    return {
      ok: true, label: credential.label, origin, target: url.pathname + url.search,
      header: git ? { name: 'Authorization', value: `Basic ${basic}` } : { name: credential.apiKey.header, value: credential.apiKey.bearer ? `Bearer ${secret.value}` : secret.value },
      redact: [...new Set([secret.value, ...(bare.length >= SECRET_MIN_CHARS ? [bare] : []), ...(git ? [basic] : [])])],
      pass: git ? ['git'] : [...(credential.apiKey.passTypes ?? [])],
    };
  }

  /**
   * Before the login browser opens (§5.3): checks 1 and 2, then the saved login if there is one, recorded as
   * `session_restore` because restoring is a use. The password comes along only for the Run's redaction table (§8).
   */
  async openForHost(run: RunUseContext, id: string): Promise<HostOpen> {
    const decision = await this.check(run, id);
    if (!decision.ok) return decision;
    const found = await this.store.secret(run.tenantId, id);
    if (!found) return { ok: false, needsApproval: false, reason: '没有这条凭据' };
    const { credential, secret } = found;
    if (secret.kind !== 'login') return { ok: false, needsApproval: false, reason: NOT_A_LOGIN };
    const session = await this.store.loadSession(run.tenantId, id, this.now());
    if (session) await this.recordUsed(credential, this.use(run, id, 'session_restore', 'ok', { origin: session.origin }));
    return {
      ok: true,
      credential: CredentialVault.hostView(credential),
      ...(session ? { session } : {}),
      redact: [{ label: credential.label, value: secret.password }],
      ...(credential.status === 'signing_up' ? { signingUp: true as const } : {}),
    };
  }

  /** Before every step the login browser takes (§5.3: 每一步之前第 1、2 条都再查一次). */
  checkForHost(run: RunUseContext, id: string): Promise<UseDecision> { return this.check(run, id); }

  /**
   * One field, at the moment the login browser types it, after it passed checks 3 and 4 on the page. `origin` is the
   * top-level page's: checked again here against the credential's origins. Password fills count toward the hourly
   * limit; past it the owner is told.
   */
  async fillForHost(run: RunUseContext, id: string, field: CredentialField, origin: string): Promise<HostFill> {
    const decision = await this.check(run, id);
    if (!decision.ok) return decision;
    const found = await this.store.secret(run.tenantId, id);
    if (!found) return { ok: false, needsApproval: false, reason: '没有这条凭据' };
    const { credential, secret } = found;
    if (secret.kind !== 'login') return { ok: false, needsApproval: false, reason: NOT_A_LOGIN };
    const pageOrigin = originOf(origin);
    if (!pageOrigin || !credential.origins.includes(pageOrigin)) {
      // §5.6: a site a sign-up ended on, waiting for the owner's 「加上」, says so instead of a bare refusal.
      const reason = pageOrigin && credential.suggestedOrigins?.includes(pageOrigin)
        ? `${new URL(pageOrigin).host} 还没加到这个账号上，等${credential.ownerKind === 'channel' ? '群主在「频道凭据」里' : '主人在设置里'}加`
        : `${(pageOrigin ?? origin).slice(0, 200)} 不是这条凭据的网站`;
      await this.store.recordUse(this.use(run, id, 'fill_denied', 'denied', { origin: origin.slice(0, 300), field, reason }));
      return { ok: false, needsApproval: false, reason };
    }
    if (field === 'totp') {
      if (!secret.totp) {
        await this.store.recordUse(this.use(run, id, 'fill_denied', 'denied', { origin: pageOrigin, field, reason: '这条凭据没存两步验证' }));
        return { ok: false, needsApproval: false, reason: '这条凭据没存两步验证' };
      }
      await this.store.recordUse(this.use(run, id, 'fill', 'ok', { origin: pageOrigin, field }));
      return { ok: true, value: totpCode(secret.totp, (this.deps.now?.() ?? new Date()).getTime()) };
    }
    if (field === 'username') {
      await this.recordUsed(credential, this.use(run, id, 'fill', 'ok', { origin: pageOrigin, field }));
      return { ok: true, value: secret.username };
    }
    const now = this.deps.now?.() ?? new Date();
    const since = new Date(now.getTime() - 60 * 60_000).toISOString();
    const outcome = await this.store.recordFill(this.use(run, id, 'fill', 'ok', { origin: pageOrigin, field }), FILLS_PER_HOUR, since,
      this.use(run, id, 'fill_denied', 'denied', { origin: pageOrigin, field, reason: FILL_LIMIT_REASON }));
    if (outcome === 'gone') return { ok: false, needsApproval: false, reason: '没有这条凭据' };
    if (outcome === 'limited' || outcome === 'limited_first') {
      // Once per hour, not once per refusal: a Run stuck in a loop would otherwise send the owner one notice per try.
      // The store decides which refusal is the first under the credential's lock, so two at once never both tell.
      if (outcome === 'limited_first') {
        // Kept on the credential: Settings shows it, and the owner's devices get a push (it is one of their attention items).
        const at = now.toISOString();
        await this.store.update(run.tenantId, id, current => ({ credential: { ...current, fillLimited: { at, runId: run.runId } } }),
          () => this.use(run, id, 'update', 'ok', { reason: '这一小时登录太多次，已告诉主人' })).catch(() => undefined);
      }
      if (outcome === 'limited_first') await this.deps.notifyOwner?.(credential, `「${credential.label}」这一小时登录太多次：Bot 又要填密码，被拒绝了。很多网站会因为反复登录锁账号；看看是哪个 Run 一直在登录。`).catch(() => undefined);
      return { ok: false, needsApproval: false, reason: FILL_LIMIT_REASON, limited: true };
    }
    return { ok: true, value: secret.password };
  }

  /** After the login browser sees the login worked (§5.4). Only for a credential this Run may still use, on one of its origins. */
  async saveSessionForHost(run: RunUseContext, id: string, version: number, session: SavedLogin): Promise<{ ok: boolean; reason?: string }> {
    const decision = await this.check(run, id);
    if (!decision.ok) return { ok: false, reason: decision.reason };
    const parsed = savedLoginSchema.parse(session);
    const credential = await this.store.get(run.tenantId, id);
    if (!credential || !credential.origins.includes(new URL(parsed.origin).origin)) return { ok: false, reason: '登录态不在这条凭据的网站上' };
    const saved = await this.store.saveSession(run.tenantId, id, version, parsed, this.use(run, id, 'session_saved', 'ok', { origin: parsed.origin }));
    return saved ? { ok: true } : { ok: false, reason: '这条凭据刚改过，这次的登录态不存' };
  }

  /** Restoring fell back to the login page: the site ended that login (§5.4). */
  async dropSessionsForHost(run: RunUseContext, id: string): Promise<void> {
    const credential = await this.store.get(run.tenantId, id);
    if (credential && reportable(credential, run)) await this.store.dropSessions(run.tenantId, id);
  }

  /**
   * What the login browser refused or hid. A value found where it should not have been means some layer leaked: the
   * credential is marked 「建议更换」 (§8).
   */
  async reportForHost(run: RunUseContext, id: string, input: unknown): Promise<void> {
    const report = hostReportSchema.parse(input);
    const credential = credentialIdSchema.safeParse(id).success ? await this.store.get(run.tenantId, id) : undefined;
    if (!credential || !reportable(credential, run)) return;
    const use = this.use(run, id, report.action, report.action === 'leak_redacted' || report.action === 'secret_pattern_redacted' ? 'ok' : 'denied',
      { reason: report.reason, ...(report.origin ? { origin: report.origin } : {}), ...(report.field ? { field: report.field } : {}) });
    if (report.action === 'leak_redacted' && !credential.rotateSuggested) {
      await this.store.update(run.tenantId, id, current => ({ credential: { ...current, rotateSuggested: true } }), () => use);
      return;
    }
    await this.store.recordUse(use);
  }

  /**
   * §5.6, §7.3: whether this Run may sign up at all; asked before its login browser opens and again when the account is
   * made. In a group the account is the group's, so the same holds as for using one: a live group, its present owner's
   * Bot, still in it. The owner's yes to the sign-up itself is the engine's card.
   */
  async signUpRefusal(run: RunUseContext): Promise<string | undefined> {
    if (run.requester !== run.botOwner) return '别人借用 Bot 的对话里不能注册账号';
    return run.roomId ? this.groupRefusal(run, run.roomId) : undefined;
  }

  /**
   * §5.6: a Bot signs up on a site. The password is made here and sealed at once; it reaches the page only through
   * `fillForHost`, as every saved password does, and the model never sees it. Until the sign-up is recognised only the
   * Run that made it may use it.
   */
  async signUpForHost(run: RunUseContext, input: unknown): Promise<HostSignUp> {
    const body = signUpSchema.parse(input);
    const refuse = (reason: string): UseRefusal => ({ ok: false, needsApproval: false, reason });
    const refused = await this.signUpRefusal(run);
    if (refused) return refuse(refused);
    const origin = originOf(body.origin);
    if (!origin?.startsWith('https://')) return refuse('只能在 https 的网站上注册');
    // The card named the site of the page the call opened; a click since then may not take the account elsewhere.
    if (body.asked && !sameSite(origin, body.asked)) return refuse(`注册页 ${new URL(origin).host} 不是这次调用打开的网站，在那个网站上注册要另起一次调用`);
    let username: string;
    try { username = normalizeUsername(body.username); }
    catch (error) { return refuse(error instanceof Error ? error.message : '用户名不对'); }
    const owner = signUpOwner(run);
    const made = (await this.store.list(run.tenantId, owner.ownerKind, owner.ownerId)).filter(credential => credential.createdBy.kind === 'bot' && credential.createdBy.runId === run.runId);
    if (made.length >= SIGN_UPS_PER_RUN) return refuse(`一个 Run 最多注册 ${SIGN_UPS_PER_RUN} 个账号`);
    const { password, weak } = generatePassword(body.rules);
    const at = this.now();
    const credential: Credential = {
      schemaVersion: 1, id: newCredentialId(), tenantId: run.tenantId, ...owner,
      label: body.label, kind: 'login', origins: [origin], source: 'builtin',
      policy: mergePolicy(credentialPolicySchema.parse({}), { bots: [run.botId] }),
      status: 'signing_up', version: 1, usernameHint: maskUsername(username), hasTotp: false,
      createdBy: { kind: 'bot', botId: run.botId, runId: run.runId }, createdAt: at, updatedAt: at,
      ...(weak ? { weakPassword: true as const } : {}),
    };
    try { await this.store.insert(credential, { kind: 'login', username, password }, this.use(run, credential.id, 'sign_up', 'ok', { origin })); }
    catch (error) { if (error instanceof CredentialProblem) return refuse(error.message); throw error; }
    return { ok: true, credential: CredentialVault.hostView(credential), redact: [{ label: credential.label, value: password }], ...(weak ? { weakPassword: true as const } : {}) };
  }

  /**
   * §5.6: the login browser saw the sign-up work. The page it ended on joins the sites only when it is the sign-up
   * page's registrable domain; another one waits for the owner's 「加上」. The hosts the pages loaded from become
   * auxiliary hosts, and the Bot that made the account may use it from now on without a card. Asking again after it
   * worked (the first answer was lost, or the permission was not written) gets the same answer.
   */
  async signedUpForHost(run: RunUseContext, id: string, input: unknown): Promise<{ ok: true; credential: HostCredential; suggested?: string } | UseRefusal> {
    const body = signedUpSchema.parse(input);
    const landing = originOf(body.origin);
    const found = credentialIdSchema.safeParse(id).success ? await this.store.get(run.tenantId, id) : undefined;
    const madeHere = (credential: Credential) => credential.createdBy.kind === 'bot' && credential.createdBy.runId === run.runId && reportable(credential, run);
    const ours = (credential: Credential) => credential.status === 'signing_up' && madeHere(credential);
    // §7.3: the permission below needs the Bot still in the group, as any other one does.
    const refused = found && madeHere(found) ? await this.signUpRefusal(run) : undefined;
    if (refused) return { ok: false, needsApproval: false, reason: refused };
    if (found?.status === 'active' && madeHere(found)) {
      await this.grantSignUp(run, id, this.now());
      const waiting = landing && found.suggestedOrigins?.includes(landing) ? landing : undefined;
      return { ok: true, credential: CredentialVault.hostView(found), ...(waiting ? { suggested: waiting } : {}) };
    }
    if (!found || !ours(found)) return { ok: false, needsApproval: false, reason: '这条凭据不是这个 Run 正在注册的' };
    const at = this.now();
    let suggested: string | undefined;
    const next = await this.store.update(run.tenantId, id, current => {
      if (!ours(current)) throw new CredentialProblem(409, '这条凭据已经不在注册中');
      const first = current.origins[0]!;
      const origins = [...current.origins];
      const waiting = [...(current.suggestedOrigins ?? [])];
      if (landing?.startsWith('https://') && !origins.includes(landing)) {
        if (sameSite(first, landing)) { if (origins.length < 20) origins.push(landing); }
        else if (!waiting.includes(landing) && waiting.length < 20) { waiting.push(landing); suggested = landing; }
      }
      const siteHosts = new Set(origins.map(origin => new URL(origin).hostname));
      const ownSite = (host: string) => sameSite(`https://${host}`, first);
      const auxiliary = [...new Set([...(current.auxiliaryHosts ?? []), ...body.hosts.map(host => host.trim().toLowerCase())])]
        .filter(host => !siteHosts.has(host) && auxiliaryHostSchema.safeParse(host).success)
        // The site's own hosts first: they are the likeliest to be needed to sign in again.
        .sort((a, b) => Number(ownSite(b)) - Number(ownSite(a)))
        .slice(0, 20);
      const updated: Credential = { ...current, origins, status: 'active', updatedAt: at, ...(auxiliary.length ? { auxiliaryHosts: auxiliary } : {}) };
      if (waiting.length) updated.suggestedOrigins = waiting;
      return { credential: updated };
    }, () => this.use(run, id, 'signed_up', 'ok', landing ? { origin: landing } : {}));
    await this.grantSignUp(run, id, at);
    // The owner hears of a suggested site by push: it is one of their attention items (pushMessages in runtime/http.ts).
    return { ok: true, credential: CredentialVault.hostView(next), ...(suggested ? { suggested } : {}) };
  }

  /** The lasting permission a sign-up gives the Bot that made it: once. One the owner withdrew since is not given back. */
  private async grantSignUp(run: RunUseContext, id: string, at: string): Promise<void> {
    if ((await this.store.grants(run.tenantId, id)).some(grant => grant.botId === run.botId)) return;
    await this.store.addGrant({ id: newGrantId(), tenantId: run.tenantId, credentialId: id, botId: run.botId, roomId: run.roomId ?? null, scope: 'lasting', grantedBy: run.botOwner, grantedAt: at },
      { ...this.use(run, id, 'grant', 'ok'), actor: run.botOwner, reason: '注册成功，给注册它的 Bot' });
  }

  /** Member removal (§7). Freezing at removal time, with the 30-day wait, comes in stage 6a-3. */
  purgePerson(scope: PersonScope, limit: number): Promise<number> { return this.store.purgePerson(scope, limit); }

  /** The groups being deleted with their owner (§7): their credentials, saved logins, permissions and uses. */
  purgeRooms(tenantId: string, roomIds: readonly string[], limit: number): Promise<number> { return this.store.purgeRooms(tenantId, roomIds, limit); }

  /** `credentials.list` for one Run (§5.2): what it is eligible for, whether or not a permission is still needed. */
  async listForRun(run: RunUseContext): Promise<RunCredentialView[]> {
    const personal = await this.store.list(run.tenantId, 'user', run.botOwner);
    const ofGroup = run.roomId ? await this.store.list(run.tenantId, 'channel', run.roomId) : [];
    // One answer for all of them: the group and the Bot are the same.
    const channel = ofGroup[0] && !await this.roomRefusal(ofGroup[0], run) ? ofGroup : [];
    const rooms = run.roomId && personal.length ? await this.deps.activeRooms?.(run.tenantId, run.botOwner).catch(() => undefined) : undefined;
    const inRoom = !run.roomId || Boolean(rooms?.some(room => room.id === run.roomId));
    return [...personal, ...channel].filter(credential => !ineligibility(credential, run) && (credential.ownerKind !== 'user' || inRoom)).map(credential => ({
      id: credential.id, label: credential.label, kind: credential.kind, origins: [...credential.origins], hasTotp: credential.hasTotp, ...(credential.apiKey ? { changes: credential.apiKey.changes } : {}),
      ...(credential.ownerKind === 'channel' ? { group: true as const } : {}),
      ...(credential.apiKey?.git ? { git: { host: credential.apiKey.git.host, repos: [...credential.apiKey.git.repos] } } : {}),
      ...(credential.apiKey?.passTypes?.length ? { passTypes: [...credential.apiKey.passTypes] } : {}),
      // §7: in a group Run, nobody sees the owner's username, not even masked.
      ...(!run.roomId && credential.ownerKind === 'user' ? { usernameHint: credential.usernameHint } : {}),
    }));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Startup

/**
 * Takes the vault keys out of the process environment right after `loadFileEnvironment`, before anything spawns a
 * child process that would inherit them. Pass the result to `vaultFromEnv`.
 */
export function takeVaultEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const taken: NodeJS.ProcessEnv = { DATABASE_URL: env.DATABASE_URL, AEEIS_VAULT_KEY: env.AEEIS_VAULT_KEY, AEEIS_VAULT_PREVIOUS_KEYS: env.AEEIS_VAULT_PREVIOUS_KEYS };
  delete env.AEEIS_VAULT_KEY;
  delete env.AEEIS_VAULT_PREVIOUS_KEYS;
  return taken;
}

/** The vault's master key and the previous ones, with an error that names the vault's settings, not the content key's. */
export function parseVaultKeys(keyText: string, previousText = ''): { master: Buffer; previous: Buffer[] } {
  try {
    return { master: parseMasterKey(keyText.trim()), previous: previousText.split(/[\s,]+/).filter(Boolean).map(parseMasterKey) };
  } catch {
    throw new Error('AEEIS_VAULT_KEY_FILE (and each of AEEIS_VAULT_PREVIOUS_KEYS) must be 32 bytes written as base64 or 64 hex characters');
  }
}

export type VaultSetup = { vault: CredentialVault; disabledReason?: undefined; close(): Promise<void> } | { vault?: undefined; disabledReason: string; close?: undefined };

/**
 * On only with PostgreSQL and `AEEIS_VAULT_KEY` (from `AEEIS_VAULT_KEY_FILE`). The key is removed from `env` once
 * read, so child processes (docker, ssh) never inherit it. `AEEIS_VAULT_PREVIOUS_KEYS` opens data keys wrapped by an
 * older master during a rotation.
 */
export async function vaultFromEnv(env: NodeJS.ProcessEnv, deps: CredentialVaultDeps): Promise<VaultSetup> {
  const keyText = env.AEEIS_VAULT_KEY?.trim();
  const previousText = env.AEEIS_VAULT_PREVIOUS_KEYS ?? '';
  delete env.AEEIS_VAULT_KEY;
  delete env.AEEIS_VAULT_PREVIOUS_KEYS;
  if (!env.DATABASE_URL) return { disabledReason: '密码库要用 PostgreSQL：文件存储是明文，不能放密码。' };
  if (!keyText) return { disabledReason: '没配密码库的主密钥（AEEIS_VAULT_KEY_FILE），密码库没开。' };
  const { master, previous } = parseVaultKeys(keyText, previousText);
  const keys = PostgresCredentialStore.keyStore(env.DATABASE_URL);
  const store = new PostgresCredentialStore(env.DATABASE_URL, vaultCipher(master, keys.keys, previous));
  try { await store.init(); } catch (error) { await store.close(); await keys.close(); throw error; }
  return { vault: new CredentialVault(store, deps), close: async () => { await store.close(); await keys.close(); } };
}
