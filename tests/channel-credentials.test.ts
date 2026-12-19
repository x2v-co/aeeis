import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { InMemoryStore } from '../src/adapters/in-memory-store.js';
import { AeeisService } from '../src/application/aeeis-service.js';
import { credentialRooms } from '../src/credential-rooms.js';
import { CredentialVault, InMemoryCredentialStore, SIGN_UPS_PER_RUN, UNCONFIRMED_KEEP_DAYS, vaultCipher, type RunUseContext } from '../src/credential-vault.js';
import { InMemoryOwnedBotStore } from '../src/owned-bots.js';
import { InMemoryRoomMembershipRepository } from '../src/room-membership.js';
import { AgentEngine } from '../src/runtime/engine.js';
import { buildApp } from '../src/runtime/http.js';
import { approvalReason } from '../src/runtime/run-credentials.js';

/** Stage 6b-4 (credential vault §7.2): logins and API keys that belong to a group, on the real rooms, members and Bots. */
const T = 'team-a';
const who = (owner: string) => ({ owner, tenantId: T });
const [alice, bob, carol, dave] = ['alice', 'bob', 'carol', 'dave'].map(who) as [ReturnType<typeof who>, ReturnType<typeof who>, ReturnType<typeof who>, ReturnType<typeof who>];
const PASSWORD = 'Sup3r-Secret-Pa55', KEY = 'ghp-not-a-real-key-0123456789';
const login = (extra: Record<string, unknown> = {}) => ({ label: 'GitHub 群号', origins: ['https://github.com'], username: 'team@example.com', password: PASSWORD, ...extra });
const apiKey = (extra: Record<string, unknown> = {}) => ({ kind: 'api_key', label: 'GitHub 只读', origin: 'https://api.github.com', value: KEY, ...extra });

async function setup(runEnded?: (tenantId: string, runId: string) => Promise<boolean>) {
  const domainStore = new InMemoryStore(), memberships = new InMemoryRoomMembershipRepository(), bots = new InMemoryOwnedBotStore();
  const domain = new AeeisService(domainStore, [], memberships, undefined, bots);
  const makeBot = (name: string, scope: typeof alice) => bots.create({ name, mark: 'letter', color: '#176b45', background: '干活', autonomy: 'quiet' }, scope);
  const [writer, reader, outside, bobs] = [await makeBot('写手', alice), await makeBot('读者', alice), await makeBot('不在群里', alice), await makeBot('小鲍的', bob)];
  const room = await domain.createRoom({ title: '市场周报', chat: 'group' }, undefined, 'alice', T);
  await domain.addRoomMember(room.id, 'bob', 'editor', 'alice', T);
  await domain.addRoomMember(room.id, 'carol', 'viewer', 'alice', T);
  for (const [bot, by] of [[writer, 'alice'], [reader, 'alice'], [bobs, 'bob']] as const) await domain.addRoomMember(room.id, bot.id, 'agent', by, T);
  const store = new InMemoryCredentialStore(vaultCipher(randomBytes(32)));
  const read = credentialRooms({ rooms: domainStore, memberships, bots });
  const groupRoom = vi.fn(read);
  // The real time: the notices over HTTP look back an hour from now.
  const clock = { at: Date.now() };
  const vault = new CredentialVault(store, {
    ownedBotIds: async scope => (await bots.list(scope)).map(bot => bot.id), groupRoom, now: () => new Date(clock.at), ...(runEnded ? { runEnded } : {}),
    activeRooms: async (tenantId, person) => (await domain.listRoomsForPrincipal(person, tenantId)).filter(item => item.status === 'active').map(item => ({ id: item.id, title: item.title })),
  });
  const run = (extra: Partial<RunUseContext> = {}): RunUseContext => ({ tenantId: T, runId: 'run-1', botId: writer.id, botOwner: 'alice', requester: 'alice', roomId: room.id, ...extra });
  return { domain, domainStore, memberships, bots, writer, reader, outside, bobs, room, store, vault, groupRoom, run, clock };
}

