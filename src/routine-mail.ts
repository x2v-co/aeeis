import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import pg from 'pg';
import { z } from 'zod';
import { withPostgresMigrationLock } from './adapters/postgres-migration.js';
import { createPostgresPool, withTenantScope } from './adapters/postgres-pool.js';
import { MailError, type Mailer } from './mail/smtp-mailer.js';
import { routineMail, type RoutineMailKind } from './mail/report-mail.js';
import { deleteOwned, type PersonScope } from './person-purge.js';
import { ROUTINE_OWNER_SUSPENDED, RoutineNotFound, type RoutineService, type RoutineView } from './routines.js';
import { heldReport } from './rejected-report.js';
import { redactRunData } from './runtime/run-debug.js';
import type { AgentRun } from './runtime/contracts.js';
import type { RunProjection } from './runtime/run-projections.js';
import type { Ownership } from './security/principal.js';

/**
 * A routine's report by mail. The owner turns it on for one routine; it goes only to the address they sign in with.
 * Kept apart from the routine itself, which an older version must still be able to read.
 */
const settingSchema = z.object({ routineId: z.string(), owner: z.string(), tenantId: z.string(), since: z.string() }).strict();
export type RoutineMailSetting = z.infer<typeof settingSchema>;
const mailSchema = z.object({ key: z.string(), routineId: z.string(), owner: z.string(), tenantId: z.string(), attempts: z.number().int(), nextAt: z.string(), createdAt: z.string(), sentAt: z.string().optional(), error: z.string().optional() }).strict();
type MailRecord = z.infer<typeof mailSchema>;

/** After each try, how long until the next. It also keeps a second worker away while this one is sending. */
const RETRY_AFTER_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000];
export const MAX_MAIL_ATTEMPTS = RETRY_AFTER_MS.length + 1;
const nextTry = (attempts: number, now: string) => new Date(Date.parse(now) + (RETRY_AFTER_MS[attempts - 1] ?? 60_000)).toISOString();

export interface RoutineMailStore {
  init?(): Promise<void>;
  close?(): Promise<void>;
  /** Every routine with mail on; system use. */
  enabled(): Promise<RoutineMailSetting[]>;
  /** The person's routines with mail on, and why the latest mail did not go out. */
  list(scope: Ownership): Promise<Array<{ routineId: string; error?: string }>>;
  turnOn(setting: RoutineMailSetting): Promise<void>;
  /** Also forgets what was sent. */
  turnOff(routineId: string, scope: Ownership): Promise<void>;
  /** Counts a try of this mail and returns its number, unless it was sent, was given up or is not due. */
  claim(key: string, setting: RoutineMailSetting, now: string): Promise<number | undefined>;
  settle(key: string, scope: Ownership, result: { sentAt: string } | { error: string }): Promise<void>;
  purgePerson(scope: PersonScope, limit: number): Promise<number>;
}

interface MailState { settings: RoutineMailSetting[]; mails: MailRecord[] }
const owned = (scope: { owner: string; tenantId: string }) => (item: { owner: string; tenantId: string }) => item.owner === scope.owner && item.tenantId === scope.tenantId;

