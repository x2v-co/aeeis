import { channelRoom } from './channel-metadata.js';
import type { CredentialRoom } from './credential-vault.js';
import type { Room } from './contracts.js';
import type { OwnedBotStore } from './owned-bots.js';
import type { RoomMembershipRepository } from './room-membership.js';

/**
 * Credential vault §7.2: a group as its own credentials need it, read from the room, its members and its owner's Bots
 * each time and never cached, so leaving, archiving or a new owner counts at the next use. A private chat is no group.
 */
export function credentialRooms(stores: {
  rooms: { getRoom(id: string): Promise<Room | undefined> };
  memberships: Pick<RoomMembershipRepository, 'list'>;
  bots: Pick<OwnedBotStore, 'list'>;
}) {
  return async (tenantId: string, roomId: string): Promise<CredentialRoom | undefined> => {
    const stored = await stores.rooms.getRoom(roomId);
    const room = stored && (stored.tenantId ?? 'local') === tenantId ? channelRoom(stored) : undefined;
    if (!room || room.chat === 'direct') return undefined;
    const owner = room.owner ?? 'owner';
    const [members, bots] = await Promise.all([stores.memberships.list(roomId, tenantId), stores.bots.list({ owner, tenantId })]);
    const active = members.filter(member => member.status === 'active');
    return {
      title: room.title, owner, active: room.status === 'active',
      people: active.flatMap(member => member.principalId !== owner && (member.role === 'editor' || member.role === 'viewer') ? [{ id: member.principalId, role: member.role }] : []),
      bots: bots.filter(bot => !bot.retiredAt && bot.owner === owner && bot.tenantId === tenantId && active.some(member => member.principalId === bot.id)).map(bot => ({ id: bot.id, name: bot.name })),
    };
  };
}
