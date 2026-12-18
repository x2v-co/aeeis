import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import {
  CredentialProblem, CredentialVault, DEFAULT_BLOCKED_PATHS, InMemoryCredentialStore, decideUse, ineligibility, isBlocked, maskUsername,
  normalizeSecret, parseVaultKeys, takeVaultEnvironment, vaultCipher, vaultFromEnv, type Credential, type CredentialGrant, type RunUseContext,
} from '../src/credential-vault.js';
import { RedactionTable, valueForms } from '../src/credential-redaction.js';
import { buildApp } from '../src/runtime/http.js';

const alice = { owner: 'alice', tenantId: 'team-a' };
const bob = { owner: 'bob', tenantId: 'team-a' };
const PASSWORD = 'Sup3r-Secret-Pa55';
function setup(bots: Record<string, string[]> = { alice: ['bot-a', 'bot-b'], bob: ['bot-z'] }, rooms: Record<string, string[]> = { alice: ['room-1'] }) {
  const store = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
  let clock = Date.parse('2026-12-05T10:00:00Z');
  const vault = new CredentialVault(store, {
    ownedBotIds: async scope => bots[scope.owner] ?? [], now: () => new Date(clock += 1000),
    activeRooms: async (_tenantId, principal) => (rooms[principal] ?? []).map(id => ({ id, title: `群 ${id}` })),
  });
  return { store, vault, rooms };
}
const login = (extra: Record<string, unknown> = {}) => ({ label: 'GitHub 工作号', origins: ['https://github.com'], username: 'alice@example.com', password: PASSWORD, ...extra });
const privateRun = (extra: Partial<RunUseContext> = {}): RunUseContext => ({ tenantId: 'team-a', runId: 'run-1', botId: 'bot-a', botOwner: 'alice', requester: 'alice', ...extra });

describe('values (§8)', () => {
  it('keeps spaces, drops pasted line breaks and a BOM, and refuses what cannot be hidden reliably', () => {
    expect(normalizeSecret('﻿abcdefgh\r\n')).toEqual({ value: 'abcdefgh', edgeSpaces: false });
    expect(normalizeSecret('\r\nabcdefgh ')).toEqual({ value: 'abcdefgh ', edgeSpaces: true });
    expect(() => normalizeSecret('abcdefg')).toThrow(CredentialProblem);
    expect(() => normalizeSecret('abcd\tefgh')).toThrow('控制字符');
    expect(() => normalizeSecret('abcd\nefgh')).toThrow('控制字符');
    expect(() => normalizeSecret('x'.repeat(8 * 1024 + 1))).toThrow('8 KB');
    expect(normalizeSecret('密码密码密码密码').value).toHaveLength(8);
  });
  it('masks usernames enough to tell accounts apart', () => {
    expect(maskUsername('alice@example.com')).toBe('al***@ex***.com');
    expect(maskUsername('a@b.io')).toBe('a***@b***.io');
    expect(maskUsername('octocat')).toBe('oc***');
  });
});