describe('who manages a group’s credentials (§7.2)', () => {
  it('lets the owner and editors add, change and delete; a viewer sees names and sites; others see nothing', async () => {
    const f = await setup();
    const made = await f.vault.createInRoom(bob, f.room.id, login());
    expect(made).toMatchObject({ label: 'GitHub 群号', usernameHint: 'te***@ex***.com', createdBy: { kind: 'person', id: 'bob' } });
    expect(await f.vault.listRoom(alice, f.room.id)).toMatchObject({ canManage: true, canApprove: true, archived: false, credentials: [{ id: made.id, usernameHint: 'te***@ex***.com' }] });
    const editor = await f.vault.listRoom(bob, f.room.id);
    expect(editor).toMatchObject({ canManage: true, canApprove: false });
    // Only the owner's Bots in the group are offered: the others would never work.
    expect(editor.bots.map(bot => bot.name).sort()).toEqual(['写手', '读者'].sort());
    expect(await f.vault.listRoom(carol, f.room.id)).toEqual({ canManage: false, canApprove: false, archived: false, bots: [], credentials: [{ id: made.id, label: 'GitHub 群号', kind: 'login', origins: ['https://github.com'], status: 'active' }] });
    await expect(f.vault.listRoom(dave, f.room.id)).rejects.toMatchObject({ status: 404 });
    for (const [scope, status] of [[carol, 403], [dave, 404]] as const) {
      for (const attempt of [() => f.vault.createInRoom(scope, f.room.id, login()), () => f.vault.update(scope, made.id, { label: 'x' }), () => f.vault.remove(scope, made.id), () => f.vault.uses(scope, made.id), () => f.vault.grants(scope, made.id), () => f.vault.clearSessions(scope, made.id)]) {
        await expect(attempt()).rejects.toMatchObject({ status });
      }
    }
    // Nobody's own list has it, and nobody's own credential is in the group.
    for (const scope of [alice, bob]) expect(await f.vault.list(scope)).toEqual([]);
    const own = await f.vault.create(alice, login());
    await expect(f.vault.update(bob, own.id, { label: 'x' })).rejects.toMatchObject({ status: 404 });
    await f.vault.remove(alice, made.id);
    expect((await f.vault.listRoom(bob, f.room.id)).credentials).toEqual([]);
  });

  it('takes only the group’s own Bots, and no other group', async () => {
    const f = await setup();
    await expect(f.vault.createInRoom(alice, f.room.id, login({ policy: { rooms: [f.room.id] } }))).rejects.toMatchObject({ status: 400 });
    for (const bot of [f.outside, f.bobs]) await expect(f.vault.createInRoom(alice, f.room.id, login({ policy: { bots: [bot.id] } }))).rejects.toThrow('只能选这个群里群主的 Bot');
    const made = await f.vault.createInRoom(alice, f.room.id, login({ policy: { bots: [f.reader.id], approval: 'auto' } }));
    expect(await f.vault.check(f.run(), made.id)).toMatchObject({ ok: false, needsApproval: false });
    expect(await f.vault.check(f.run({ botId: f.reader.id }), made.id)).toEqual({ ok: true, via: 'auto' });
  });

  it('is closed for changes while the group is archived or cannot be read', async () => {
    const f = await setup();
    const made = await f.vault.createInRoom(alice, f.room.id, login({ policy: { approval: 'auto' } }));
    f.groupRoom.mockRejectedValueOnce(new Error('connection lost'));
    await expect(f.vault.update(alice, made.id, { label: 'x' })).rejects.toMatchObject({ status: 503 });
    f.groupRoom.mockRejectedValueOnce(new Error('connection lost'));
    expect(await f.vault.check(f.run(), made.id)).toMatchObject({ ok: false, needsApproval: false });
    await f.domain.updateRoom(f.room.id, { status: 'archived' }, undefined, 'alice', T);
    expect(await f.vault.check(f.run(), made.id)).toEqual({ ok: false, needsApproval: false, reason: '这个群归档了，频道凭据先不能用' });
    expect(await f.vault.listForRun(f.run())).toEqual([]);
    await expect(f.vault.update(bob, made.id, { label: 'x' })).rejects.toMatchObject({ status: 409 });
    await expect(f.vault.createInRoom(alice, f.room.id, login())).rejects.toMatchObject({ status: 409 });
    // Still there to look at and to delete.
    expect(await f.vault.listRoom(bob, f.room.id)).toMatchObject({ archived: true, credentials: [{ id: made.id }] });
    await f.vault.remove(bob, made.id);
  });
});

