import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/runtime/http.js';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { GoogleSignIn, type GoogleSignInConfig } from '../src/security/google-signin.js';
import { InMemoryMemberIndex, JsonMemberIndex, addressKey } from '../src/member-index.js';
import { INVITE_TTL_MS, InMemoryTenantMemberStore, JsonTenantMemberStore, MemberDirectory, TenantMembers } from '../src/tenant-members.js';
import { principalTokensSchema } from '../src/security/principal.js';
import { fakeGoogle, type FakeGoogle } from './support/fake-google.js';
import type { Mailer, MailMessage } from '../src/mail/smtp-mailer.js';

/** Who configuration lets in. Owner and Carol are operators, so administrators of their own tenants. */
const users: GoogleSignInConfig['users'] = {
  'owner@x2v.co': { id: 'owner', tenantId: 'local', roles: ['owner', 'operator'] },
  'bob@gmail.com': { id: 'bob', tenantId: 'local', roles: ['owner'] },
  'carol@gmail.com': { id: 'carol', tenantId: 'team-b', roles: ['owner', 'operator'] },
};
const OWNER = { sub: '1001', email: 'owner@x2v.co', hd: 'x2v.co' };
const BOB = { sub: '1002', email: 'bob@gmail.com' };
const CAROL = { sub: '1003', email: 'carol@gmail.com' };

let google: FakeGoogle | undefined;
let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; await google?.close(); google = undefined; });

