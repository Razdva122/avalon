import { randomUUID } from 'crypto';
import type { ServerSocket, SpectatorAccess, SpectatorDecision } from '@avalon/types';
import { roomChannel, userChannel } from '@/helpers/channels';
import type { Room } from './index';

const retryDelay = 60_000;

/** One lifetime per room, keyed by account so reconnects and other tabs share decisions. */
export class RoleSpectators {
  private pending = new Map<string, string>();
  private approved = new Set<string>();
  private blocked = new Set<string>();
  private retryAt = new Map<string, number>();

  constructor(private room: Room) {}

  get active() {
    const { ai, nextRoomID, data } = this.room;
    return !ai && !nextRoomID && (data.stage !== 'started' || data.manager.game.stage !== 'end');
  }

  get publicIDs() {
    return this.active && this.approved.size ? [...this.approved] : undefined;
  }

  private notify(userID: string) {
    this.room.io.to(userChannel(userID)).emit('spectatorAccessChanged', this.room.roomID);
  }

  private canWatch(userID: string) {
    return this.active && userID !== this.room.leaderID && !this.room.players.includes(userID);
  }

  view(userID: string): SpectatorAccess {
    if (this.active && userID === this.room.leaderID) {
      return { status: 'host', requests: Array.from(this.pending, ([userID, requestID]) => ({ userID, requestID })) };
    }
    if (!this.canWatch(userID)) throw Error('forbidden');
    if (this.approved.has(userID)) {
      const { data } = this.room;
      if (data.stage !== 'started') return { status: 'approved' };
      const roles = Object.fromEntries(data.manager.game.players.map((player) => [player.userID, player.role.role]));
      return { status: 'approved', roles };
    }
    if (this.blocked.has(userID)) return { status: 'blocked' };
    if (this.pending.has(userID)) return { status: 'pending' };
    const retryAfterMs = (this.retryAt.get(userID) ?? 0) - Date.now();
    return retryAfterMs > 0 ? { status: 'declined', retryAfterMs } : { status: 'available' };
  }

  request(userID: string) {
    if (this.view(userID).status !== 'available') throw Error('forbidden');
    this.pending.set(userID, randomUUID());
    this.notify(this.room.leaderID);
    this.notify(userID);
  }

  decide(hostID: string, requestID: string, decision: SpectatorDecision) {
    if (hostID !== this.room.leaderID) throw Error('forbidden');
    const userID = [...this.pending].find(([, id]) => id === requestID)?.[0];
    if (!userID || !this.canWatch(userID)) throw Error('forbidden');
    this.pending.delete(userID);
    if (decision === 'allow') {
      this.approved.add(userID);
      // Publish the disclosure before the spectator can fetch the private role map.
      this.room.io
        .to(roomChannel(this.room.roomID))
        .emit('roleSpectatorsUpdated', this.room.roomID, [...this.approved]);
    } else if (decision === 'block') {
      this.blocked.add(userID);
    } else {
      this.retryAt.set(userID, Date.now() + retryDelay);
    }
    this.notify(hostID);
    this.notify(userID);
  }

  takeSeat(userID: string) {
    // Joining and leaving must not bypass a block or let someone spam the host.
    const pending = this.pending.delete(userID);
    if (this.approved.delete(userID) || pending) this.retryAt.set(userID, Date.now() + retryDelay);
    if (pending) this.notify(this.room.leaderID);
  }
}

export function registerSpectatorEndpoints(socket: ServerSocket, userID: string, rooms: Record<string, Room>) {
  const spectators = (id: string) => {
    const room = rooms[id];
    if (!socket.rooms.has(roomChannel(id)) || !room?.spectators.active) throw Error('forbidden');
    return room.spectators;
  };
  socket.on('getSpectatorAccess', (id, reply) => reply(spectators(id).view(userID)));
  socket.on('requestSpectatorAccess', (id, reply) => {
    spectators(id).request(userID);
    reply(true);
  });
  socket.on('decideSpectatorAccess', (id, requestID, decision, reply) => {
    spectators(id).decide(userID, requestID, decision);
    reply(true);
  });
}