describe('the two guards on an editor (§7.2)', () => {
  it('only lets the owner allow a Bot or choose 「不问」', async () => {
    const f = await setup();
    await expect(f.vault.createInRoom(bob, f.room.id, login({ policy: { approval: 'auto' } }))).rejects.toMatchObject({ status: 403 });
    await expect(f.vault.createInRoom(bob, f.room.id, apiKey({ policy: { approval: 'auto' } }))).rejects.toMatchObject({ status: 403 });
    const made = await f.vault.createInRoom(bob, f.room.id, login());
    const key = await f.vault.createInRoom(bob, f.room.id, apiKey());
    for (const id of [made.id, key.id]) await expect(f.vault.update(bob, id, { policy: { approval: 'auto' } })).rejects.toMatchObject({ status: 403 });
    await expect(f.vault.grant(bob, made.id, f.run(), 'run')).rejects.toMatchObject({ status: 403 });
    expect(await f.vault.check(f.run(), made.id)).toMatchObject({ ok: false, needsApproval: true });
    expect((await f.vault.grant(alice, made.id, f.run(), 'lasting')).roomId).toBe(f.room.id);
    expect(await f.vault.check(f.run({ runId: 'run-2' }), made.id)).toEqual({ ok: true, via: 'lasting' });
    // One Bot: the other still asks. An editor may take a permission back.
    expect(await f.vault.check(f.run({ botId: f.reader.id }), made.id)).toMatchObject({ needsApproval: true });
    await f.vault.revokeGrant(bob, made.id, (await f.vault.grants(bob, made.id))[0]!.id);
    expect(await f.vault.check(f.run({ runId: 'run-3' }), made.id)).toMatchObject({ needsApproval: true });
  });

  it('wants the key again for another host, whoever asks, and never sends the old one there', async () => {
    const f = await setup();
    const key = await f.vault.createInRoom(alice, f.room.id, apiKey({ git: { repos: ['x2v-co/aeeis'] } }));
    for (const scope of [alice, bob]) {
      await expect(f.vault.update(scope, key.id, { origin: 'https://evil.example' })).rejects.toMatchObject({ status: 400, code: 'secret_needed' });
      await expect(f.vault.update(scope, key.id, { git: { host: 'https://git.evil.example', repos: ['x2v-co/aeeis'] } })).rejects.toMatchObject({ code: 'secret_needed' });
    }
    expect((await f.store.get(T, key.id))!.origins).toEqual(['https://api.github.com']);
    await f.vault.update(bob, key.id, { origin: 'https://evil.example', git: null, value: 'bob-typed-this-0123' });
    expect((await f.store.secret(T, key.id))!.secret).toEqual({ kind: 'api_key', value: 'bob-typed-this-0123' });
    // Turning git on for the service's own git host is the same service.
    const plain = await f.vault.createInRoom(alice, f.room.id, apiKey());
    expect((await f.vault.update(bob, plain.id, { git: { repos: ['x2v-co/aeeis'] } })).apiKey?.git?.host).toBe('https://github.com');
  });

  it('wants the whole login again for a new site, the two-step key too, and not for taking one away', async () => {
    const f = await setup();
    const made = await f.vault.createInRoom(alice, f.room.id, login({ origins: ['https://github.com', 'https://gist.github.com'], totp: 'JBSWY3DPEHPK3PXPJBSWY3DP' }));
    const there = { origins: ['https://github.com', 'https://evil.example'] };
    for (const body of [there, { ...there, password: 'Guess-Pa55word' }, { ...there, username: 'bob', password: 'Guess-Pa55word' }]) {
      await expect(f.vault.update(bob, made.id, body)).rejects.toMatchObject({ code: 'secret_needed' });
    }
    expect((await f.vault.update(bob, made.id, { origins: ['https://github.com'] })).origins).toEqual(['https://github.com']);
    await f.vault.update(bob, made.id, { ...there, username: 'bob', password: 'Guess-Pa55word', totp: null });
    expect((await f.store.secret(T, made.id))!.secret).toEqual({ kind: 'login', username: 'bob', password: 'Guess-Pa55word' });
  });

  it('takes permissions away when the key can do more, and an editor’s widening ends 「不问」', async () => {
    const f = await setup();
    const key = await f.vault.createInRoom(alice, f.room.id, apiKey({ git: { repos: ['x2v-co/aeeis'] } }));
    const allowed = async () => (await f.vault.check(f.run(), key.id)).ok;
    for (const wider of [{ changes: true }, { passTypes: ['application/pdf'] }, { git: { repos: ['x2v-co/aeeis', 'x2v-co/other'] } }, { policy: { blockedPaths: [] } }]) {
      await f.vault.grant(alice, key.id, f.run(), 'lasting');
      expect(await allowed()).toBe(true);
      await f.vault.update(alice, key.id, wider);
      expect(await allowed(), JSON.stringify(wider)).toBe(false);
    }
    // Less, or another name, keeps them.
    await f.vault.grant(alice, key.id, f.run(), 'lasting');
    await f.vault.update(bob, key.id, { label: '改名', changes: false, passTypes: [], git: { repos: ['X2V-co/aeeis'] } });
    expect(await allowed()).toBe(true);

    await f.vault.update(alice, key.id, { policy: { approval: 'auto', bots: [f.writer.id] } });
    expect((await f.vault.update(bob, key.id, { label: '再改名', policy: { approval: 'auto' } })).policy.approval).toBe('auto');
    expect((await f.vault.update(bob, key.id, { changes: true })).policy.approval).toBe('first_use');
    await f.vault.update(alice, key.id, { policy: { approval: 'auto' } });
    expect((await f.vault.update(bob, key.id, { policy: { bots: [], approval: 'auto' } })).policy.approval).toBe('first_use');
    // The owner's own widening keeps the owner's choice.
    await f.vault.update(alice, key.id, { policy: { approval: 'auto', blockedPaths: ['/admin'] } });
    expect((await f.vault.update(alice, key.id, { policy: { blockedPaths: [] } })).policy.approval).toBe('auto');
  });
});

