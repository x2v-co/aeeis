/**
 * What the credential host calls on the API (credential vault design §5.1–5.4). Every call carries two things: the
 * credential host's own token (`AEEIS_CREDENTIAL_HOST_TOKEN`), and the Run's pass, which only the API can sign. The
 * Run, its Bot, owner and group are read from the pass, never from the request; and the Run must still be running.
 *
 * The credential host checks the pass too, plus where the request came from (§5.1); the API checks it again so a
 * stolen host token alone opens nothing. These routes are not under /api/, so they get no signed-in tenant: each vault
 * call runs in the pass's tenant, and the database's row security applies as it does for a person's requests.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { credentialFieldSchema, keyRequestSchema, savedLoginSchema, signedUpSchema, signUpSchema, type CredentialVault, type RunUseContext } from './credential-vault.js';
import { credentialHostTokenMatches, RunPassProblem, type RunPassClaims } from './run-pass.js';
import { withTenantScope } from './adapters/postgres-pool.js';
import type { LiveRelay } from './credential-live.js';

export const CREDENTIAL_HOST_PREFIX = '/credential-host/';
export interface LiveRunState {
  active: boolean;
  humanStep?: { status: 'waiting' | 'done' | 'declined' | 'expired'; credentialId: string; requestedAt: string; expiresAt: string };
}
/** How long one read of a Run answers the host's pictures: a few at 0.3 s while someone looks. */
export const LIVE_STATE_TTL_MS = 1500;
/**
 * The host starts sending pictures as soon as the login browser says a person is needed; the Run records the wait only
 * once that answer has come back through the sandbox. Until then (at most this long) the host is told to hold on.
 */
export const LIVE_GRACE_MS = 60_000;
/** Clock difference allowed between the host's "asked at" and the Run's requestedAt (both are on aeeis-sg today). */
const LIVE_SKEW_MS = 5_000;
export const RUN_PASS_HEADER = 'x-aeeis-run-pass';
/** The credential host ends a Run's login browsers on exactly this answer (credential-host/host.py RUN_ENDED). */
export const RUN_ENDED_ERROR = '这个 Run 已经结束了';

export interface CredentialHostApiDeps {
  vault: CredentialVault;
  /** The credential host's bearer token. */
  token: string;
  /** Checks a pass's signature and time; throws RunPassProblem. */
  verifyPass(token: string): RunPassClaims;
  /** Whether this Run exists in this tenant for this requester and is not finished. */
  runActive(claims: RunPassClaims): Promise<boolean>;
  /**
   * §5.6: the hosts the Run's own computer may reach, which a sign-up's login browser may reach too until the account
   * exists. Undefined when that computer has no allowlist (open internet, or none at all): no sign-up there.
   */
  signUpEgress?(claims: RunPassClaims): Promise<string[] | undefined>;
  /** §5.5: a person doing one step on the site. Absent where the API cannot hand out passes. */
  live?: {
    relay: LiveRelay;
    /** One read of the Run, as the person it works for: whether it is still going, and its wait for a person. */
    runState(claims: RunPassClaims): Promise<LiveRunState | undefined>;
    /** Ends a wait that ran out its day, so the Run goes on without it. */
    expire(claims: RunPassClaims): Promise<void>;
    /** Makes sure the wait ends at `expiresAt` even if no picture comes then (the host restarted, say). */
    watchExpiry(claims: RunPassClaims, expiresAt: string): void;
    /** A fresh pass for the same Run: a person may take hours, a pass lasts 15 minutes. */
    renewPass(claims: RunPassClaims): string;
  };
}

const credentialId = z.string().min(1).max(100);
const bodies = {
  open: z.object({ credentialId }).strict(),
  fill: z.object({ credentialId, field: credentialFieldSchema, origin: z.string().min(1).max(2000) }).strict(),
  session: z.object({ credentialId, version: z.number().int().positive(), session: savedLoginSchema }).strict(),
  report: z.object({ credentialId, report: z.unknown() }).strict(),
  key: keyRequestSchema.extend({ credentialId }),
  signUp: signUpSchema,
  signedUp: signedUpSchema.extend({ credentialId }),
  live: z.object({
    credentialId,
    frame: z.string().max(3 * 1024 * 1024).regex(/^[A-Za-z0-9+/]*={0,2}$/).optional(),
    url: z.string().max(2000).optional(),
    width: z.number().int().min(1).max(4000).optional(),
    height: z.number().int().min(1).max(4000).optional(),
    /** A box for a code is still open on the page; a site the page could not open (§5.5). Both only for the person's page. */
    codeBox: z.boolean().optional(),
    left: z.object({ host: z.string().min(1).max(253), refused: z.boolean() }).strict().optional(),
    finished: z.object({ signedIn: z.boolean() }).strict().optional(),
    /** When the host started holding the browser for the ask it is showing (ms since the epoch). */
    asked: z.number().int().positive().optional(),
  }).strict(),
};