describe('the vault (§3, §4, §10)', () => {
  it('stores sealed, lists without the username or value, and never shows a password', async () => {
    const { store, vault } = setup();
    const created = await vault.create(alice, login({ totp: 'JBSW Y3DP EHPK 3PXP JBSW Y3DP' }));
    expect(created).toMatchObject({ label: 'GitHub 工作号', usernameHint: 'al***@ex***.com', hasTotp: true, status: 'active', policy: { approval: 'first_use', bots: [], rooms: [] } });
    expect(created.policy.blockedPaths).toEqual([...DEFAULT_BLOCKED_PATHS]);
    const listed = JSON.stringify(await vault.list(alice));
    for (const plain of [PASSWORD, 'alice@example.com', 'JBSWY3DP']) {
      expect(listed).not.toContain(plain);
      expect(store.dump()).not.toContain(plain);
    }
    expect(store.dump()).not.toContain('GitHub 工作号');
    expect((await store.secret('team-a', created.id))?.secret).toEqual({ kind: 'login', username: 'alice@example.com', password: PASSWORD, totp: 'JBSWY3DPEHPK3PXPJBSWY3DP' });
    expect(await vault.list(bob)).toEqual([]);
    for (const attempt of [vault.update(bob, created.id, { label: 'x' }), vault.remove(bob, created.id), vault.uses(bob, created.id), vault.grants(bob, created.id)]) {
      await expect(attempt).rejects.toMatchObject({ status: 404 });
    }
    expect((await vault.uses(alice, created.id)).map(use => use.action)).toEqual(['create']);
  });

  it('asks before keeping edge spaces, refuses others’ Bots and bad origins', async () => {
    const { store, vault } = setup();
    await expect(vault.create(alice, login({ password: ` ${PASSWORD} ` }))).rejects.toMatchObject({ code: 'edge_spaces' });
    const spaced = await vault.create(alice, login({ password: `${PASSWORD} `, confirmEdgeSpaces: true }));
    expect((await store.secret('team-a', spaced.id))?.secret.password).toBe(`${PASSWORD} `);
    await expect(vault.create(alice, login({ policy: { bots: ['bot-z'] } }))).rejects.toThrow('只能选你自己的 Bot');
    for (const origin of ['http://github.com', 'https://github.com/login', 'github.com', 'https://user:pw@github.com']) {
      await expect(vault.create(alice, login({ origins: [origin] }))).rejects.toThrow();
    }
    await expect(vault.create(alice, login({ password: 'short' }))).rejects.toMatchObject({ status: 400 });
    await expect(vault.create(alice, login({ policy: { blockedPaths: ['settings'] } }))).rejects.toThrow();
  });

  it('drops permissions when the origins change, and lasting ones when approval becomes each_run (§3, §7)', async () => {
    const { store, vault } = setup();
    const created = await vault.create(alice, login());
    const lasting = await vault.grant(alice, created.id, privateRun(), 'lasting');
    const once = await vault.grant(alice, created.id, privateRun({ runId: 'run-2' }), 'run');
    await vault.update(alice, created.id, { policy: { approval: 'each_run' } });
    let grants = await vault.grants(alice, created.id);
    expect(grants.find(grant => grant.id === lasting.id)?.revokedAt).toBeDefined();
    expect(grants.find(grant => grant.id === once.id)?.revokedAt).toBeUndefined();
    await vault.update(alice, created.id, { label: '改个名字', policy: { approval: 'each_run' } });
    grants = await vault.grants(alice, created.id);
    expect(grants.find(grant => grant.id === once.id)?.revokedAt).toBeUndefined();
    await vault.update(alice, created.id, { origins: ['https://github.com', 'https://gist.github.com'] });
    grants = await vault.grants(alice, created.id);
    expect(grants.every(grant => grant.revokedAt)).toBe(true);
    // Origins in another order are the same origins.
    const again = await vault.grant(alice, created.id, privateRun({ runId: 'run-3' }), 'run');
    await vault.update(alice, created.id, { origins: ['https://gist.github.com', 'https://github.com'] });
    expect((await vault.grants(alice, created.id)).find(grant => grant.id === again.id)?.revokedAt).toBeUndefined();
    expect((await store.get('team-a', created.id))?.label).toBe('改个名字');
  });

  it('takes away the permission of a Bot that leaves the list, so putting it back asks again (§7)', async () => {
    const { vault } = setup();
    const created = await vault.create(alice, login());
    await vault.grant(alice, created.id, privateRun(), 'lasting');
    const forB = await vault.grant(alice, created.id, privateRun({ botId: 'bot-b' }), 'lasting');
    await vault.update(alice, created.id, { policy: { bots: ['bot-b'] } });
    await vault.update(alice, created.id, { policy: { bots: [] } });
    expect(await vault.check(privateRun(), created.id)).toMatchObject({ ok: false, needsApproval: true });
    expect(await vault.check(privateRun({ botId: 'bot-b' }), created.id)).toEqual({ ok: true, via: 'lasting' });
    expect((await vault.grants(alice, created.id)).find(grant => grant.id === forB.id)?.revokedAt).toBeUndefined();
  });

  it('names the Bot on the use when the owner revokes its permission', async () => {
    const { vault } = setup();
    const created = await vault.create(alice, login());
    const forB = await vault.grant(alice, created.id, privateRun({ botId: 'bot-b' }), 'lasting');
    await vault.revokeGrant(alice, created.id, forB.id);
    expect((await vault.uses(alice, created.id))[0]).toMatchObject({ action: 'revoke', actor: 'alice', botId: 'bot-b' });
  });

  it('keeps the policy fields a change leaves out', async () => {
    const { store, vault } = setup();
    const created = await vault.create(alice, login({ policy: { bots: ['bot-b'], blockedPaths: ['/admin'] } }));
    await vault.update(alice, created.id, { policy: { approval: 'each_run' } });
    expect((await store.get('team-a', created.id))?.policy).toEqual({ bots: ['bot-b'], rooms: [], approval: 'each_run', blockedPaths: ['/admin'] });
    await vault.update(alice, created.id, { label: '只改名字' });
    expect((await store.get('team-a', created.id))?.policy).toEqual({ bots: ['bot-b'], rooms: [], approval: 'each_run', blockedPaths: ['/admin'] });
    await vault.update(alice, created.id, { policy: { blockedPaths: [] } });
    expect((await store.get('team-a', created.id))?.policy).toEqual({ bots: ['bot-b'], rooms: [], approval: 'each_run', blockedPaths: [] });
  });

  it('gives a lasting permission only under first_use', async () => {
    const { vault } = setup();
    const created = await vault.create(alice, login({ policy: { approval: 'each_run' } }));
    await expect(vault.grant(alice, created.id, privateRun(), 'lasting')).rejects.toMatchObject({ status: 409 });
    expect((await vault.grant(alice, created.id, privateRun(), 'run')).scope).toBe('run');
    await vault.update(alice, created.id, { policy: { approval: 'auto' } });
    await expect(vault.grant(alice, created.id, privateRun(), 'lasting')).rejects.toMatchObject({ status: 409 });
  });

  it('names only groups the owner is in now, and keeps one they left without letting it work (§7, 6b)', async () => {
    const { vault, rooms } = setup();
    expect(await vault.rooms(alice)).toEqual([{ id: 'room-1', title: '群 room-1' }]);
    await expect(vault.create(alice, login({ policy: { rooms: ['room-2'] } }))).rejects.toThrow('只能选你现在在的群');
    const created = await vault.create(alice, login({ policy: { rooms: ['room-1'] } }));
    expect(created.policy.rooms).toEqual(['room-1']);
    const key = await vault.create(alice, { kind: 'api_key', label: 'Key', origin: 'https://api.github.com', value: 'k'.repeat(20), policy: { rooms: ['room-1'] } });
    rooms.alice = [];
    // Left: still listed and kept on other edits, but a group they are not in cannot be added.
    expect((await vault.update(alice, created.id, { policy: { rooms: ['room-1'], approval: 'each_run' } })).policy.rooms).toEqual(['room-1']);
    expect((await vault.update(alice, key.id, { policy: { rooms: ['room-1'] } })).policy.rooms).toEqual(['room-1']);
    await expect(vault.update(alice, created.id, { policy: { rooms: ['room-1', 'room-2'] } })).rejects.toThrow('只能选你现在在的群');
    expect((await vault.update(alice, created.id, { policy: { rooms: [] } })).policy.rooms).toEqual([]);
    // Without a way to read groups, none can be named or used.
    const bare = new CredentialVault(new InMemoryCredentialStore(vaultCipher(randomBytes(32))), { ownedBotIds: async () => [] });
    await expect(bare.rooms(alice)).rejects.toMatchObject({ status: 503 });
    await expect(bare.create(alice, login({ policy: { rooms: ['room-1'] } }))).rejects.toMatchObject({ status: 503 });
  });

  it('changes the value under a new version and keeps what was not changed', async () => {
    const { store, vault } = setup();
    const created = await vault.create(alice, login({ totp: 'JBSWY3DPEHPK3PXP' }));
    const updated = await vault.update(alice, created.id, { password: 'An0ther-Secret-Value' });
    expect((await store.get('team-a', created.id))?.version).toBe(2);
    expect((await store.secret('team-a', created.id))?.secret).toEqual({ kind: 'login', username: 'alice@example.com', password: 'An0ther-Secret-Value', totp: 'JBSWY3DPEHPK3PXP' });
    expect(updated.hasTotp).toBe(true);
    const removedTotp = await vault.update(alice, created.id, { totp: null, username: 'octocat' });
    expect(removedTotp).toMatchObject({ hasTotp: false, usernameHint: 'oc***' });
    expect((await store.secret('team-a', created.id))?.secret).toEqual({ kind: 'login', username: 'octocat', password: 'An0ther-Secret-Value' });
  });

  it('deletes with its permissions and keeps the record of uses', async () => {
    const { store, vault } = setup();
    const created = await vault.create(alice, login());
    await vault.grant(alice, created.id, privateRun(), 'lasting');
    await vault.remove(alice, created.id);
    expect(await store.get('team-a', created.id)).toBeUndefined();
    expect(await store.grants('team-a', created.id)).toEqual([]);
    expect((await store.uses('team-a', created.id, 10)).map(use => use.action)).toEqual(['delete', 'grant', 'create']);
    expect(await vault.check(privateRun(), created.id)).toMatchObject({ ok: false, reason: '没有这条凭据' });
  });

  it('also removes the uses of credentials the member deleted earlier, and nobody else’s (§7)', async () => {
    const { store, vault } = setup();
    const gone = await vault.create(alice, login());
    await vault.grant(alice, gone.id, privateRun(), 'lasting');
    await vault.remove(alice, gone.id);
    const bobs = await vault.create(bob, login({ label: 'bob 的' }));
    await vault.remove(bob, bobs.id);
    expect((await store.uses('team-a', gone.id, 10)).length).toBe(3);
    expect(await vault.purgePerson(alice, 2)).toBe(2);
    expect(await vault.purgePerson(alice, 10)).toBe(1);
    expect(await vault.purgePerson(alice, 10)).toBe(0);
    expect(await store.uses('team-a', gone.id, 10)).toEqual([]);
    expect((await store.uses('team-a', bobs.id, 10)).length).toBe(2);
  });

  it('drops saved logins when the password, username or sites change, not for a label or a two-step key', async () => {
    const changes: boolean[] = [];
    class Watching extends InMemoryCredentialStore {
      override update(...args: Parameters<InMemoryCredentialStore['update']>) {
        const [tenantId, id, work, use] = args;
        return super.update(tenantId, id, current => { const change = work(current); changes.push(Boolean(change.dropSessions)); return change; }, use);
      }
    }
    const store = new Watching(vaultCipher(randomBytes(32)));
    const vault = new CredentialVault(store, { ownedBotIds: async () => ['bot-a'] });
    const created = await vault.create(alice, login());
    await vault.update(alice, created.id, { label: '新名字' });
    await vault.update(alice, created.id, { totp: 'JBSWY3DPEHPK3PXP' });
    await vault.update(alice, created.id, { password: 'Another-Pa55word' });
    await vault.update(alice, created.id, { username: 'alice2@example.com' });
    await vault.update(alice, created.id, { origins: ['https://gitlab.com'] });
    expect(changes).toEqual([false, false, true, true, true]);
  });

  it('deletes a removed member’s own credentials in batches, and nobody else’s (§7)', async () => {
    const { store, vault } = setup();
    const first = await vault.create(alice, login());
    const second = await vault.create(alice, login({ label: '第二个' }));
    const bobs = await vault.create(bob, login({ label: 'bob 的' }));
    await vault.grant(alice, first.id, privateRun(), 'lasting');
    expect(await vault.purgePerson(alice, 1)).toBe(1);
    expect(await vault.purgePerson(alice, 10)).toBe(1);
    expect(await vault.purgePerson(alice, 10)).toBe(0);
    for (const id of [first.id, second.id]) { expect(await store.get('team-a', id)).toBeUndefined(); expect(await store.uses('team-a', id, 10)).toEqual([]); }
    expect(await store.grants('team-a', first.id)).toEqual([]);
    expect(await store.get('team-a', bobs.id)).toBeDefined();
  });

  it('binds each sealed value to its credential and version', async () => {
    const cipher = vaultCipher(randomBytes(32));
    const secret = { kind: 'login' as const, username: 'u', password: PASSWORD };
    const sealed = await cipher.sealSecret({ tenantId: 'team-a', id: `cred_${'a'.repeat(32)}`, version: 1 }, secret);
    await expect(cipher.openSecret({ tenantId: 'team-a', id: `cred_${'b'.repeat(32)}`, version: 1 }, sealed)).rejects.toThrow();
    await expect(cipher.openSecret({ tenantId: 'team-a', id: `cred_${'a'.repeat(32)}`, version: 2 }, sealed)).rejects.toThrow();
    await expect(cipher.openSecret({ tenantId: 'team-b', id: `cred_${'a'.repeat(32)}`, version: 1 }, sealed)).rejects.toThrow();
    expect(await cipher.openSecret({ tenantId: 'team-a', id: `cred_${'a'.repeat(32)}`, version: 1 }, sealed)).toEqual(secret);
  });
});