export class InMemoryRoutineMailStore implements RoutineMailStore {
  protected state: MailState = { settings: [], mails: [] };
  /** One change at a time. The JSON store loads before and saves after. */
  protected change<T>(operation: (state: MailState) => T): Promise<T> { return Promise.resolve(operation(this.state)); }
  enabled() { return this.change(state => structuredClone(state.settings)); }
  list(scope: Ownership) {
    return this.change(state => state.settings.filter(owned(scope)).map(({ routineId }) => {
      const last = state.mails.filter(item => item.routineId === routineId).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return { routineId, ...(last?.error && !last.sentAt ? { error: last.error } : {}) };
    }));
  }
  turnOn(setting: RoutineMailSetting) { return this.change(state => { if (!state.settings.some(item => item.routineId === setting.routineId)) state.settings.push(settingSchema.parse(setting)); }); }
  turnOff(routineId: string, scope: Ownership) {
    return this.change(state => {
      const gone = (item: { routineId: string; owner: string; tenantId: string }) => item.routineId === routineId && owned(scope)(item);
      state.settings = state.settings.filter(item => !gone(item)); state.mails = state.mails.filter(item => !gone(item));
    });
  }
  claim(key: string, { routineId, owner, tenantId }: RoutineMailSetting, now: string) {
    return this.change(state => {
      const current = state.mails.find(item => item.key === key);
      if (!current) { state.mails.push({ key, routineId, owner, tenantId, attempts: 1, nextAt: nextTry(1, now), createdAt: now }); return 1; }
      if (current.sentAt || current.attempts >= MAX_MAIL_ATTEMPTS || current.nextAt > now) return undefined;
      current.attempts += 1; current.nextAt = nextTry(current.attempts, now);
      return current.attempts;
    });
  }
  settle(key: string, scope: Ownership, result: { sentAt: string } | { error: string }) {
    return this.change(state => {
      const current = state.mails.find(item => item.key === key && owned(scope)(item));
      if (!current) return;
      if ('sentAt' in result) { current.sentAt = result.sentAt; delete current.error; } else current.error = result.error;
    });
  }
  purgePerson(scope: PersonScope, limit: number) {
    return this.change(state => {
      const list = state.mails.some(owned(scope)) ? state.mails : state.settings;
      let dropped = 0;
      for (let index = list.length - 1; index >= 0 && dropped < limit; index--) if (owned(scope)(list[index]!)) { list.splice(index, 1); dropped += 1; }
      return dropped;
    });
  }
}

export class JsonRoutineMailStore extends InMemoryRoutineMailStore {
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) { super(); }
  async init() { await this.enabled(); }
  async close() { await this.queue; }
  protected override change<T>(operation: (state: MailState) => T): Promise<T> {
    const next = this.queue.then(async () => {
      await this.load();
      const before = JSON.stringify(this.state), draft = structuredClone(this.state), result = operation(draft), after = JSON.stringify(draft);
      if (after !== before) { await this.save(after); this.state = draft; }
      return result;
    });
    this.queue = next.catch(() => {});
    return next;
  }
  private async load() {
    if (this.loaded) return;
    try { this.state = z.object({ settings: z.array(settingSchema), mails: z.array(mailSchema) }).strict().parse(JSON.parse(await readFile(this.path, 'utf8'))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.loaded = true;
  }
  private async save(text: string) {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try { await file.writeFile(`${text}\n`); await file.sync(); } finally { await file.close(); }
      await rename(temp, this.path);
    } finally { await unlink(temp).catch(() => undefined); }
  }
}

