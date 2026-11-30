import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { applyRowLevelSecurity, createPostgresPool, withSystemScope, withTenantScope } from '../src/adapters/postgres-pool.js';
import { PostgresMemberIndex, addressKey } from '../src/member-index.js';
import { MemberProblem, PostgresTenantMemberStore, TenantMembers } from '../src/tenant-members.js';
import type { Principal } from '../src/security/principal.js';
import { isolatedPostgres } from './support/postgres.js';

const databaseUrl = process.env.AEEIS_TEST_DATABASE_URL;
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!().catch(() => undefined); });

const adminA: Principal = { id: 'alice', tenantId: 'team-a', roles: ['owner', 'operator'] };
const adminB: Principal = { id: 'carol', tenantId: 'team-b', roles: ['owner', 'operator'] };

async function database() {
  const db = await isolatedPostgres(databaseUrl!);
  cleanup.push(() => db.close());
  return db;
}

describe('PostgreSQL members, invites and the sign-in index (stage 4a)', () => {
  it.skipIf(!databaseUrl)('invites, joins by Google account, re-invites after expiry, and keeps no plain address in the index', async () => {
    const db = await database();
    const store = new PostgresTenantMemberStore(db.url), index = new PostgresMemberIndex(db.url);
    const otherStore = new PostgresTenantMemberStore(db.url), otherIndex = new PostgresMemberIndex(db.url);
    cleanup.push(async () => { await store.close(); await index.close(); await otherStore.close(); await otherIndex.close(); });
    await Promise.all([store.init(), index.init(), otherStore.init(), otherIndex.init()]);
    const members = new TenantMembers(store, [], undefined, { index, cacheTtlMs: 0 });
    // A second API process over the same database.
    const elsewhere = new TenantMembers(otherStore, [], undefined, { index: otherIndex, cacheTtlMs: 0 });

    const invite = await members.invite(adminA, { email: 'Dana@Gmail.com', displayName: '达娜' });
    expect(invite).toMatchObject({ email: 'dana@gmail.com', state: 'pending' });
    expect(await elsewhere.acceptInvite({ sub: '2001', email: 'stranger@gmail.com' })).toBeUndefined();
    expect(await elsewhere.acceptInvite({ sub: '2001', email: 'dana@gmail.com', name: 'Dana G' })).toMatchObject({ tenantId: 'team-a', principalId: 'google:2001', via: 'invite', status: 'active' });
    // Used once: the address now belongs to a member.
    expect(await members.acceptInvite({ sub: '2002', email: 'dana@gmail.com' })).toBeUndefined();
    expect(await members.account('2001')).toMatchObject({ tenantId: 'team-a', principalId: 'google:2001' });
    expect(await members.find(adminA, 'google:2001')).toMatchObject({ name: '达娜', googleName: 'Dana G', source: 'invite', status: 'active', admin: false });
    expect(await members.invites(adminA)).toEqual([]);
    await expect(elsewhere.invite(adminB, { email: 'dana@gmail.com' })).rejects.toThrow(/另一个租户的成员/);

    // Expired, then invited again.
    await members.invite(adminA, { email: 'late@gmail.com' }, new Date(Date.now() - 15 * 86_400_000));
    expect(await members.acceptInvite({ sub: '2003', email: 'late@gmail.com' })).toBeUndefined();
    // Another tenant may invite an address whose invite here expired.
    const theirs = await elsewhere.invite(adminB, { email: 'late@gmail.com' });
    await expect(members.invite(adminA, { email: 'late@gmail.com' })).rejects.toThrow(/另一个租户邀请/);
    expect(await elsewhere.revokeInvite(adminB, theirs.inviteId)).toBe(true);
    await members.invite(adminA, { email: 'late@gmail.com' });
    expect(await members.acceptInvite({ sub: '2003', email: 'late@gmail.com' })).toMatchObject({ tenantId: 'team-a' });

    // Administrators: make and unmake, through either process.
    expect(await elsewhere.setAdmin(adminA, 'google:2001', true)).toMatchObject({ admin: true });
    expect(await members.account('2001')).toMatchObject({ roles: ['admin'] });
    await elsewhere.setAdmin(adminA, 'google:2001', false);

    const raw = new pg.Pool({ connectionString: db.url }); cleanup.push(() => raw.end());
    const rows = (await raw.query('SELECT kind, key, tenant_id, state FROM aeeis_member_index ORDER BY kind, key')).rows;
    expect(rows.map(row => row.kind).sort()).toEqual(['account', 'account', 'address', 'address']);
    expect(JSON.stringify(rows)).not.toMatch(/dana|late@|gmail|达娜|Dana/i);
    expect(rows.find(row => row.key === addressKey('dana@gmail.com'))).toMatchObject({ kind: 'address', tenant_id: 'team-a', state: { status: 'member', principalId: 'google:2001' } });
  });

  it.skipIf(!databaseUrl)('lets only one of two tenants inviting the same address at once win', async () => {
    const db = await database();
    const stores = [new PostgresTenantMemberStore(db.url), new PostgresTenantMemberStore(db.url)];
    const indexes = [new PostgresMemberIndex(db.url), new PostgresMemberIndex(db.url)];
    cleanup.push(async () => { for (const item of [...stores, ...indexes]) await item.close(); });
    await Promise.all([...stores, ...indexes].map(item => item.init()));
    const a = new TenantMembers(stores[0]!, [], undefined, { index: indexes[0]! });
    const b = new TenantMembers(stores[1]!, [], undefined, { index: indexes[1]! });
    for (let round = 0; round < 5; round += 1) {
      const email = `race${round}@gmail.com`;
      const results = await Promise.allSettled([a.invite(adminA, { email }), b.invite(adminB, { email })]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const refused = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
      expect(refused.reason).toBeInstanceOf(MemberProblem);
    }
    // Two sign-ins of the same new account with two invited addresses: one tenant only.
    await a.invite(adminA, { email: 'twin.a@gmail.com' });
    await b.invite(adminB, { email: 'twin.b@gmail.com' });
    const joined = await Promise.all([a.acceptInvite({ sub: '7777', email: 'twin.a@gmail.com' }), b.acceptInvite({ sub: '7777', email: 'twin.b@gmail.com' })]);
    expect(joined.filter(Boolean)).toHaveLength(1);
    expect(await a.account('7777')).toEqual(joined.find(Boolean));
  });

  it.skipIf(!databaseUrl)('keeps the last administrator across two API processes', async () => {
    const db = await database();
    const stores = [new PostgresTenantMemberStore(db.url), new PostgresTenantMemberStore(db.url)];
    const indexes = [new PostgresMemberIndex(db.url), new PostgresMemberIndex(db.url)];
    cleanup.push(async () => { for (const item of [...stores, ...indexes]) await item.close(); });
    await Promise.all([...stores, ...indexes].map(item => item.init()));
    for (let round = 0; round < 5; round += 1) {
      const tenant = `corp-${round}`, at = new Date().toISOString();
      for (const id of ['google:1', 'google:2']) await stores[0]!.update(tenant, id, () => ({ tenantId: tenant, principalId: id, via: 'invite', status: 'active', roles: ['admin'], updatedAt: at }));
      const one = new TenantMembers(stores[0]!, [], undefined, { index: indexes[0]! }), two = new TenantMembers(stores[1]!, [], undefined, { index: indexes[1]! });
      const x: Principal = { id: 'google:1', tenantId: tenant, roles: ['owner', 'admin'] }, y: Principal = { id: 'google:2', tenantId: tenant, roles: ['owner', 'admin'] };
      const results = await Promise.allSettled([one.setAdmin(x, 'google:2', false), two.setAdmin(y, 'google:1', false)]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect((await stores[1]!.list(tenant)).filter(record => record.roles?.includes('admin'))).toHaveLength(1);
    }
  });

  it.skipIf(!databaseUrl)('keeps invites in their tenant under row-level security, and reads the index as the system', async () => {
    const db = await database();
    const admin = new pg.Pool({ connectionString: databaseUrl });
    const role = `aeeis_app_${randomBytes(6).toString('hex')}`, password = randomBytes(12).toString('hex');
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    const appUrl = new URL(db.url); appUrl.username = role; appUrl.password = password;
    const previous = process.env.AEEIS_DATABASE_MIGRATION_URL;
    process.env.AEEIS_DATABASE_MIGRATION_URL = db.url;
    cleanup.push(async () => {
      if (previous === undefined) delete process.env.AEEIS_DATABASE_MIGRATION_URL; else process.env.AEEIS_DATABASE_MIGRATION_URL = previous;
      await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    });
    const store = new PostgresTenantMemberStore(appUrl.toString()), index = new PostgresMemberIndex(appUrl.toString());
    cleanup.push(async () => { await store.close(); await index.close(); });
    await store.init(); await index.init();
    const owner = new pg.Pool({ connectionString: db.url }); cleanup.push(() => owner.end());
    const secured = (await applyRowLevelSecurity(owner, role)).secured;
    expect(secured).toEqual(expect.arrayContaining(['aeeis_tenant_members', 'aeeis_tenant_invites']));
    expect(secured).not.toContain('aeeis_member_index');
    const members = new TenantMembers(store, [], undefined, { index, cacheTtlMs: 0 });

    // Each administrator works inside the tenant of the request.
    const mine = await withTenantScope('team-a', () => members.invite(adminA, { email: 'mia@gmail.com' }));
    await withTenantScope('team-b', () => members.invite(adminB, { email: 'ned@gmail.com' }));
    expect((await withTenantScope('team-a', () => members.invites(adminA))).map(item => item.email)).toEqual(['mia@gmail.com']);
    // A query that names another tenant sees nothing there.
    expect(await withTenantScope('team-b', () => store.listInvites('team-a'))).toEqual([]);
    expect(await withTenantScope('team-b', () => store.getInvite('team-a', mine.inviteId))).toBeUndefined();
    await expect(withTenantScope('team-b', () => store.updateInvite('team-a', mine.inviteId, current => ({ ...(current ?? { tenantId: 'team-a', inviteId: mine.inviteId, email: 'mia@gmail.com', invitedBy: 'carol', invitedAt: mine.invitedAt, expiresAt: mine.expiresAt }), status: 'revoked', updatedAt: new Date().toISOString() })))).rejects.toThrow(/row-level security/);
    // Sign-in runs before any tenant is known: the index and the inviting tenant's store are used as the system.
    expect(await withTenantScope('team-b', () => members.acceptInvite({ sub: '8001', email: 'mia@gmail.com' }))).toMatchObject({ tenantId: 'team-a', principalId: 'google:8001' });
    expect((await withTenantScope('team-a', () => members.list(adminA))).map(item => item.principalId)).toContain('google:8001');
    expect((await withTenantScope('team-b', () => members.list(adminB))).map(item => item.principalId)).not.toContain('google:8001');
    const scoped = createPostgresPool(appUrl.toString()); cleanup.push(() => scoped.end());
    expect((await withTenantScope('team-b', () => scoped.query('SELECT tenant_id FROM aeeis_tenant_invites'))).rows).toEqual([{ tenant_id: 'team-b' }]);
    expect((await withSystemScope(() => scoped.query('SELECT count(*)::int AS n FROM aeeis_tenant_invites'))).rows).toEqual([{ n: 2 }]);
  });
});