async function setup(overrides: Partial<GoogleSignInConfig> = {}, shared: { store?: InMemoryTenantMemberStore; index?: InMemoryMemberIndex; mailer?: Mailer } = {}) {
  await app?.close(); app = undefined; await google?.close();
  google = await fakeGoogle();
  const signIn = new GoogleSignIn(google.config({ users, ...overrides }));
  const index = shared.index ?? new InMemoryMemberIndex();
  const store = shared.store ?? new InMemoryTenantMemberStore();
  const members = new TenantMembers(store, signIn.listedUsers(), undefined, { index, cacheTtlMs: 0, domain: signIn.domainPolicy() });
  await members.syncListed();
  const domain = new AeeisService(new InMemoryStore(), [], new InMemoryRoomMembershipRepository(), new MemberDirectory(members));
  app = buildApp({ repository: new InMemoryRunRepository(), googleSignIn: signIn, tenantMembers: members, domain, authMode: 'google-principal-scoped', ...(shared.mailer ? { mailer: shared.mailer } : {}) });
  const g = google, a = app;
  const session = async (claims: Record<string, unknown>) => {
    const result = await g.signIn(a, claims);
    expect(result.status, result.body).toBe(200);
    return result.cookie!;
  };
  const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    a.inject({ method, url: `/api${url}`, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { app: a, google: g, signIn, index, store, members, domain, session, call };
}

describe('Invites and Google sign-in (stage 4a)', () => {
  it('an invited Gmail address signs in as a new member of the inviting tenant, with the invite’s name', async () => {
    const { session, call, google: g, app: a } = await setup();
    const owner = await session(OWNER);
    const listing = (await call(owner, 'GET', '/members')).json();
    expect(listing).toMatchObject({ canName: true, canInvite: true, address: 'http://localhost:4323', invites: [] });
    expect(listing.members[0]).toMatchObject({ principalId: 'owner', admin: true, configured: true, status: 'active' });

    // Nobody invited Dana yet.
    const before = await g.signIn(a, { sub: '2001', email: 'dana@gmail.com', name: 'Dana G' });
    expect(before.status).toBe(403);
    expect(before.body).toContain('dana@gmail.com 没有权限');

    const invited = await call(owner, 'POST', '/members/invites', { email: ' Dana@Gmail.com ', displayName: '达娜' });
    expect(invited.statusCode).toBe(201);
    expect(invited.json()).toMatchObject({ email: 'dana@gmail.com', displayName: '达娜', state: 'pending', configured: false });
    expect(Date.parse(invited.json().expiresAt) - Date.parse(invited.json().invitedAt)).toBe(INVITE_TTL_MS);
    expect((await call(owner, 'GET', '/members')).json().members.find((m: { email?: string }) => m.email === 'dana@gmail.com')).toBeUndefined();

    const dana = await session({ sub: '2001', email: 'dana@gmail.com', name: 'Dana G' });
    const status = (await call(dana, 'GET', '/status')).json();
    expect(status).toMatchObject({ principal: 'google:2001', tenantId: 'local', roles: ['owner'] });
    const after = (await call(owner, 'GET', '/members')).json();
    expect(after.invites).toEqual([]);
    expect(after.members.find((m: { principalId: string }) => m.principalId === 'google:2001')).toMatchObject({ name: '达娜', googleName: 'Dana G', email: 'dana@gmail.com', source: 'invite', status: 'active', admin: false, configured: false });
    // A later sign-in goes by the Google account, not the invite.
    expect((await g.signIn(a, { sub: '2001', email: 'dana@gmail.com' })).status).toBe(200);
    // Members only see members; invites and the address line are for administrators.
    const seenByDana = (await call(dana, 'GET', '/members')).json();
    expect(seenByDana).toMatchObject({ canName: false, canInvite: false, invites: [] });
    expect(seenByDana.address).toBeUndefined();
  });

  it('mails the invite when a mailer is set, and keeps the invite when the mail fails', async () => {
    const sent: MailMessage[] = [];
    let fail = false;
    const mailer: Mailer = { send: async message => { if (fail) throw new Error('535 bad credentials'); sent.push(message); } };
    const { session, call } = await setup({}, { mailer });
    const owner = await session(OWNER);
    expect((await call(owner, 'GET', '/members')).json()).toMatchObject({ canInvite: true, inviteMail: true });
    await call(owner, 'PUT', '/members/owner', { displayName: '艾丽丝' });

    const invited = await call(owner, 'POST', '/members/invites', { email: 'dana@gmail.com' });
    expect(invited.statusCode).toBe(201);
    expect(invited.json()).toMatchObject({ email: 'dana@gmail.com', mail: { sent: true } });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'dana@gmail.com', subject: '艾丽丝 邀请你使用 AEEIS', replyTo: 'owner@x2v.co' });
    expect(sent[0]!.text).toContain('请用这个 Google 账号（dana@gmail.com）登录：\nhttp://localhost:4323\n');

    fail = true;
    const again = await call(owner, 'POST', '/members/invites', { email: 'erin@gmail.com' });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toMatchObject({ email: 'erin@gmail.com', state: 'pending', mail: { sent: false, error: expect.stringContaining('535') } });
    expect((await call(owner, 'GET', '/members')).json().invites.map((item: { email: string }) => item.email)).toEqual(expect.arrayContaining(['dana@gmail.com', 'erin@gmail.com']));
  });

  it('sends no mail and says nothing about it when no mailer is set', async () => {
    const { session, call } = await setup();
    const owner = await session(OWNER);
    expect((await call(owner, 'GET', '/members')).json()).toMatchObject({ canInvite: true, inviteMail: false });
    const invited = await call(owner, 'POST', '/members/invites', { email: 'dana@gmail.com' });
    expect(invited.statusCode).toBe(201);
    expect(invited.json().mail).toBeUndefined();
  });

  it('refuses an uninvited, expired or revoked address, an address Google does not vouch for, and someone of another tenant', async () => {
    const { session, call, members, google: g, app: a } = await setup();
    const owner = await session(OWNER);
    const admin = { id: 'owner', tenantId: 'local', roles: ['owner', 'operator'] as const };

    expect((await g.signIn(a, { sub: '3001', email: 'stranger@gmail.com' })).status).toBe(403);

    // Expired: invited 15 days ago.
    await members.invite({ ...admin, roles: [...admin.roles] }, { email: 'late@gmail.com' }, new Date(Date.now() - 15 * 86_400_000));
    expect((await call(owner, 'GET', '/members')).json().invites).toMatchObject([{ email: 'late@gmail.com', state: 'expired' }]);
    expect((await g.signIn(a, { sub: '3002', email: 'late@gmail.com' })).status).toBe(403);

    // Revoked.
    const invite = (await call(owner, 'POST', '/members/invites', { email: 'gone@gmail.com' })).json();
    expect((await call(owner, 'DELETE', `/members/invites/${invite.inviteId}`)).statusCode).toBe(204);
    expect((await call(owner, 'DELETE', `/members/invites/${invite.inviteId}`)).statusCode).toBe(404);
    expect((await g.signIn(a, { sub: '3003', email: 'gone@gmail.com' })).status).toBe(403);

    // A company address on a personal Google account: Google verified it once, but does not vouch for it today.
    await call(owner, 'POST', '/members/invites', { email: 'pat@company.example' });
    expect((await g.signIn(a, { sub: '3004', email: 'pat@company.example' })).status).toBe(403);
    // The same address on the company's own Workspace account is fine.
    expect((await g.signIn(a, { sub: '3005', email: 'pat@company.example', hd: 'company.example' })).status).toBe(200);

    // Carol is listed in team-b; her session lands there, never in this tenant.
    const carol = await session(CAROL);
    expect((await call(carol, 'GET', '/status')).json()).toMatchObject({ principal: 'carol', tenantId: 'team-b' });
    // A team-b invitee is not admitted into this tenant either.
    const carolInvite = await call(carol, 'POST', '/members/invites', { email: 'erin@gmail.com' });
    expect(carolInvite.statusCode).toBe(201);
    const erin = await session({ sub: '3006', email: 'erin@gmail.com' });
    expect((await call(erin, 'GET', '/status')).json()).toMatchObject({ principal: 'google:3006', tenantId: 'team-b' });
    expect((await call(owner, 'GET', '/members')).json().members.map((m: { principalId: string }) => m.principalId)).not.toContain('google:3006');
  });

  it('inviting the same address again after it expired or was revoked starts a new invite that works', async () => {
    const { session, call, members, google: g, app: a } = await setup();
    const owner = await session(OWNER);
    const old = await members.invite({ id: 'owner', tenantId: 'local', roles: ['owner', 'operator'] }, { email: 'again@gmail.com' }, new Date(Date.now() - 20 * 86_400_000));
    expect((await g.signIn(a, { sub: '4001', email: 'again@gmail.com' })).status).toBe(403);
    const renewed = await call(owner, 'POST', '/members/invites', { email: 'again@gmail.com' });
    expect(renewed.statusCode).toBe(201);
    expect(renewed.json().inviteId).not.toBe(old.inviteId);
    // The new invite replaced the old one: one line on the page.
    expect((await call(owner, 'GET', '/members')).json().invites).toMatchObject([{ inviteId: renewed.json().inviteId, state: 'pending' }]);
    const again = await session({ sub: '4001', email: 'again@gmail.com' });
    expect((await call(again, 'GET', '/status')).json()).toMatchObject({ principal: 'google:4001', tenantId: 'local' });

    // Revoked, then invited again.
    const first = (await call(owner, 'POST', '/members/invites', { email: 'back@gmail.com' })).json();
    await call(owner, 'DELETE', `/members/invites/${first.inviteId}`);
    expect((await call(owner, 'POST', '/members/invites', { email: 'back@gmail.com' })).statusCode).toBe(201);
    expect((await g.signIn(a, { sub: '4002', email: 'back@gmail.com' })).status).toBe(200);
  });

  it('keeps one Google account in one tenant', async () => {
    const { session, call } = await setup();
    const owner = await session(OWNER), carol = await session(CAROL);
    // Invited by team-b first: this tenant cannot invite the same address while that invite is open.
    expect((await call(carol, 'POST', '/members/invites', { email: 'frank@gmail.com' })).statusCode).toBe(201);
    const taken = await call(owner, 'POST', '/members/invites', { email: 'frank@gmail.com' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toContain('另一个租户');
    const frank = await session({ sub: '5001', email: 'frank@gmail.com' });
    expect((await call(frank, 'GET', '/status')).json()).toMatchObject({ tenantId: 'team-b' });
    // A member of team-b cannot be invited here either.
    const member = await call(owner, 'POST', '/members/invites', { email: 'frank@gmail.com' });
    expect(member.statusCode).toBe(409);
    expect(member.json().error).toContain('另一个租户的成员');
    // Nor re-invited in its own tenant.
    expect((await call(carol, 'POST', '/members/invites', { email: 'frank@gmail.com' })).json().error).toContain('已经是这个租户的成员');

    // The same Google account showing up later with another invited address still lands in its own tenant.
    expect((await call(owner, 'POST', '/members/invites', { email: 'frank.alt@gmail.com' })).statusCode).toBe(201);
    const frankAgain = await session({ sub: '5001', email: 'frank.alt@gmail.com' });
    expect((await call(frankAgain, 'GET', '/status')).json()).toMatchObject({ principal: 'google:5001', tenantId: 'team-b' });
    expect((await call(owner, 'GET', '/members')).json().members.map((m: { principalId: string }) => m.principalId)).not.toContain('google:5001');
  });

  it('lets configuration win: listed addresses cannot be invited, and listed people cannot be managed here', async () => {
    const { session, call, google: g, app: a } = await setup();
    const owner = await session(OWNER);
    for (const email of ['bob@gmail.com', 'carol@gmail.com']) {
      const refused = await call(owner, 'POST', '/members/invites', { email });
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toContain('AEEIS_GOOGLE_USERS');
    }
    const bob = (await call(owner, 'GET', '/members')).json().members.find((m: { principalId: string }) => m.principalId === 'bob');
    expect(bob).toMatchObject({ configured: true, admin: false, status: 'active' });
    const promote = await call(owner, 'PUT', '/members/bob/admin', { admin: true });
    expect(promote.statusCode).toBe(409);
    expect(promote.json().error).toContain('按配置来');
    expect((await call(owner, 'PUT', '/members/owner/admin', { admin: false })).statusCode).toBe(409);
    // Their names can still be given, as in stage 3a.
    expect((await call(owner, 'PUT', '/members/bob', { displayName: '小鲍' })).statusCode).toBe(200);
    // A listed address still signs in by the list, whatever an index or invite says.
    const bobSession = await session(BOB);
    expect((await call(bobSession, 'GET', '/status')).json()).toMatchObject({ principal: 'bob', tenantId: 'local' });
    expect((await g.signIn(a, { ...BOB, email: 'bob@gmail.com' })).status).toBe(200);
  });

  it('makes and unmakes administrators, never the last one, and only administrators invite, rename or change roles', async () => {
    const { session, call } = await setup({ users: { 'owner@x2v.co': { id: 'owner', tenantId: 'local', roles: ['owner'] }, 'carol@gmail.com': users['carol@gmail.com']! } });
    // Without an operator, the owner of `local` is not an administrator: nobody can invite there yet.
    const owner = await session(OWNER);
    expect((await call(owner, 'POST', '/members/invites', { email: 'x@gmail.com' })).statusCode).toBe(403);
    expect((await call(owner, 'PUT', '/members/owner', { displayName: 'x' })).statusCode).toBe(403);

    // Carol administers team-b: invite two people, make one an administrator.
    const carol = await session(CAROL);
    await call(carol, 'POST', '/members/invites', { email: 'gina@gmail.com' });
    await call(carol, 'POST', '/members/invites', { email: 'hank@gmail.com' });
    const gina = await session({ sub: '6001', email: 'gina@gmail.com' });
    const hank = await session({ sub: '6002', email: 'hank@gmail.com' });
    expect((await call(hank, 'POST', '/members/invites', { email: 'y@gmail.com' })).statusCode).toBe(403);
    expect((await call(hank, 'PUT', '/members/google:6001', { displayName: 'x' })).statusCode).toBe(403);
    expect((await call(hank, 'PUT', '/members/google:6001/admin', { admin: true })).statusCode).toBe(403);

    const made = await call(carol, 'PUT', '/members/google:6001/admin', { admin: true });
    expect(made.statusCode).toBe(200);
    expect(made.json()).toMatchObject({ principalId: 'google:6001', admin: true });
    // The role reaches Gina's next request: she can now invite and name people.
    expect((await call(gina, 'GET', '/status')).json().roles).toEqual(['owner', 'admin']);
    expect((await call(gina, 'POST', '/members/invites', { email: 'ivy@gmail.com' })).statusCode).toBe(201);
    expect((await call(gina, 'PUT', '/members/google:6002', { displayName: '小汉' })).statusCode).toBe(200);
    // Carol (operator, listed) stays an administrator, so Gina can be unmade.
    expect((await call(gina, 'PUT', '/members/google:6001/admin', { admin: false })).json()).toMatchObject({ admin: false });
    expect((await call(gina, 'POST', '/members/invites', { email: 'jo@gmail.com' })).statusCode).toBe(403);
  });

  it('unmaking the last administrator is refused', async () => {
    const { session, call, members } = await setup({ users: { 'carol@gmail.com': users['carol@gmail.com']! }, allowedDomains: ['corp.example'], domainTenantId: 'corp', domainRoles: ['owner'] });
    await session({ sub: '7001', email: 'kim@corp.example', hd: 'corp.example' });
    const lee = await session({ sub: '7002', email: 'lee@corp.example', hd: 'corp.example' });
    // A tenant of domain sign-ins starts without an administrator; nobody there can make one.
    expect((await call(lee, 'PUT', '/members/google:7001/admin', { admin: true })).statusCode).toBe(403);
    const operator = { id: 'ops', tenantId: 'corp', roles: ['operator' as const] };
    await members.setAdmin(operator, 'google:7001', true);
    const kim = await session({ sub: '7001', email: 'kim@corp.example', hd: 'corp.example' });
    expect((await call(kim, 'PUT', '/members/google:7002/admin', { admin: true })).statusCode).toBe(200);
    expect((await call(lee, 'PUT', '/members/google:7001/admin', { admin: false })).statusCode).toBe(200);
    const last = await call(lee, 'PUT', '/members/google:7002/admin', { admin: false });
    expect(last.statusCode).toBe(409);
    expect(last.json().error).toContain('至少要留一位管理员');
    expect((await call(lee, 'GET', '/status')).json().roles).toContain('admin');
  });

  it('keeps member lists and invites inside their tenant', async () => {
    const { session, call } = await setup();
    const owner = await session(OWNER), carol = await session(CAROL);
    const mine = (await call(owner, 'POST', '/members/invites', { email: 'mia@gmail.com' })).json();
    await call(carol, 'POST', '/members/invites', { email: 'ned@gmail.com' });
    const forOwner = await call(owner, 'GET', '/members');
    const forCarol = await call(carol, 'GET', '/members');
    expect(forOwner.body).toContain('mia@gmail.com');
    expect(forOwner.body).not.toMatch(/ned@gmail|carol/);
    expect(forCarol.body).toContain('ned@gmail.com');
    expect(forCarol.body).not.toMatch(/mia@gmail|owner@x2v|bob@gmail/);
    // Another tenant's administrator cannot revoke or reach this tenant's invites or people.
    expect((await call(carol, 'DELETE', `/members/invites/${mine.inviteId}`)).statusCode).toBe(404);
    expect((await call(carol, 'PUT', '/members/bob/admin', { admin: true })).statusCode).toBe(404);
    expect((await call(owner, 'GET', '/members')).json().invites).toMatchObject([{ email: 'mia@gmail.com', state: 'pending' }]);
  });

  it('adds only active members of the tenant to a group', async () => {
    const { session, call, domain } = await setup();
    const owner = await session(OWNER), carol = await session(CAROL);
    await call(owner, 'POST', '/members/invites', { email: 'olga@gmail.com' });
    await session({ sub: '8001', email: 'olga@gmail.com' });
    await call(carol, 'POST', '/members/invites', { email: 'pia@gmail.com' });
    await session({ sub: '8002', email: 'pia@gmail.com' });
    void carol;
    const room = await domain.createRoom({ title: '群', description: '群聊' }, undefined, 'owner', 'local');
    expect((await call(owner, 'POST', `/rooms/${room.id}/members`, { principalId: 'google:8001', role: 'editor' })).statusCode).toBe(200);
    expect((await call(owner, 'POST', `/rooms/${room.id}/members`, { principalId: 'bob', role: 'editor' })).statusCode).toBe(200);
    // Someone of another tenant, or a Google identity nobody invited, is not a person here.
    expect((await call(owner, 'POST', `/rooms/${room.id}/members`, { principalId: 'google:8002', role: 'editor' })).statusCode).toBe(409);
    expect((await call(owner, 'POST', `/rooms/${room.id}/members`, { principalId: 'google:9999', role: 'editor' })).statusCode).toBe(409);
  });
});

/** An index whose next writes fail, as a database outage between two writes would. */
class FlakyIndex extends InMemoryMemberIndex {
  failAccount = 0;
  failAddress = 0;
  override async updateAccount(...args: Parameters<InMemoryMemberIndex['updateAccount']>) {
    if (this.failAccount > 0) { this.failAccount -= 1; throw new Error('index unavailable'); }
    return super.updateAccount(...args);
  }
  override async updateAddress(...args: Parameters<InMemoryMemberIndex['updateAddress']>) {
    if (this.failAddress > 0) { this.failAddress -= 1; throw new Error('index unavailable'); }
    return super.updateAddress(...args);
  }
}

describe('Review fixes (stage 4a)', () => {
  it('someone taken off the list can be invited back, and signs in again as the same person', async () => {
    const store = new InMemoryTenantMemberStore(), index = new InMemoryMemberIndex();
    const first = await setup({}, { store, index });
    await first.session(BOB);
    expect(await index.account('1002')).toMatchObject({ via: 'listed', principalId: 'bob' });

    // Bob leaves AEEIS_GOOGLE_USERS and the deployment restarts.
    const { 'bob@gmail.com': _bob, ...withoutBob } = users;
    const second = await setup({ users: withoutBob }, { store, index });
    expect((await second.google.signIn(second.app, BOB)).status).toBe(403);
    const owner = await second.session(OWNER);
    const invited = await second.call(owner, 'POST', '/members/invites', { email: 'bob@gmail.com' });
    expect(invited.statusCode, invited.body).toBe(201);
    const bob = await second.session(BOB);
    // Same tenant, same id: Bob's conversations and Bots are still his.
    expect((await second.call(bob, 'GET', '/status')).json()).toMatchObject({ principal: 'bob', tenantId: 'local', roles: ['owner'] });
    expect(await index.account('1002')).toMatchObject({ via: 'invite', principalId: 'bob', tenantId: 'local' });
    expect((await second.call(owner, 'GET', '/members')).json().members.find((m: { principalId: string }) => m.principalId === 'bob')).toMatchObject({ source: 'invite', configured: false });
    // As an invited member Bob can now be made an administrator from the page.
    expect((await second.call(owner, 'PUT', '/members/bob/admin', { admin: true })).statusCode).toBe(200);
    expect((await second.call(bob, 'GET', '/status')).json().roles).toEqual(['owner', 'admin']);
  });

  it('someone taken off the list whose domain is allowed signs in through the domain as the same person', async () => {
    const store = new InMemoryTenantMemberStore(), index = new InMemoryMemberIndex();
    const pat = { sub: '1500', email: 'pat@corp.example', hd: 'corp.example' };
    const first = await setup({ users: { ...users, 'pat@corp.example': { id: 'pat', tenantId: 'corp', roles: ['owner'] } } }, { store, index });
    await first.session(pat);
    const second = await setup({ allowedDomains: ['corp.example'], domainTenantId: 'corp' }, { store, index });
    const session = await second.session(pat);
    expect((await second.call(session, 'GET', '/status')).json()).toMatchObject({ principal: 'pat', tenantId: 'corp' });
    expect(await index.account('1500')).toMatchObject({ via: 'domain', principalId: 'pat' });
  });

  it('a failed index write is repaired by doing it again, or by the next sign-in', async () => {
    const index = new FlakyIndex();
    const { session, call, google: g, app: a } = await setup({}, { index });
    const carol = await session(CAROL);
    await call(carol, 'POST', '/members/invites', { email: 'gina@gmail.com' });
    const gina = await session({ sub: '6001', email: 'gina@gmail.com' });

    index.failAccount = 1;
    expect((await call(carol, 'PUT', '/members/google:6001/admin', { admin: true })).statusCode).toBe(500);
    // The record changed, the index did not: Gina is not an administrator yet.
    expect((await call(gina, 'GET', '/status')).json().roles).toEqual(['owner']);
    // Doing it again brings the index in step.
    expect((await call(carol, 'PUT', '/members/google:6001/admin', { admin: true })).statusCode).toBe(200);
    expect((await call(gina, 'GET', '/status')).json().roles).toEqual(['owner', 'admin']);
    // So does a sign-in, in the other direction.
    index.failAccount = 1;
    expect((await call(carol, 'PUT', '/members/google:6001/admin', { admin: false })).statusCode).toBe(500);
    expect((await g.signIn(a, { sub: '6001', email: 'gina@gmail.com' })).status).toBe(200);
    expect(await index.account('6001')).toMatchObject({ roles: [] });

    // A join whose last index write failed: the next sign-in finishes it.
    await call(carol, 'POST', '/members/invites', { email: 'hank@gmail.com' });
    index.failAddress = 1;
    expect((await g.signIn(a, { sub: '6002', email: 'hank@gmail.com' })).status).toBe(503);
    expect((await g.signIn(a, { sub: '6002', email: 'hank@gmail.com' })).status).toBe(200);
    expect((await call(carol, 'GET', '/members')).json().invites).toEqual([]);
    expect(await index.address(addressKey('hank@gmail.com'))).toMatchObject({ status: 'member', principalId: 'google:6002', tenantId: 'team-b' });
    // A join that failed before the account row: the invite is still open and the next sign-in joins.
    await call(carol, 'POST', '/members/invites', { email: 'ivy@gmail.com' });
    index.failAccount = 1;
    expect((await g.signIn(a, { sub: '6003', email: 'ivy@gmail.com' })).status).toBe(503);
    expect((await g.signIn(a, { sub: '6003', email: 'ivy@gmail.com' })).status).toBe(200);
    expect((await call(carol, 'GET', '/members')).json().invites).toEqual([]);
  });

  it('refuses inviting an address of an allowed Workspace domain into another tenant', async () => {
    const { session, call, members } = await setup({ allowedDomains: ['corp.example'], domainTenantId: 'corp' });
    const owner = await session(OWNER);
    const refused = await call(owner, 'POST', '/members/invites', { email: 'kim@corp.example' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain('允许域名登录');
    // The domain's own tenant may.
    await expect(members.invite({ id: 'ops', tenantId: 'corp', roles: ['operator'] }, { email: 'kim@corp.example' })).resolves.toMatchObject({ state: 'pending' });
    // And Kim lands in the domain's tenant.
    expect((await call(await session({ sub: '7100', email: 'kim@corp.example', hd: 'corp.example' }), 'GET', '/status')).json()).toMatchObject({ tenantId: 'corp' });
  });

  it('keeps the last administrator across two instances sharing a store', async () => {
    const store = new InMemoryTenantMemberStore(), index = new InMemoryMemberIndex();
    const at = new Date().toISOString();
    for (const id of ['google:1', 'google:2']) await store.update('corp', id, () => ({ tenantId: 'corp', principalId: id, via: 'invite', status: 'active', roles: ['admin'], updatedAt: at }));
    const one = new TenantMembers(store, [], undefined, { index }), two = new TenantMembers(store, [], undefined, { index });
    const x = { id: 'google:1', tenantId: 'corp', roles: ['owner' as const, 'admin' as const] }, y = { id: 'google:2', tenantId: 'corp', roles: ['owner' as const, 'admin' as const] };
    const results = await Promise.allSettled([one.setAdmin(x, 'google:2', false), two.setAdmin(y, 'google:1', false)]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await store.list('corp')).filter(record => record.roles?.includes('admin'))).toHaveLength(1);
  });
});

describe('Sign-in index and records (stage 4a)', () => {
  it('stores no plain address or name in the index, only hashes and ids', async () => {
    const { session, call, index } = await setup({ allowedDomains: ['corp.example'], domainTenantId: 'corp' });
    const owner = await session(OWNER);
    await call(owner, 'POST', '/members/invites', { email: 'quinn@gmail.com', displayName: '昆' });
    await session({ sub: '9001', email: 'quinn@gmail.com', name: 'Quinn Q' });
    await call(owner, 'POST', '/members/invites', { email: 'rae@gmail.com' });
    await session({ sub: '9002', email: 'sam@corp.example', hd: 'corp.example', name: 'Sam S' });
    const stored = JSON.stringify(index.snapshot());
    for (const text of ['quinn', 'Quinn', 'rae@', 'sam@', 'Sam S', 'owner@', '@gmail', 'corp.example', 'x2v', '昆']) expect(stored).not.toContain(text);
    expect(stored).toContain(addressKey('quinn@gmail.com'));
    expect(await index.address(addressKey('rae@gmail.com'))).toMatchObject({ tenantId: 'local', status: 'invited' });
    expect(await index.account('9001')).toMatchObject({ tenantId: 'local', principalId: 'google:9001', via: 'invite', status: 'active', roles: [] });
    expect(await index.account('9002')).toMatchObject({ tenantId: 'corp', principalId: 'google:9002', via: 'domain', status: 'active' });
    expect(await index.account('1001')).toMatchObject({ tenantId: 'local', principalId: 'owner', via: 'listed', roles: ['admin'] });
  });

  it('gives people already on the list an active record at startup, an operator becomes an administrator, and a domain sign-in becomes a member', async () => {
    const { session, call, members } = await setup({ allowedDomains: ['corp.example'], domainTenantId: 'local', domainRoles: ['owner'] });
    const owner = await session(OWNER);
    const records = (await call(owner, 'GET', '/members')).json().members;
    expect(records.find((m: { principalId: string }) => m.principalId === 'owner')).toMatchObject({ admin: true, status: 'active', configured: true });
    expect(records.find((m: { principalId: string }) => m.principalId === 'bob')).toMatchObject({ admin: false, status: 'active', configured: true });
    expect(await members.status('local', 'owner')).toEqual({ status: 'active' });
    expect(await members.status('team-b', 'owner')).toBeUndefined();

    await session({ sub: '9100', email: 'tom@corp.example', hd: 'corp.example' });
    expect((await call(owner, 'GET', '/members')).json().members.find((m: { principalId: string }) => m.principalId === 'google:9100')).toMatchObject({ source: 'domain', status: 'active', configured: false });
    // Domain members can be made administrators like invited ones.
    expect((await call(owner, 'PUT', '/members/google:9100/admin', { admin: true })).json()).toMatchObject({ admin: true });
  });

  it('refuses admin as a configured role', () => {
    expect(() => principalTokensSchema.parse({ t: { id: 'x', tenantId: 'local', roles: ['admin'] } })).toThrow();
  });

  it('persists invites, records and the index in JSON files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aeeis-invites-'));
    const admin = { id: 'owner', tenantId: 'local', roles: ['owner' as const, 'operator' as const] };
    const first = new TenantMembers(new JsonTenantMemberStore(join(dir, 'members.json')), [], undefined, { index: new JsonMemberIndex(join(dir, 'index.json')) });
    const invite = await first.invite(admin, { email: 'uma@gmail.com', displayName: '乌玛' });
    expect(await first.acceptInvite({ sub: '9200', email: 'uma@gmail.com' })).toMatchObject({ principalId: 'google:9200' });
    await first.invite(admin, { email: 'val@gmail.com' });
    const second = new TenantMembers(new JsonTenantMemberStore(join(dir, 'members.json')), [], undefined, { index: new JsonMemberIndex(join(dir, 'index.json')) });
    expect(await second.account('9200')).toMatchObject({ tenantId: 'local', principalId: 'google:9200' });
    expect(await second.find(admin, 'google:9200')).toMatchObject({ name: '乌玛', source: 'invite' });
    expect((await second.invites(admin)).map(item => item.email)).toEqual(['val@gmail.com']);
    expect(invite.inviteId).toMatch(/^inv_/);
    const raw = await readFile(join(dir, 'index.json'), 'utf8');
    expect(raw).not.toMatch(/uma|val@|乌玛/);
  });
});