export class PostgresRoutineMailStore implements RoutineMailStore {
  private readonly pool: pg.Pool;
  constructor(connectionString: string) { this.pool = createPostgresPool(connectionString); }
  async init() {
    await withPostgresMigrationLock(this.pool, 'routine-mail', async client => {
      await client.query(`CREATE TABLE IF NOT EXISTS aeeis_routine_mail (routine_id text PRIMARY KEY, owner text NOT NULL, tenant_id text NOT NULL, since timestamptz NOT NULL);
        CREATE TABLE IF NOT EXISTS aeeis_routine_mail_sent (key text PRIMARY KEY, routine_id text NOT NULL, owner text NOT NULL, tenant_id text NOT NULL, attempts integer NOT NULL, next_at timestamptz NOT NULL, created_at timestamptz NOT NULL, sent_at timestamptz, error text);
        CREATE INDEX IF NOT EXISTS aeeis_routine_mail_sent_routine_idx ON aeeis_routine_mail_sent(routine_id, created_at);`);
    });
  }
  async close() { await this.pool.end(); }
  async enabled() {
    const result = await this.pool.query<{ routine_id: string; owner: string; tenant_id: string; since: Date }>('SELECT routine_id, owner, tenant_id, since FROM aeeis_routine_mail ORDER BY routine_id');
    return result.rows.map(row => ({ routineId: row.routine_id, owner: row.owner, tenantId: row.tenant_id, since: row.since.toISOString() }));
  }
  async list(scope: Ownership) {
    const result = await this.pool.query<{ routine_id: string; error: string | null }>(`SELECT m.routine_id, last.error FROM aeeis_routine_mail m
      LEFT JOIN LATERAL (SELECT CASE WHEN s.sent_at IS NULL THEN s.error END AS error FROM aeeis_routine_mail_sent s WHERE s.routine_id = m.routine_id ORDER BY s.created_at DESC LIMIT 1) last ON true
      WHERE m.tenant_id=$1 AND m.owner=$2`, [scope.tenantId, scope.owner]);
    return result.rows.map(row => ({ routineId: row.routine_id, ...(row.error ? { error: row.error } : {}) }));
  }
  async turnOn(setting: RoutineMailSetting) {
    await this.pool.query('INSERT INTO aeeis_routine_mail(routine_id, owner, tenant_id, since) VALUES($1,$2,$3,$4) ON CONFLICT (routine_id) DO NOTHING', [setting.routineId, setting.owner, setting.tenantId, setting.since]);
  }
  async turnOff(routineId: string, scope: Ownership) {
    for (const table of ['aeeis_routine_mail', 'aeeis_routine_mail_sent']) await this.pool.query(`DELETE FROM ${table} WHERE routine_id=$1 AND tenant_id=$2 AND owner=$3`, [routineId, scope.tenantId, scope.owner]);
  }
  async claim(key: string, setting: RoutineMailSetting, now: string) {
    const first = await this.pool.query('INSERT INTO aeeis_routine_mail_sent(key, routine_id, owner, tenant_id, attempts, next_at, created_at) VALUES($1,$2,$3,$4,1,$5,$6) ON CONFLICT (key) DO NOTHING', [key, setting.routineId, setting.owner, setting.tenantId, nextTry(1, now), now]);
    if (first.rowCount) return 1;
    const again = await this.pool.query<{ attempts: number }>(`UPDATE aeeis_routine_mail_sent SET attempts = attempts + 1, next_at = $2::timestamptz + ($3::integer[])[attempts + 1] * interval '1 millisecond'
      WHERE key=$1 AND tenant_id=$5 AND owner=$6 AND sent_at IS NULL AND attempts < $4 AND next_at <= $2::timestamptz RETURNING attempts`, [key, now, [...RETRY_AFTER_MS, 60_000], MAX_MAIL_ATTEMPTS, setting.tenantId, setting.owner]);
    return again.rows[0]?.attempts;
  }
  async settle(key: string, scope: Ownership, result: { sentAt: string } | { error: string }) {
    await this.pool.query('UPDATE aeeis_routine_mail_sent SET sent_at=$2, error=$3 WHERE key=$1 AND tenant_id=$4 AND owner=$5', [key, 'sentAt' in result ? result.sentAt : null, 'error' in result ? result.error : null, scope.tenantId, scope.owner]);
  }
  async purgePerson(scope: PersonScope, limit: number) { return await deleteOwned(this.pool, 'aeeis_routine_mail_sent', scope, limit) || deleteOwned(this.pool, 'aeeis_routine_mail', scope, limit); }
}

/** How far back a routine's starts are looked at. Older news is not worth a mail. */
const LOOK_BACK_MS = 7 * 24 * 60 * 60_000;
/** Someone who is at the page answers within this; only a Run that really waits is mailed. */
const WAITING_AFTER_MS = 60_000;

/**
 * What the mails need of a Run, redacted. The pump looks at every recent start every 30 seconds, long after its mail
 * went out. A routine's Run is several megabytes, and unpacking ten of them held the whole API for 2.4 seconds each time
 * (production, 2026-12-26). This small part is remembered until the Run is written again.
 */
