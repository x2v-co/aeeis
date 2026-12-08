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
import { credentialFieldSchema, savedLoginSchema, type CredentialVault, type RunUseContext } from './credential-vault.js';
import { credentialHostTokenMatches, RunPassProblem, type RunPassClaims } from './run-pass.js';
import { withTenantScope } from './adapters/postgres-pool.js';

export const CREDENTIAL_HOST_PREFIX = '/credential-host/';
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
}

const credentialId = z.string().min(1).max(100);
const bodies = {
  open: z.object({ credentialId }).strict(),
  fill: z.object({ credentialId, field: credentialFieldSchema, origin: z.string().min(1).max(2000) }).strict(),
  session: z.object({ credentialId, version: z.number().int().positive(), session: savedLoginSchema }).strict(),
  report: z.object({ credentialId, report: z.unknown() }).strict(),
};

export const runContext = (claims: RunPassClaims): RunUseContext => ({
  tenantId: claims.tenantId, runId: claims.runId, botId: claims.botId, botOwner: claims.botOwner, requester: claims.requester,
  ...(claims.roomId ? { roomId: claims.roomId } : {}),
});

export function registerCredentialHostRoutes(app: FastifyInstance, deps: CredentialHostApiDeps): void {
  /** The token, the pass and the Run, in that order. Undefined once a refusal was sent. */
  const authenticate = async (request: FastifyRequest, reply: FastifyReply): Promise<RunUseContext | undefined> => {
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
    if (!await deps.runActive(claims)) {
      // A pass for a Run that ended (or never was) is a refused use: recorded when it names a credential.
      const id = (request.body as { credentialId?: unknown } | undefined)?.credentialId;
      if (typeof id === 'string') await withTenantScope(run.tenantId, () => deps.vault.reportForHost(run, id, { action: 'use_denied', reason: RUN_ENDED_ERROR })).catch(() => undefined);
      await reply.code(403).send({ error: RUN_ENDED_ERROR });
      return undefined;
    }
    return run;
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
    const run = await authenticate(request, reply);
    if (!run) return reply;
    try { const body = bodies.open.parse(request.body); return await withTenantScope(run.tenantId, () => deps.vault.openForHost(run, body.credentialId)); }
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