describe('where it works (§7.2)', () => {
  it('works in its group only, for the present owner’s Bots that are in it', async () => {
    const f = await setup();
    const made = await f.vault.createInRoom(alice, f.room.id, login({ policy: { approval: 'auto' } }));
    expect(await f.vault.listForRun(f.run())).toEqual([{ id: made.id, label: 'GitHub 群号', kind: 'login', origins: ['https://github.com'], hasTotp: false, group: true }]);
    const { roomId: _room, ...inPrivate } = f.run();
    const other = await f.domain.createRoom({ title: '别的群', chat: 'group' }, undefined, 'alice', T);
    await f.domain.addRoomMember(other.id, f.writer.id, 'agent', 'alice', T);
    for (const run of [inPrivate, f.run({ roomId: other.id }), f.run({ botId: f.outside.id }), f.run({ botId: f.bobs.id, botOwner: 'bob', requester: 'bob' })]) {
      expect(await f.vault.check(run, made.id)).toMatchObject({ ok: false, needsApproval: false });
      expect(await f.vault.listForRun(run)).toEqual([]);
      expect(await f.vault.fillForHost(run, made.id, 'password', 'https://github.com')).toMatchObject({ ok: false });
    }
    expect(await f.vault.fillForHost(f.run(), made.id, 'password', 'https://github.com')).toEqual({ ok: true, value: PASSWORD });
    // Handed to someone else: it stays with the group, and the old owner's Bots are out.
    await f.domainStore.handOverRoom!({ roomId: f.room.id, tenantId: T, from: 'alice', to: 'bob' }, 100);
    // It comes archived; the new owner opens it again.
    await f.domain.updateRoom(f.room.id, { status: 'active' }, undefined, 'bob', T);
    expect(await f.vault.check(f.run(), made.id)).toMatchObject({ ok: false, reason: '频道凭据现在只给群主的 Bot 用' });
    expect(await f.vault.listRoom(bob, f.room.id)).toMatchObject({ canApprove: true, credentials: [{ id: made.id }] });
    await f.vault.update(bob, made.id, { policy: { approval: 'first_use' } });
    expect(await f.vault.check(f.run({ botId: f.bobs.id, botOwner: 'bob', requester: 'bob' }), made.id)).toMatchObject({ ok: false, needsApproval: true });
  });

  it('says on the card that it is the group’s', () => {
    const view = { label: 'GitHub 群号', origins: ['https://github.com'], group: true as const };
    expect(approvalReason(view, '市场周报').split('\n')[0]).toBe('这个 Bot 想在「市场周报」群里用频道凭据「GitHub 群号」登录 github.com');
    expect(approvalReason({ ...view, kind: 'api_key', origins: ['https://api.github.com'] }, '市场周报').split('\n')[0]).toBe('这个 Bot 想在「市场周报」群里用频道凭据「GitHub 群号」调用 api.github.com');
  });
});