export interface RunMailView {
  id: string; status: AgentRun['status']; updatedAt: string; privacy?: AgentRun['privacy'];
  held?: { kind: 'rejected' | 'unfinished'; reasons: string[] };
  error?: string;
  /** `hash` is of the question as asked: a Run may stop twice, on different questions. */
  question?: { text?: string; hash: string };
}
export const runMailProjection: RunProjection<RunMailView> = { name: 'routine-mail/1', project: run => {
  const redacted = (text: string) => redactRunData({ text, sourceValue: run }, { capFields: false }).text;
  const held = heldReport(run);
  const waits = run.status === 'needs_input' || run.status === 'needs_approval';
  const question = run.status === 'needs_input' ? run.question?.text ?? run.humanStep?.reason : '计划等你批准后才会执行。';
  return {
    id: run.id, status: run.status, updatedAt: run.updatedAt, ...(run.privacy ? { privacy: run.privacy } : {}),
    ...(held ? { held: { kind: held.kind, reasons: held.reasons.map(redacted) } } : {}),
    ...(run.status === 'failed' && run.error ? { error: redacted(run.error).slice(0, 1000) } : {}),
    ...(waits ? { question: { ...(question ? { text: redacted(question).slice(0, 1000) } : {}), hash: createHash('sha256').update(question ?? '').digest('hex').slice(0, 12) } } : {}),
  };
} };

export interface RoutineMailOptions {
  mailer: Mailer;
  publicAddress: string;
  address: (scope: Ownership) => Promise<string | undefined>;
  /** Undefined when the Run is gone. Asked for every recent start on every pass, so it must not load whole Runs. */
  run: (runId: string, scope: Ownership) => Promise<RunMailView | undefined>;
  /** The report as its owner reads it, finished or turned down by its review, or undefined when there is none to send. */
  report: (run: RunMailView, scope: Ownership) => Promise<string | undefined>;
  now?: () => string;
}
interface Letter { key: string; kind: RoutineMailKind; at: string; path: string; text?: () => Promise<string | undefined>; /** Why the review turned the report down, or the steps that were left. */ reasons?: string[]; private?: boolean }

export class RoutineMails {
  private readonly now: () => string;
  constructor(private readonly store: RoutineMailStore, private readonly routines: Pick<RoutineService, 'get' | 'list'>, private readonly options: RoutineMailOptions) { this.now = options.now ?? (() => new Date().toISOString()); }

  async status(scope: Ownership): Promise<{ to?: string; on: Record<string, { error?: string }> }> {
    const [to, on] = await Promise.all([this.options.address(scope), this.store.list(scope)]);
    return { ...(to ? { to } : {}), on: Object.fromEntries(on.map(({ routineId, ...rest }) => [routineId, rest])) };
  }
  /** False when there is no address to send to, or the routine is a webhook's: outsiders would decide how many mails go out. */
  async set(routineId: string, on: boolean, scope: Ownership): Promise<boolean> {
    const { routine } = await this.routines.get(routineId, scope);
    if (!on) { await this.store.turnOff(routineId, scope); return true; }
    if (routine.trigger.kind === 'webhook' || !await this.options.address(scope)) return false;
    await this.store.turnOn({ routineId, ...scope, since: this.now() });
    return true;
  }
  async forget(routineId: string, scope: Ownership): Promise<void> { await this.store.turnOff(routineId, scope); }

  /** One pass over the routines with mail on. */
  async pump(): Promise<number> {
    let sent = 0;
    for (const setting of await this.store.enabled()) {
      try { sent += await withTenantScope(setting.tenantId, () => this.visit(setting)); }
      catch (error) { console.error('AEEIS routine mail failed', setting.routineId, error instanceof Error ? error.message : error); }
    }
    return sent;
  }

