import { createServer, type Server } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SESSION_COOKIE, type GoogleSignInConfig } from '../../src/security/google-signin.js';

/** A stand-in for Google's token and key endpoints. `claims` says what the next ID token says about who signed in. */
export interface FakeGoogle {
  origin: string;
  claims: Record<string, unknown>;
  config(overrides?: Partial<GoogleSignInConfig>): GoogleSignInConfig;
  /** Sign in through the app's own start and callback routes. Returns the callback response and the session cookie. */
  signIn(app: FastifyInstance, claims: Record<string, unknown>): Promise<{ status: number; body: string; cookie?: string }>;
  close(): Promise<void>;
}

export const CLIENT_ID = 'client-123.apps.googleusercontent.com';
export const REDIRECT = 'http://localhost:4323/auth/google/callback';
export const SECRET = 'a-session-secret-that-is-long-enough-1234';

export async function fakeGoogle(): Promise<FakeGoogle> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string };
  let nonce = '';
  const idToken = (claims: Record<string, unknown>) => {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return `${header}.${body}.${sign('RSA-SHA256', Buffer.from(`${header}.${body}`), privateKey).toString('base64url')}`;
  };
  const fake = { claims: {} as Record<string, unknown> };
  const server: Server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.url === '/certs') { response.end(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1', use: 'sig', alg: 'RS256', n: jwk.n, e: jwk.e }] })); return; }
    if (request.url === '/token' && request.method === 'POST') {
      for await (const _chunk of request) { /* drain */ }
      const now = Math.floor(Date.now() / 1000);
      response.end(JSON.stringify({ id_token: idToken({ iss: 'https://accounts.google.com', aud: CLIENT_ID, email_verified: true, nonce, iat: now, exp: now + 3600, ...fake.claims }) }));
      return;
    }
    response.statusCode = 404; response.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    origin,
    get claims() { return fake.claims; },
    set claims(value) { fake.claims = value; },
    config: (overrides = {}) => ({
      clientId: CLIENT_ID, clientSecret: 'client-secret', redirectUri: REDIRECT, sessionSecret: SECRET,
      endpoints: { authorize: 'https://accounts.example/auth', token: `${origin}/token`, jwks: `${origin}/certs`, issuers: ['https://accounts.google.com'] },
      ...overrides,
    }),
    async signIn(app, claims) {
      fake.claims = claims;
      const started = await app.inject({ method: 'GET', url: '/auth/google/start' });
      const google = new URL(started.headers.location as string);
      nonce = google.searchParams.get('nonce')!;
      const callback = await app.inject({ method: 'GET', url: `/auth/google/callback?code=abc&state=${google.searchParams.get('state')}`, headers: { cookie: String(started.headers['set-cookie']).split(';')[0]! } });
      const cookie = ([callback.headers['set-cookie']].flat() as string[]).find(item => item?.startsWith(`${SESSION_COOKIE}=`) && !item.startsWith(`${SESSION_COOKIE}=;`))?.split(';')[0];
      return { status: callback.statusCode, body: callback.body, ...(cookie ? { cookie } : {}) };
    },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