describe('a Bot signing up for the group (§7.3)', () => {
  const signUp = (extra: Record<string, unknown> = {}) => ({ label: 'Example 群号', username: 'bot-demo@example.org', origin: 'https://signup.example.com/join', ...extra });
  async function made(f: Awaited<ReturnType<typeof setup>>, run = f.run()) {
    const answer = await f.vault.signUpForHost(run, signUp());
    if (!answer.ok) throw new Error(answer.reason);
    return answer.credential.id;
  }

  it('belongs to the group, and the owner’s one yes lets that Bot go on using it there', async () => {
    const f = await setup();
    const id = await made(f);
    expect(await f.vault.list(alice)).toEqual([]);
    expect((await f.vault.listRoom(bob, f.room.id)).credentials).toMatchObject([{ id, status: 'signing_up', createdBy: { kind: 'bot', botId: f.writer.id } }]);
    expect(await f.vault.check(f.run(), id)).toEqual({ ok: true, via: 'signing_up' });
    expect(await f.vault.check(f.run({ runId: 'run-2' }), id)).toMatchObject({ ok: false, needsApproval: false });
    // Nobody changes what the owner allowed while it is being made.
    await expect(f.vault.update(bob, id, { username: 'x@evil.test', password: PASSWORD, origins: ['https://evil.test'] })).rejects.toMatchObject({ status: 409 });
    for (let twice = 0; twice < 2; twice++) expect(await f.vault.signedUpForHost(f.run(), id, { origin: 'https://app.example.com/home' })).toMatchObject({ ok: true });
    expect(await f.vault.grants(alice, id)).toMatchObject([{ botId: f.writer.id, roomId: f.room.id, scope: 'lasting', grantedBy: 'alice' }]);
    expect(await f.vault.check(f.run({ runId: 'run-9' }), id)).toEqual({ ok: true, via: 'lasting' });
    expect(await f.vault.listForRun(f.run({ runId: 'run-9' }))).toMatchObject([{ id, group: true }]);
    // Another Bot is not in its list, and the same Bot in private or in another group is not this group.
    expect(await f.vault.check(f.run({ botId: f.reader.id }), id)).toMatchObject({ ok: false, needsApproval: false });
    const { roomId: _room, ...inPrivate } = f.run({ runId: 'run-9' });
    expect(await f.vault.check(inPrivate, id)).toMatchObject({ ok: false, needsApproval: false });
    expect(await f.vault.check(f.run({ roomId: 'room-other' }), id)).toMatchObject({ ok: false, needsApproval: false });
  });

  it('is refused for a Bot outside the group, another owner’s Bot, an archived group and a fourth account', async () => {
    const f = await setup();
    const refused = async (run: RunUseContext) => { const answer = await f.vault.signUpForHost(run, signUp()); expect(await f.vault.signUpRefusal(run)).toBe(answer.ok ? undefined : answer.reason); return answer.ok ? undefined : answer.reason; };
    expect(await refused(f.run({ botId: f.outside.id }))).toBe('这个 Bot 已经不在这个群里');
    expect(await refused(f.run({ botId: f.bobs.id, botOwner: 'bob', requester: 'bob' }))).toBe('频道凭据现在只给群主的 Bot 用');
    expect(await refused(f.run({ requester: 'bob' }))).toBe('别人借用 Bot 的对话里不能注册账号');
    for (let n = 0; n < SIGN_UPS_PER_RUN; n++) await made(f);
    expect(await f.vault.signUpForHost(f.run(), signUp())).toMatchObject({ ok: false, reason: `一个 Run 最多注册 ${SIGN_UPS_PER_RUN} 个账号` });
    await f.domain.updateRoom(f.room.id, { status: 'archived' }, undefined, 'alice', T);
    expect(await refused(f.run({ runId: 'run-2' }))).toBe('这个群归档了，频道凭据先不能用');
  });

  it('gives no permission when the Bot left the group before the account worked', async () => {
    const f = await setup();
    const id = await made(f);
    await f.domain.revokeRoomMember(f.room.id, f.writer.id, 'alice', T);
    expect(await f.vault.signedUpForHost(f.run(), id, { origin: 'https://signup.example.com/home' })).toMatchObject({ ok: false, reason: '这个 Bot 已经不在这个群里' });
    expect(await f.vault.grants(alice, id)).toEqual([]);
  });

  it('settles one nobody confirmed: an editor keeps the account, only the owner’s 「留下」 lets the Bot use it', async () => {
    const ended = new Set<string>();
    const f = await setup(async (_tenant, runId) => ended.has(runId));
    const [byEditor, byOwner, left] = [await made(f), await made(f, f.run({ runId: 'run-2' })), await made(f, f.run({ runId: 'run-3' }))];
    for (const id of ['run-1', 'run-2']) ended.add(id);
    expect((await f.vault.listRoom(bob, f.room.id)).credentials.map(item => item.status).sort()).toEqual(['signing_up', 'unconfirmed', 'unconfirmed']);
    expect(await f.vault.endSignUps(f.run({ runId: 'run-3' }))).toBe(1);
    expect(await f.vault.check(f.run(), byEditor)).toMatchObject({ ok: false, needsApproval: false });
    await expect(f.vault.keep(carol, byEditor)).rejects.toMatchObject({ status: 403 });
    await expect(f.vault.keep(dave, byEditor)).rejects.toMatchObject({ status: 404 });
    expect((await f.vault.keep(bob, byEditor)).status).toBe('active');
    expect(await f.vault.check(f.run({ runId: 'run-9' }), byEditor)).toMatchObject({ ok: false, needsApproval: true });
    await f.vault.keep(alice, byOwner);
    expect(await f.vault.check(f.run({ runId: 'run-9' }), byOwner)).toEqual({ ok: true, via: 'lasting' });
    f.clock.at += (UNCONFIRMED_KEEP_DAYS + 1) * 24 * 60 * 60_000;
    expect((await f.vault.managedInRooms(alice)).map(item => item.credential.id).sort()).toEqual([byEditor, byOwner].sort());
    expect(await f.store.get(T, left)).toBeUndefined();
  });

  it('gives a kept account’s permission only to a Bot that is still in the group', async () => {
    const f = await setup(async () => true);
    const id = await made(f);
    await f.vault.listRoom(alice, f.room.id);
    await f.domain.revokeRoomMember(f.room.id, f.writer.id, 'alice', T);
    await f.vault.keep(alice, id);
    expect(await f.vault.grants(alice, id)).toEqual([]);
  });

  it('adds a site the sign-up ended on only when the group’s owner says so, and tells only them', async () => {
    const f = await setup();
    const app = buildApp({ repository: new InMemoryRunRepository(), domain: f.domain, ownedBots: f.bots, principalTokens: {}, credentials: { vault: f.vault } });
    try {
      const id = await made(f), origin = 'https://auth.example-id.com';
      expect(await f.vault.signedUpForHost(f.run(), id, { origin: `${origin}/done` })).toMatchObject({ ok: true, suggested: origin });
      expect(await f.vault.fillForHost(f.run(), id, 'password', origin)).toMatchObject({ ok: false, reason: 'auth.example-id.com 还没加到这个账号上，等群主在「频道凭据」里加' });
      const told = async (scope: typeof alice) => (await app.aeeisPushMessages!(scope)).filter(item => item.kind === 'credential_site').map(item => item.url);
      expect(await told(alice)).toEqual([`/#room=${f.room.id}`]);
      for (const scope of [bob, carol, dave]) expect(await told(scope)).toEqual([]);
      await expect(f.vault.addSuggestedOrigin(bob, id, { origin })).rejects.toMatchObject({ status: 403 });
      expect((await f.vault.addSuggestedOrigin(alice, id, { origin })).origins).toContain(origin);
      expect(await f.vault.check(f.run({ runId: 'run-9' }), id)).toEqual({ ok: true, via: 'lasting' });
      expect(await told(alice)).toEqual([]);
    } finally { await app.close(); }
  });
});