  private async visit(setting: RoutineMailSetting): Promise<number> {
    const scope = { owner: setting.owner, tenantId: setting.tenantId };
    const to = await this.options.address(scope);
    if (!to) return 0;
    let routine: RoutineView;
    try { routine = (await this.routines.get(setting.routineId, scope)).routine; }
    catch (error) { if (!(error instanceof RoutineNotFound)) throw error; await this.store.turnOff(setting.routineId, scope); return 0; }
    let sent = 0;
    for (const letter of await this.letters(setting, routine, scope)) {
      const attempt = await this.store.claim(letter.key, setting, this.now());
      if (!attempt) continue;
      try {
        const hidden = letter.private || routine.runOptions?.privacy === 'private';
        // A report that cannot be read (access was taken away, say) is still told, with the link alone.
        const text = hidden ? undefined : await letter.text?.().catch((error: unknown) => { console.error('AEEIS routine mail goes out without its text', letter.key, error instanceof Error ? error.message : error); return undefined; });
        await this.options.mailer.send(routineMail({
          to, kind: letter.kind, at: letter.at, url: `${this.options.publicAddress}${letter.path}`,
          ...(hidden ? {} : { name: routine.name }), ...(text ? { text, ...(letter.reasons ? { reasons: letter.reasons } : {}) } : {}),
          ...(routine.trigger.kind === 'schedule' ? { timeZone: routine.trigger.calendar.timeZone } : {}),
        }));
        await this.store.settle(letter.key, scope, { sentAt: this.now() });
        sent += 1;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error('AEEIS routine mail was not sent', letter.key, `try ${attempt} of ${MAX_MAIL_ATTEMPTS}`, detail);
        await this.store.settle(letter.key, scope, { error: (error instanceof MailError ? detail : '邮件没有发出去').slice(0, 200) });
      }
    }
    return sent;
  }

  private async letters(setting: RoutineMailSetting, routine: RoutineView, scope: Ownership): Promise<Letter[]> {
    const now = Date.parse(this.now()), letters: Letter[] = [];
    for (const delivery of (await this.routines.get(routine.id, scope)).deliveries.slice(0, 5)) {
      const at = delivery.startedAt ?? delivery.receivedAt;
      if (delivery.kind === 'webhook' || now - Date.parse(delivery.receivedAt) > LOOK_BACK_MS) continue;
      if (delivery.state === 'failed' && delivery.receivedAt >= setting.since && delivery.error !== ROUTINE_OWNER_SUSPENDED) {
        letters.push({ key: `start:${routine.id}:${delivery.deliveryId}`, kind: 'start_failed', at: delivery.scheduledFor ?? at, path: '/', text: async () => delivery.error });
      }
      if (delivery.state !== 'started' || !delivery.runId) continue;
      const run = await this.options.run(delivery.runId, scope);
      // What ended before mail was turned on is old news.
      if (!run || run.updatedAt < setting.since) continue;
      const base = { at, path: `/runs/${run.id}`, private: run.privacy === 'private' };
      if (run.status === 'succeeded') letters.push({ ...base, key: `run:${run.id}:report`, kind: 'report', text: () => this.options.report(run, scope) });
      else if (run.held) letters.push({ ...base, key: `run:${run.id}:failed`, kind: run.held.kind, reasons: run.held.reasons, text: () => this.options.report(run, scope) });
      else if (run.status === 'failed') letters.push({ ...base, key: `run:${run.id}:failed`, kind: 'failed', text: async () => run.error });
      else if (run.question && now - Date.parse(run.updatedAt) >= WAITING_AFTER_MS) {
        const { text, hash } = run.question;
        letters.push({ ...base, key: `run:${run.id}:${run.status}:${hash}`, kind: 'waiting', text: async () => text });
      }
    }
    const problem = (await this.routines.list(scope, routine.agentId)).find(item => item.id === routine.id)?.problem;
    if (problem?.kind === 'late') letters.push({ key: problem.key, kind: 'late', at: problem.since, path: problem.runId ? `/runs/${problem.runId}` : '/', text: async () => `上一次还没做完，已经错过 ${problem.missed} 次。打开看看它停在哪里。` });
    return letters;
  }
}