describe('who may use it (§5.3 checks 1 and 2, §7)', () => {
  const at = '2026-12-05T10:00:00.000Z';
  const credential = (extra: Partial<Credential> = {}): Credential => ({
    schemaVersion: 1, id: `cred_${'c'.repeat(32)}`, tenantId: 'team-a', ownerKind: 'user', ownerId: 'alice', label: 'GitHub', kind: 'login',
    origins: ['https://github.com'], source: 'builtin', policy: { bots: [], rooms: [], approval: 'first_use', blockedPaths: [] }, status: 'active',
    version: 1, usernameHint: 'al***', hasTotp: false, createdBy: { kind: 'person', id: 'alice' }, createdAt: at, updatedAt: at, ...extra,
  });
  const grant = (extra: Partial<CredentialGrant> = {}): CredentialGrant => ({ id: `cgr_${'d'.repeat(32)}`, tenantId: 'team-a', credentialId: `cred_${'c'.repeat(32)}`, botId: 'bot-a', roomId: null, scope: 'lasting', grantedBy: 'alice', grantedAt: at, ...extra });

  it('follows the table of §7', () => {
    expect(ineligibility(credential(), privateRun())).toBeUndefined();
    expect(ineligibility(credential(), privateRun({ requester: 'bob' }))).toContain('借用');
    expect(ineligibility(credential(), privateRun({ botOwner: 'bob', requester: 'bob' }))).toContain('主人自己');
    expect(ineligibility(credential(), privateRun({ tenantId: 'team-b' }))).toBeDefined();
    expect(ineligibility(credential(), privateRun({ roomId: 'room-1', requester: 'carol' }))).toContain('这个群');
    expect(ineligibility(credential({ policy: { bots: [], rooms: ['room-1'], approval: 'first_use', blockedPaths: [] } }), privateRun({ roomId: 'room-1', requester: 'carol' }))).toBeUndefined();
    expect(ineligibility(credential({ policy: { bots: ['bot-b'], rooms: [], approval: 'first_use', blockedPaths: [] } }), privateRun())).toContain('名单');
    const channel = credential({ ownerKind: 'channel', ownerId: 'room-1' });
    expect(ineligibility(channel, privateRun())).toContain('频道凭据');
    expect(ineligibility(channel, privateRun({ roomId: 'room-2' }))).toContain('频道凭据');
    expect(ineligibility(channel, privateRun({ roomId: 'room-1', botOwner: 'carol', requester: 'dave' }))).toBeUndefined();
  });

  it('lets nobody use a credential that is not active, except the Run signing up', () => {
    for (const status of ['unconfirmed', 'awaiting_acceptance', 'frozen'] as const) expect(ineligibility(credential({ status }), privateRun())).toBeDefined();
    const signingUp = credential({ status: 'signing_up', createdBy: { kind: 'bot', botId: 'bot-a', runId: 'run-1' } });
    expect(decideUse(signingUp, [], privateRun())).toEqual({ ok: true, via: 'signing_up' });
    expect(decideUse(signingUp, [], privateRun({ runId: 'run-2' }))).toMatchObject({ ok: false, needsApproval: false });
  });

  it('needs a permission unless approval is auto, and each_run only takes this Run’s', () => {
    expect(decideUse(credential(), [], privateRun())).toMatchObject({ ok: false, needsApproval: true });
    expect(decideUse(credential(), [grant()], privateRun())).toEqual({ ok: true, via: 'lasting' });
    expect(decideUse(credential(), [grant({ botId: 'bot-b' })], privateRun())).toMatchObject({ ok: false, needsApproval: true });
    expect(decideUse(credential(), [grant({ revokedAt: at })], privateRun())).toMatchObject({ ok: false, needsApproval: true });
    expect(decideUse(credential(), [grant({ scope: 'run', runId: 'run-1' })], privateRun())).toEqual({ ok: true, via: 'run' });
    expect(decideUse(credential(), [grant({ scope: 'run', runId: 'run-0' })], privateRun())).toMatchObject({ ok: false });
    const eachRun = credential({ policy: { bots: [], rooms: [], approval: 'each_run', blockedPaths: [] } });
    expect(decideUse(eachRun, [grant()], privateRun())).toMatchObject({ ok: false, needsApproval: true });
    expect(decideUse(eachRun, [grant({ scope: 'run', runId: 'run-1' })], privateRun())).toEqual({ ok: true, via: 'run' });
    expect(decideUse(credential({ policy: { bots: [], rooms: [], approval: 'auto', blockedPaths: [] } }), [], privateRun())).toEqual({ ok: true, via: 'auto' });
    // A permission in private does not cover a group, nor one group another.
    const inRooms = credential({ policy: { bots: [], rooms: ['room-1', 'room-2'], approval: 'first_use', blockedPaths: [] } });
    expect(decideUse(inRooms, [grant()], privateRun({ roomId: 'room-1' }))).toMatchObject({ ok: false, needsApproval: true });
    expect(decideUse(inRooms, [grant({ roomId: 'room-1' })], privateRun({ roomId: 'room-1' }))).toEqual({ ok: true, via: 'lasting' });
    expect(decideUse(inRooms, [grant({ roomId: 'room-1' })], privateRun({ roomId: 'room-2' }))).toMatchObject({ ok: false, needsApproval: true });
  });

  it('records refusals and lists for a Run without usernames in groups', async () => {
    const { store, vault, rooms } = setup();
    const created = await vault.create(alice, login());
    await vault.update(alice, created.id, { policy: { rooms: ['room-1'] } });
    expect(await vault.check(privateRun(), created.id)).toMatchObject({ ok: false, needsApproval: true });
    expect(await vault.check(privateRun({ requester: 'bob' }), created.id)).toMatchObject({ ok: false, needsApproval: false });
    // Waiting for the owner is not a refusal: only the borrowed chat is recorded.
    expect((await store.uses('team-a', created.id, 10)).map(use => use.action)).toEqual(['use_denied', 'update', 'create']);
    await vault.grant(alice, created.id, privateRun(), 'lasting');
    expect(await vault.check(privateRun({ runId: 'run-9' }), created.id)).toEqual({ ok: true, via: 'lasting' });
    expect(await vault.listForRun(privateRun())).toEqual([{ id: created.id, label: 'GitHub 工作号', kind: 'login', origins: ['https://github.com'], hasTotp: false, usernameHint: 'al***@ex***.com' }]);
    expect(await vault.listForRun(privateRun({ roomId: 'room-1', requester: 'carol' }))).toEqual([{ id: created.id, label: 'GitHub 工作号', kind: 'login', origins: ['https://github.com'], hasTotp: false }]);
    expect(await vault.listForRun(privateRun({ roomId: 'room-2', requester: 'carol' }))).toEqual([]);
    expect(await vault.listForRun(privateRun({ requester: 'bob' }))).toEqual([]);
    await expect(vault.grant(alice, created.id, privateRun({ requester: 'bob' }), 'lasting')).rejects.toMatchObject({ status: 409 });
    // §7 (6b): a lasting 「允许」 in a group covers that group only.
    const inGroup = privateRun({ roomId: 'room-1', runId: 'run-g' });
    expect(await vault.check(inGroup, created.id)).toMatchObject({ ok: false, needsApproval: true });
    expect((await vault.grant(alice, created.id, inGroup, 'lasting')).roomId).toBe('room-1');
    expect(await vault.check({ ...inGroup, runId: 'run-g2' }, created.id)).toEqual({ ok: true, via: 'lasting' });
    // The owner left the group (or it was archived): refused at the next use, gone from the list, no new 「允许」.
    rooms.alice = [];
    expect(await vault.check(inGroup, created.id)).toEqual({ ok: false, needsApproval: false, reason: '凭据的主人已经不在这个群里，或者这个群归档了' });
    expect(await vault.listForRun(inGroup)).toEqual([]);
    await expect(vault.grant(alice, created.id, inGroup, 'run')).rejects.toMatchObject({ status: 409 });
    expect(await vault.check(privateRun({ runId: 'run-p' }), created.id)).toEqual({ ok: true, via: 'lasting' });
  });
});