describe('over HTTP', () => {
  const headers = (token: string) => ({ authorization: `Bearer ${token}` });
  const tokens = Object.fromEntries(['alice', 'bob', 'carol', 'dave'].map(id => [id, { id, tenantId: T, roles: ['owner'] }]));
  async function served() {
    const f = await setup();
    const repository = new InMemoryRunRepository();
    const engine = new AgentEngine(repository, { model: { pin: { model: 'fixture', endpoint: 'http://localhost', promptVersion: 'test' }, complete: async () => { throw new Error('not called'); } } });
    const app = buildApp({ repository, engine, domain: f.domain, ownedBots: f.bots, principalTokens: tokens as never, credentials: { vault: f.vault } });
    const call = (as: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers: headers(as), ...(payload === undefined ? {} : { payload: payload as object }) });
    return { ...f, repository, engine, app, call };
  }

  it('serves the page by role, without a value, and asks an editor for the key on a new host', async () => {
    const f = await served();
    try {
      const path = `/api/rooms/${f.room.id}/credentials`;
      const made = await f.call('bob', 'POST', path, apiKey());
      expect(made.statusCode, made.body).toBe(201);
      const id = made.json().id as string;
      expect((await f.call('alice', 'GET', path)).json()).toMatchObject({ enabled: true, canManage: true, canApprove: true, credentials: [{ id }] });
      expect((await f.call('carol', 'GET', path)).json().credentials).toEqual([{ id, label: 'GitHub 只读', kind: 'api_key', origins: ['https://api.github.com'], status: 'active' }]);
      expect((await f.call('dave', 'GET', path)).statusCode).toBe(404);
      expect((await f.call('carol', 'POST', path, apiKey())).statusCode).toBe(403);
      const moved = await f.call('bob', 'PUT', `/api/credentials/${id}`, { origin: 'https://evil.example' });
      expect(moved.statusCode).toBe(400);
      expect(moved.json().code).toBe('secret_needed');
      for (const answer of [made, moved, await f.call('alice', 'GET', path)]) expect(answer.body).not.toContain(KEY);
      expect((await f.call('alice', 'GET', '/api/credentials')).json().credentials).toEqual([]);
      expect((await f.call('bob', 'DELETE', `/api/credentials/${id}`)).statusCode).toBe(204);
    } finally { await f.app.close(); }
  });

  it('ends what a Bot was allowed in the group when it is taken out, its owner’s own logins too', async () => {
    const f = await served();
    try {
      const shared = await f.vault.createInRoom(alice, f.room.id, login());
      const own = await f.vault.create(alice, login({ policy: { rooms: [f.room.id] } }));
      const { roomId: _room, ...inPrivate } = f.run();
      for (const id of [shared.id, own.id]) { await f.vault.grant(alice, id, f.run(), 'lasting'); await f.vault.grant(alice, id, f.run({ botId: f.reader.id }), 'lasting'); }
      await f.vault.grant(alice, own.id, inPrivate, 'lasting');
      expect((await f.call('alice', 'DELETE', `/api/rooms/${f.room.id}/members/${f.writer.id}`)).statusCode).toBe(200);
      expect(await f.vault.check(f.run(), shared.id)).toMatchObject({ ok: false, reason: '这个 Bot 已经不在这个群里' });
      await f.domain.addRoomMember(f.room.id, f.writer.id, 'agent', 'alice', T);
      for (const id of [shared.id, own.id]) {
        expect(await f.vault.check(f.run({ runId: 'run-2' }), id)).toMatchObject({ ok: false, needsApproval: true });
        expect(await f.vault.check(f.run({ runId: 'run-2', botId: f.reader.id }), id)).toEqual({ ok: true, via: 'lasting' });
      }
      expect(await f.vault.check({ ...inPrivate, runId: 'run-2' }, own.id)).toEqual({ ok: true, via: 'lasting' });
    } finally { await f.app.close(); }
  });

  it('tells the owner and editors when the hourly login limit refused a fill, and nobody else', async () => {
    const f = await served();
    try {
      const made = await f.vault.createInRoom(alice, f.room.id, login({ policy: { approval: 'auto' } }));
      for (let n = 0; n < 6; n += 1) await f.vault.fillForHost(f.run({ runId: `run-${n}` }), made.id, 'password', 'https://github.com');
      const told = async (scope: typeof alice) => (await f.app.aeeisPushMessages!(scope)).filter(item => item.kind === 'credential_limit').map(item => item.url);
      expect(await told(alice)).toEqual(['/runs/run-5']);
      // An editor cannot open the owner's Run.
      expect(await told(bob)).toEqual([`/#room=${f.room.id}`]);
      expect(await told(carol)).toEqual([]);
      expect(await told(dave)).toEqual([]);
    } finally { await f.app.close(); }
  });

  it('keeps a group Run, with its pages and screenshots, to the owner (§12)', async () => {
    const f = await served();
    try {
      const eventsPage = vi.fn(async () => ({ events: [] }));
      Object.assign(f.repository, { eventsPage });
      const run = await f.engine.create({ goal: '登录看数', materials: [{ title: 'T', source: 'user-input', content: 'x' }], credentials: { botId: f.writer.id, roomId: f.room.id } } as never, 'alice', T);
      expect((await f.call('alice', 'GET', `/api/runs/${run.id}`)).statusCode).toBe(200);
      for (const person of ['bob', 'carol', 'dave']) for (const part of ['', '/events?limit=10', '/debug-bundle', '/graphs', '/artifacts/any/download']) {
        expect((await f.call(person, 'GET', `/api/runs/${run.id}${part}`)).statusCode, `${person} ${part}`).toBe(404);
      }
      expect(eventsPage).not.toHaveBeenCalled();
    } finally { await f.app.close(); }
  });
});
