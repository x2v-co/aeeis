/**
 * Run passes (credential vault design §5.1). The API signs one for each Run that may use a credential; the credential
 * host has only the public key. A pass names the Run, its Bot, whom it works for, the sandbox host it runs on and when
 * it stops being good (15 minutes; the API issues a new one while the Run is still running).
 *
 * The sandbox host is the machine we defend against, so nothing it says about a Run is believed: the Bot, the owner and
 * the group come from the pass, which only the API can write. A pass is not a secret: the model reading its own Run's
 * pass can do only what that Run could already do.
 *
 * Format: `aeeis-pass.1.<base64url claims JSON>.<base64url Ed25519 signature over "aeeis-pass.1.<claims>">`.
 */
import { createPrivateKey, createPublicKey, sign as signBytes, verify as verifyBytes, type KeyObject, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const RUN_PASS_PREFIX = 'aeeis-pass.1';
export const RUN_PASS_TTL_MS = 15 * 60_000;
/** A pass from a clock slightly ahead is still taken; one issued further ahead is not. */
const CLOCK_SKEW_MS = 60_000;
const identity = z.string().min(1).max(200).regex(/^[^\u0000-\u001f\u007f]+$/);

export const runPassClaimsSchema = z.object({
  runId: z.string().min(1).max(200),
  tenantId: identity,
  botId: identity,
  botOwner: identity,
  requester: identity,
  /** Set for group Runs. */
  roomId: identity.optional(),
  /** The sandbox host's name as the credential host knows it (its Tailscale machine). */
  host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}$/),
  /** Seconds since the epoch. */
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
}).strict();
export type RunPassClaims = z.infer<typeof runPassClaimsSchema>;
export type RunPassSubject = Omit<RunPassClaims, 'iat' | 'exp'>;

export class RunPassProblem extends Error {}

/** The 32-byte Ed25519 seed, as base64 or 64 hex characters (the same spelling as the vault key). */
export function parseRunPassSeed(text: string): Buffer {
  const value = text.trim();
  const bytes = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : /^[A-Za-z0-9+/]{43}=?$/.test(value) ? Buffer.from(value, 'base64') : undefined;
  if (!bytes || bytes.length !== 32) throw new Error('AEEIS_RUN_PASS_KEY_FILE must be a 32-byte Ed25519 seed written as base64 or 64 hex characters');
  return bytes;
}

// PKCS#8 and SPKI wrappers for a raw Ed25519 key (RFC 8410).
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function publicKeyFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error('An Ed25519 public key is 32 bytes');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

const encode = (value: Buffer | string) => Buffer.from(value).toString('base64url');

/** Reads a pass without trusting it. Undefined when it is not one. */
function split(token: string): { signed: string; claims: unknown; signature: Buffer } | undefined {
  if (typeof token !== 'string' || token.length > 4096 || !token.startsWith(`${RUN_PASS_PREFIX}.`)) return undefined;
  const rest = token.slice(RUN_PASS_PREFIX.length + 1);
  const dot = rest.indexOf('.');
  if (dot <= 0 || rest.indexOf('.', dot + 1) !== -1) return undefined;
  const [body, signature] = [rest.slice(0, dot), rest.slice(dot + 1)];
  if (!/^[A-Za-z0-9_-]+$/.test(body) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return undefined;
  try {
    return { signed: `${RUN_PASS_PREFIX}.${body}`, claims: JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), signature: Buffer.from(signature, 'base64url') };
  } catch { return undefined; }
}

/** Checks a pass with only the public key: what the credential host does, and what the API does on every call. */
export function verifyRunPass(token: string, publicKey: KeyObject, now = Date.now()): RunPassClaims {
  const parts = split(token);
  if (!parts || parts.signature.length !== 64) throw new RunPassProblem('通行证格式不对');
  if (!verifyBytes(null, Buffer.from(parts.signed), publicKey, parts.signature)) throw new RunPassProblem('通行证签名不对');
  const parsed = runPassClaimsSchema.safeParse(parts.claims);
  if (!parsed.success) throw new RunPassProblem('通行证内容不对');
  const claims = parsed.data;
  if (claims.exp * 1000 <= now) throw new RunPassProblem('通行证过期了');
  if (claims.iat * 1000 > now + CLOCK_SKEW_MS || claims.exp <= claims.iat || (claims.exp - claims.iat) * 1000 > RUN_PASS_TTL_MS) throw new RunPassProblem('通行证时间不对');
  return claims;
}

export class RunPassSigner {
  private readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly publicKeyRaw: Buffer;
  constructor(seed: Buffer, private readonly clock: () => number = Date.now) {
    if (seed.length !== 32) throw new Error('An Ed25519 seed is 32 bytes');
    this.privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
    this.publicKey = createPublicKey(this.privateKey);
    this.publicKeyRaw = this.publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  }

  sign(subject: RunPassSubject, ttlMs = RUN_PASS_TTL_MS): string {
    const iat = Math.floor(this.clock() / 1000);
    const claims = runPassClaimsSchema.parse({ ...subject, iat, exp: iat + Math.max(1, Math.min(Math.floor(ttlMs / 1000), RUN_PASS_TTL_MS / 1000)) });
    const signed = `${RUN_PASS_PREFIX}.${encode(JSON.stringify(claims))}`;
    return `${signed}.${encode(signBytes(null, Buffer.from(signed), this.privateKey))}`;
  }

  verify(token: string): RunPassClaims { return verifyRunPass(token, this.publicKey, this.clock()); }

  /** What the credential host is configured with (`AEEIS_RUN_PASS_PUBLIC_KEY`). */
  publicKeyBase64(): string { return this.publicKeyRaw.toString('base64'); }
}

/**
 * Takes the pass key and the credential host's token out of the process environment, like the vault key, before
 * anything spawns a child that would inherit them.
 */
export function takeCredentialHostEnvironment(env: NodeJS.ProcessEnv): { passKey?: string; hostToken?: string } {
  const taken = { ...(env.AEEIS_RUN_PASS_KEY ? { passKey: env.AEEIS_RUN_PASS_KEY } : {}), ...(env.AEEIS_CREDENTIAL_HOST_TOKEN ? { hostToken: env.AEEIS_CREDENTIAL_HOST_TOKEN } : {}) };
  delete env.AEEIS_RUN_PASS_KEY;
  delete env.AEEIS_CREDENTIAL_HOST_TOKEN;
  return taken;
}

/** Constant-time check of the credential host's bearer token. */
export function credentialHostTokenMatches(expected: string | undefined, header: string | undefined): boolean {
  if (!expected || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const [a, b] = [Buffer.from(expected), Buffer.from(header.slice(7))];
  return a.length === b.length && timingSafeEqual(a, b);
}