describe('blocked pages (§3, §5.4)', () => {
  const origins = ['https://github.com'];
  const blocked = (url: string, method = 'GET', rules = DEFAULT_BLOCKED_PATHS) => isBlocked(rules, new URL(url), method, origins);
  it('matches by prefix on the credential’s own origins, however the path is written', () => {
    expect(blocked('https://github.com/settings/tokens/new')).toBe('/settings/tokens');
    expect(blocked('https://github.com//Settings//%74okens')).toBe('/settings/tokens');
    expect(blocked('https://github.com/settings%2Ftokens/new')).toBe('/settings/tokens');
    expect(blocked('https://github.com/settings%2ftokens')).toBe('/settings/tokens');
    expect(blocked('https://github.com/settings/profile')).toBeUndefined();
    expect(blocked('https://example.com/settings/tokens')).toBeUndefined();
    expect(blocked('https://github.com/settings/token', 'GET', ['/settings/tok'])).toBe('/settings/tok');
  });
  it('honours methods, one-segment wildcards and a named origin', () => {
    const rule = ['POST /app/installations/*/access_tokens'];
    expect(blocked('https://github.com/app/installations/42/access_tokens', 'POST', rule)).toBeDefined();
    expect(blocked('https://github.com/app/installations/42/access_tokens', 'GET', rule)).toBeUndefined();
    expect(blocked('https://github.com/app/installations/access_tokens', 'POST', rule)).toBeUndefined();
    const named = ['https://api.github.com/user'];
    expect(isBlocked(named, new URL('https://api.github.com/user/keys'), 'GET', origins)).toBeDefined();
    expect(blocked('https://github.com/user', 'GET', named)).toBeUndefined();
  });
});