export const runContext = (claims: RunPassClaims): RunUseContext => ({
  tenantId: claims.tenantId, runId: claims.runId, botId: claims.botId, botOwner: claims.botOwner, requester: claims.requester,
  ...(claims.roomId ? { roomId: claims.roomId } : {}),
});

export function registerCredentialHostRoutes(app: FastifyInstance, deps: CredentialHostApiDeps): void {
  /** The token, the pass and the Run, in that order. Undefined once a refusal was sent. */
  const authenticate = async (request: FastifyRequest, reply: FastifyReply): Promise<RunUseContext | undefined> => (await admitted(request, reply))?.run;
  const admitted = async (request: FastifyRequest, reply: FastifyReply, active: (claims: RunPassClaims) => Promise<boolean> = deps.runActive): Promise<{ run: RunUseContext; claims: RunPassClaims } | undefined> => {
    if (!credentialHostTokenMatches(deps.token, request.headers.authorization)) { await reply.code(401).send({ error: 'Credential host authentication required' }); return undefined; }
    const pass = request.headers[RUN_PASS_HEADER];
    let claims: RunPassClaims;
    try { claims = deps.verifyPass(typeof pass === 'string' ? pass : ''); }
    catch (error) {
      if (!(error instanceof RunPassProblem)) throw error;
      await reply.code(403).send({ error: error.message });
      return undefined;
    }
    const run = runContext(claims);
    if (!await active(claims)) {
      // A pass for a Run that ended (or never was) is a refused use: recorded when it names a credential.
      const id = (request.body as { credentialId?: unknown } | undefined)?.credentialId;
      if (typeof id === 'string') await withTenantScope(run.tenantId, () => deps.vault.reportForHost(run, id, { action: 'use_denied', reason: RUN_ENDED_ERROR })).catch(() => undefined);
      await reply.code(403).send({ error: RUN_ENDED_ERROR });
      return undefined;
    }
    return { run, claims };
  };
  const failure = (reply: FastifyReply, error: unknown) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: error.issues[0]?.message ?? 'Bad request' });
    throw error;
  };

  app.post(`${CREDENTIAL_HOST_PREFIX}alive`, { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    return run ? { alive: true, runId: run.runId } : reply;
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}open`, { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const found = await admitted(request, reply);
    if (!found) return reply;
    const { run, claims } = found;
    try {
      const body = bodies.open.parse(request.body);
      const opened = await withTenantScope(run.tenantId, () => deps.vault.openForHost(run, body.credentialId));
      if (!opened.ok || !opened.signingUp) return opened;
      // §5.6: its first browser closed before the sign-up was recognised. The new one goes on with it, on the same allowlist.
      const { signingUp: _signingUp, ...rest } = opened;
      return { ...rest, signUp: { egress: { hosts: await deps.signUpEgress?.(claims) ?? [] } } };
    }
    catch (error) { return failure(reply, error); }
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}check`, { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const body = bodies.open.parse(request.body); return await withTenantScope(run.tenantId, () => deps.vault.checkForHost(run, body.credentialId)); }
    catch (error) { return failure(reply, error); }
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}fill`, { bodyLimit: 8 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const body = bodies.fill.parse(request.body); return await withTenantScope(run.tenantId, () => deps.vault.fillForHost(run, body.credentialId, body.field, body.origin)); }
    catch (error) { return failure(reply, error); }
  });
  // Stage 6b (§6): one request with an API key, asked for as it is made. The answer carries the value for its header.
  app.post(`${CREDENTIAL_HOST_PREFIX}key`, { bodyLimit: 32 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const { credentialId: id, ...body } = bodies.key.parse(request.body); return await withTenantScope(run.tenantId, () => deps.vault.useKeyForHost(run, id, body)); }
    catch (error) { return failure(reply, error); }
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}session`, { bodyLimit: 1024 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const body = bodies.session.parse(request.body); return await withTenantScope(run.tenantId, () => deps.vault.saveSessionForHost(run, body.credentialId, body.version, body.session)); }
    catch (error) { return failure(reply, error); }
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}session/drop`, { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const body = bodies.open.parse(request.body); await withTenantScope(run.tenantId, () => deps.vault.dropSessionsForHost(run, body.credentialId)); return { ok: true }; }
    catch (error) { return failure(reply, error); }
  });
  // §5.6: a Bot signing up. `signup/open` before the login browser starts (no credential yet: the Run's own allowlist),
  // `signup/create` when the page reaches `new_credential`, `signup/done` once the account is seen to work.
  app.post(`${CREDENTIAL_HOST_PREFIX}signup/open`, { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const found = await admitted(request, reply);
    if (!found) return reply;
    const { run, claims } = found;
    const refuse = (reason: string) => ({ ok: false, needsApproval: false, reason });
    const refused = await withTenantScope(run.tenantId, () => deps.vault.signUpRefusal(run));
    if (refused) return refuse(refused);
    const hosts = await deps.signUpEgress?.(claims);
    if (!hosts?.length) return refuse('这台 Bot 电脑没有出口白名单，不能在上面注册账号');
    return { ok: true, egress: { hosts } };
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}signup/create`, { bodyLimit: 8 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const body = bodies.signUp.parse(request.body); return await withTenantScope(run.tenantId, () => deps.vault.signUpForHost(run, body)); }
    catch (error) { return failure(reply, error); }
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}signup/done`, { bodyLimit: 16 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const { credentialId: id, ...body } = bodies.signedUp.parse(request.body); return await withTenantScope(run.tenantId, () => deps.vault.signedUpForHost(run, id, body)); }
    catch (error) { return failure(reply, error); }
  });
  // §5.5: the login browser a person is helping in. The host sends its picture about every second (more often while
  // someone looks) and gets back their clicks and keys, a fresh pass, and in the end whether they finished.
  const live = deps.live;
  // One read of the Run answers every picture for a moment, so a person watching costs a few reads a second at most.
  const states = new Map<string, { at: number; state: LiveRunState | undefined }>();
  const stateOf = async (claims: RunPassClaims): Promise<LiveRunState | undefined> => {
    const key = `${claims.tenantId}:${claims.requester}:${claims.runId}`;
    const cached = states.get(key);
    if (cached && Date.now() - cached.at < LIVE_STATE_TTL_MS) return cached.state;
    const state = await live!.runState(claims);
    for (const [other, entry] of states) if (Date.now() - entry.at >= LIVE_STATE_TTL_MS) states.delete(other);
    states.set(key, { at: Date.now(), state });
    return state;
  };
  if (live) app.post(`${CREDENTIAL_HOST_PREFIX}live`, { bodyLimit: 4 * 1024 * 1024 }, async (request, reply) => {
    let state: LiveRunState | undefined;
    const admission = await admitted(request, reply, async claims => { state = await stateOf(claims); return Boolean(state?.active); });
    if (!admission) return reply;
    const { run, claims } = admission;
    try {
      const body = bodies.live.parse(request.body);
      if (body.finished) { live.relay.finished(run.runId, body.credentialId, body.finished.signedIn); return { ok: true }; }
      let step = state?.humanStep;
      if (step?.status === 'waiting' && Date.parse(step.expiresAt) <= Date.now()) {
        await live.expire(claims);
        states.delete(`${claims.tenantId}:${claims.requester}:${claims.runId}`);
        step = { ...step, status: 'expired' };
      }
      // The ask the host is showing is not in the Run yet (no wait, or only an older one): hold on for a while.
      const recorded = step && body.asked !== undefined ? Date.parse(step.requestedAt) >= body.asked - LIVE_SKEW_MS : Boolean(step);
      if (!recorded && body.asked !== undefined && Date.now() - body.asked < LIVE_GRACE_MS) {
        return { waitMs: 1000, pass: live.renewPass(claims) };
      }
      // Nobody is waiting for this browser (any more): the host lets it go. A finished step it closes properly.
      if (!step || step.credentialId !== body.credentialId || !recorded) { live.relay.forget(run.runId); return { end: 'declined' }; }
      if (step.status !== 'waiting') return { end: step.status, pass: live.renewPass(claims) };
      live.watchExpiry(claims, step.expiresAt);
      const frame = body.frame && body.width && body.height ? { frame: body.frame, url: body.url ?? '', width: body.width, height: body.height, ...(body.codeBox ? { codeBox: true as const } : {}), ...(body.left ? { left: body.left } : {}) } : undefined;
      // `step` names this wait, so the host can tell a new ask from the one it was showing.
      return { ...live.relay.fromHost(run.runId, body.credentialId, frame), step: step.requestedAt, pass: live.renewPass(claims) };
    } catch (error) { return failure(reply, error); }
  });
  app.post(`${CREDENTIAL_HOST_PREFIX}report`, { bodyLimit: 8 * 1024 }, async (request, reply) => {
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try {
      const body = bodies.report.parse(request.body);
      await withTenantScope(run.tenantId, () => deps.vault.reportForHost(run, body.credentialId, body.report));
      // §8: a value where it should not have been means a layer leaked. The operators hear of it; never the value.
      const action = (body.report as { action?: unknown }).action;
      if (action === 'leak_redacted') console.warn(JSON.stringify({ protocol: 'aeeis-credential-leak/1', tenantId: run.tenantId, runId: run.runId, credentialId: body.credentialId }));
      return { ok: true };
    } catch (error) { return failure(reply, error); }
  });
}