describe('hiding values (§5.4, §8)', () => {
  it('hides a used value as typed and encoded, and secret formats from anywhere', () => {
    const table = new RedactionTable();
    const value = 'p@ss/wörd "1"+';
    table.add('GitHub 工作号', value);
    const encoded = [value, JSON.stringify(value), encodeURIComponent(value), Buffer.from(value).toString('base64'), `xx${Buffer.from(`ab${value}cd`).toString('base64')}yy`, Buffer.from(`a${value}`).toString('base64url')];
    for (const text of encoded) {
      const result = table.redact(`before ${text} after`);
      expect(result.hits.some(hit => hit.label === 'GitHub 工作号')).toBe(true);
      expect(result.text).not.toContain(value);
    }
    const tokens = table.redact('new token ghp_abcdefghijklmnopqrstuvwxyz0123 and -----BEGIN OPENSSH PRIVATE KEY-----\nAAAA');
    expect(tokens.text).toBe('new token [已隐藏：疑似密钥] and [已隐藏：疑似密钥]');
    expect(tokens.hits.map(hit => hit.name)).toEqual(['github', 'private-key']);
    expect(table.redact('nothing here').hits).toEqual([]);
    const deep = table.redactDeep({ output: { text: `pw=${value}`, list: [value, 3] } });
    expect(JSON.stringify(deep.value)).not.toContain(value);
    expect(deep.hits).toHaveLength(2);
    // A value used as a key is hidden too; two such keys stay apart.
    const keyed = table.redactDeep({ cookies: { [value]: '1', [encodeURIComponent(value)]: '2', plain: 'x' } });
    expect(JSON.stringify(keyed.value)).not.toContain(encodeURIComponent(value));
    expect(keyed.value).toEqual({ cookies: { '[已隐藏：GitHub 工作号]': '1', '[已隐藏：GitHub 工作号] (2)': '2', plain: 'x' } });
    expect(keyed.hits).toHaveLength(2);
    table.clear();
    expect(table.redact(value).hits).toEqual([]);
  });
  it('never looks for forms short enough to hit ordinary text', () => {
    expect(valueForms('abcdefgh').every(form => form.length >= 8)).toBe(true);
  });
});

describe('turning the vault on (§4)', () => {
  it('stays off without PostgreSQL or its own key, and takes the key out of the environment', async () => {
    const env: NodeJS.ProcessEnv = { AEEIS_VAULT_KEY: randomBytes(32).toString('base64'), AEEIS_VAULT_PREVIOUS_KEYS: 'x' };
    const taken = takeVaultEnvironment(env);
    expect(env.AEEIS_VAULT_KEY).toBeUndefined();
    expect(env.AEEIS_VAULT_PREVIOUS_KEYS).toBeUndefined();
    const deps = { ownedBotIds: async () => [] };
    expect(await vaultFromEnv(taken, deps)).toMatchObject({ disabledReason: expect.stringContaining('PostgreSQL') });
    expect(await vaultFromEnv({ DATABASE_URL: 'postgres://localhost/x' }, deps)).toMatchObject({ disabledReason: expect.stringContaining('AEEIS_VAULT_KEY_FILE') });
    await expect(vaultFromEnv({ DATABASE_URL: 'postgres://localhost/x', AEEIS_VAULT_KEY: 'too-short' }, deps)).rejects.toThrow('AEEIS_VAULT_KEY_FILE');
    const good = randomBytes(32).toString('base64');
    expect(() => parseVaultKeys(good, 'not-a-key')).toThrow('AEEIS_VAULT_PREVIOUS_KEYS');
    expect(parseVaultKeys(` ${good}\n`, `${good}, ${randomBytes(32).toString('hex')}`).previous).toHaveLength(2);
  });
});

describe('the settings API (§10)', () => {
  const headers = (token: string) => ({ authorization: `Bearer ${token}` });
  const tokens = { alice: { id: 'alice', tenantId: 'team-a', roles: ['owner'] }, bob: { id: 'bob', tenantId: 'team-a', roles: ['owner'] }, agent: { id: 'bot-runner', tenantId: 'team-a', roles: ['agent'] } };

  it('says why it is off and refuses writes', async () => {
    const app = buildApp({ repository: new InMemoryRunRepository(), principalTokens: tokens, credentials: { disabledReason: '没配密码库的主密钥' } });
    try {
      expect((await app.inject({ method: 'GET', url: '/api/credentials', headers: headers('alice') })).json()).toEqual({ enabled: false, reason: '没配密码库的主密钥', credentials: [] });
      const post = await app.inject({ method: 'POST', url: '/api/credentials', headers: headers('alice'), payload: login() });
      expect(post.statusCode).toBe(503);
      expect(post.body).not.toContain(PASSWORD);
    } finally { await app.close(); }
  });

  it('adds, lists, changes and deletes the person’s own credentials without ever returning a value', async () => {
    const { vault } = setup();
    const app = buildApp({ repository: new InMemoryRunRepository(), principalTokens: tokens, credentials: { vault } });
    try {
      const created = await app.inject({ method: 'POST', url: '/api/credentials', headers: headers('alice'), payload: login() });
      expect(created.statusCode).toBe(201);
      const id = created.json().id as string;
      const listed = await app.inject({ method: 'GET', url: '/api/credentials', headers: headers('alice') });
      expect(listed.json()).toMatchObject({ enabled: true, credentials: [{ id, usernameHint: 'al***@ex***.com' }] });
      for (const body of [created.body, listed.body]) { expect(body).not.toContain(PASSWORD); expect(body).not.toContain('alice@example.com'); }
      expect((await app.inject({ method: 'GET', url: '/api/credentials', headers: headers('bob') })).json().credentials).toEqual([]);
      expect((await app.inject({ method: 'GET', url: '/api/credentials', headers: headers('agent') })).statusCode).toBe(403);
      expect((await app.inject({ method: 'PUT', url: `/api/credentials/${id}`, headers: headers('bob'), payload: { label: 'mine now' } })).statusCode).toBe(404);
      const bad = await app.inject({ method: 'POST', url: '/api/credentials', headers: headers('alice'), payload: login({ password: 'short' }) });
      expect(bad.statusCode).toBe(400);
      expect(bad.body).not.toContain('short');
      const spaced = await app.inject({ method: 'POST', url: '/api/credentials', headers: headers('alice'), payload: login({ password: `${PASSWORD} ` }) });
      expect(spaced.json()).toMatchObject({ code: 'edge_spaces' });
      expect((await app.inject({ method: 'PUT', url: `/api/credentials/${id}`, headers: headers('alice'), payload: { policy: { approval: 'each_run' } } })).json().policy.approval).toBe('each_run');
      expect((await app.inject({ method: 'GET', url: `/api/credentials/${id}/uses`, headers: headers('alice') })).json().uses.map((use: { action: string }) => use.action)).toEqual(['update', 'create']);
      expect((await app.inject({ method: 'GET', url: `/api/credentials/${id}/grants`, headers: headers('alice') })).json()).toEqual({ grants: [] });
      expect((await app.inject({ method: 'DELETE', url: `/api/credentials/${id}/grants/cgr_${'0'.repeat(32)}`, headers: headers('alice') })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/api/credentials/${id}`, headers: headers('bob') })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/api/credentials/${id}`, headers: headers('alice') })).statusCode).toBe(204);
      expect((await app.inject({ method: 'GET', url: '/api/credentials', headers: headers('alice') })).json().credentials).toEqual([]);
    } finally { await app.close(); }
  });

  it('tells the owner by push when the hourly login limit refused a fill, with a link to the Run (§5.2)', async () => {
    const store = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
    const vault = new CredentialVault(store, { ownedBotIds: async () => ['bot-a'] });
    const app = buildApp({ repository: new InMemoryRunRepository(), principalTokens: tokens, credentials: { vault } });
    try {
      const created = await vault.create(alice, login({ policy: { approval: 'auto' } }));
      for (let n = 0; n < 5; n += 1) expect(await vault.fillForHost(privateRun({ runId: `run-${n}` }), created.id, 'password', 'https://github.com/login')).toMatchObject({ ok: true });
      expect(await app.aeeisPushMessages!({ owner: 'alice', tenantId: 'team-a' })).toEqual([]);
      expect(await vault.fillForHost(privateRun({ runId: 'run-9' }), created.id, 'password', 'https://github.com/login')).toMatchObject({ ok: false, limited: true });
      const messages = await app.aeeisPushMessages!({ owner: 'alice', tenantId: 'team-a' });
      // A read that fails is not 「nothing to tell」: the pump would forget this push and send it again.
      vi.spyOn(vault, 'list').mockRejectedValueOnce(new Error('connection lost'));
      await expect(app.aeeisPushMessages!({ owner: 'alice', tenantId: 'team-a' })).rejects.toThrow('connection lost');
      expect(messages).toEqual([expect.objectContaining({ kind: 'credential_limit', url: '/runs/run-9', title: '「GitHub 工作号」这一小时登录太多次' })]);
      expect(await app.aeeisPushMessages!({ owner: 'bob', tenantId: 'team-a' })).toEqual([]);
    } finally { await app.close(); }
  });

  it('clears the saved login of the person’s own credential only, and records it (6a-3b)', async () => {
    const { store, vault } = setup();
    const app = buildApp({ repository: new InMemoryRunRepository(), principalTokens: tokens, credentials: { vault } });
    try {
      const id = (await app.inject({ method: 'POST', url: '/api/credentials', headers: headers('alice'), payload: login() })).json().id as string;
      const version = (await store.get('team-a', id))!.version;
      const session = { origin: 'https://github.com', state: { cookies: [{ name: 's', value: 'COOKIE', domain: 'github.com', expires: -1 }], origins: [] }, savedAt: '2026-12-05T10:00:00.000Z' };
      expect(await store.saveSession('team-a', id, version, session, { tenantId: 'team-a', credentialId: id, action: 'session_saved', actor: 'bot:bot-a', outcome: 'ok', at: '2026-12-05T10:00:00.000Z' })).toBe(true);
      const now = '2026-12-05T11:00:00.000Z';
      expect(await store.loadSession('team-a', id, now)).toBeDefined();
      expect((await app.inject({ method: 'DELETE', url: `/api/credentials/${id}/session`, headers: headers('bob') })).statusCode).toBe(404);
      expect(await store.loadSession('team-a', id, now)).toBeDefined();
      expect((await app.inject({ method: 'DELETE', url: `/api/credentials/${id}/session`, headers: headers('agent') })).statusCode).toBe(403);
      expect((await app.inject({ method: 'DELETE', url: `/api/credentials/${id}/session`, headers: headers('alice') })).statusCode).toBe(204);
      expect(await store.loadSession('team-a', id, now)).toBeUndefined();
      const uses = (await app.inject({ method: 'GET', url: `/api/credentials/${id}/uses`, headers: headers('alice') })).json().uses;
      expect(uses[0]).toMatchObject({ action: 'update', actor: 'alice', outcome: 'ok', reason: '清掉了登录态' });
    } finally { await app.close(); }
  });
});
