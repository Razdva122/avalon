import { roomChannel, userChannel } from '@/helpers/channels';
import { publicRoomState } from '@/ai/public-state';
import type { TRoomState, Server, GameOptions, TVoteTarget, VoteInRoom } from '@avalon/types';
import type { TRoomData, TStartedRoomData } from '@/room/interface';
import { eventBus } from '@/helpers';
import { GameManager } from '@/core/game-manager';
import { Chat } from '@/room/chat';
import { RoleSpectators } from '@/room/spectators';
import * as _ from 'lodash';

export class Room {
  readonly spectators = new RoleSpectators(this);
  onChatMessage?: (entry: import('@avalon/types').ChatMessage) => void;
  persistChatMessage?: (userID: string, text: string, requestID?: string) => Promise<unknown>;
  ai?: import('@avalon/types').AiRoomState;
  roomID: string;
  nextRoomID?: string;
  committingBotStart = false;
  players: string[];
  leaderID: string;
  vote?: VoteInRoom;
  chat: Chat;
  options: GameOptions;
  data: TRoomData = { stage: 'created' };
  maxCapacity = 10;
  createAt: string;
  startAt?: string;
  io: Server;

  constructor(roomID: string, leaderID: string, players: string[], io: Server, options?: GameOptions) {
    this.io = io;
    this.roomID = roomID;
    this.players = players;
    this.leaderID = leaderID;
    this.chat = new Chat();
    this.options = options || { addons: {}, roles: {}, features: { wtfMode: false } };
    this.createAt = String(new Date());
  }

  joinGame(userID: string) {
    if (this.data.stage !== 'created') {
      throw new Error(`${userID} try to join game with id ${this.roomID} with stage ${this.data.stage}`);
    }

    if (!this.players.find((id) => id === userID) && this.players.length < this.maxCapacity) {
      this.spectators.takeSeat(userID);
      this.players.push(userID);
      this.updateRoomState();
    }
  }

  leaveGame(userID: string) {
    if (this.data.stage === 'started') {
      throw new Error(`${userID} try to leave game with id ${this.roomID} with stage 'started'`);
    }

    const userIndex = this.players.findIndex((id) => id === userID);

    if (userIndex !== -1) {
      this.players.splice(userIndex, 1);
    }

    if (userID === this.leaderID) {
      if (this.players.length === 0) {
        this.destroyRoom();
        return;
      } else {
        this.leaderID = this.players[0];
      }
    }

    this.updateRoomState();
  }

  addMessage(userID: string, message: string, requestID?: string) {
    const previous = this.chat.history[this.chat.history.length - 1];
    const entry = this.chat.addMessage(message, userID, requestID);
    if (entry !== previous && entry === this.chat.history[this.chat.history.length - 1]) {
      this.io.to(roomChannel(this.roomID)).emit('newMessage', {
        id: entry.id,
        roomID: this.roomID,
        text: entry.message,
        author: userID,
      });
      this.updateRoomState(true);
    }
    return entry;
  }

  toggleLockedState() {
    if (this.data.stage === 'created') {
      this.data = { stage: 'locked' };
    } else if (this.data.stage === 'locked') {
      this.data = { stage: 'created' };
    }

    this.updateRoomState();
  }

  updateRoomState(direct: boolean = false, chatOnly = false) {
    if (direct) {
      this.players.forEach((playerID) => {
        this.io
          .to(userChannel(playerID))
          .emit('roomUpdated', publicRoomState(this.calculateRoomState(playerID)), chatOnly);
      });

      this.io
        .except(this.players.map(userChannel))
        .to(roomChannel(this.roomID))
        .emit('roomUpdated', publicRoomState(this.calculateRoomState()), chatOnly);
    } else {
      this.io.to(roomChannel(this.roomID)).emit('roomUpdated', publicRoomState(this.calculateRoomState()), chatOnly);
    }
  }

  protected createStartedGame(
    players: string[],
    selectedRole?: { userID: string; role: import('@avalon/types').TRoles },
  ): TStartedRoomData {
    const manager = new GameManager(players, this.options, this.io, this.roomID, selectedRole);
    return { stage: 'started', startAt: String(new Date()), manager };
  }

  startGame(selectedRole?: { userID: string; role: import('@avalon/types').TRoles }) {
    if (this.data.stage === 'started') throw Error('forbidden');
    this.data = this.createStartedGame(this.players, selectedRole);
    this.startAt = this.data.startAt;
    this.updateRoomState(true);
  }

  calculateRoomState(userID?: string): TRoomState {
    return this.roomStateFor(this.data, this.players, userID);
  }

  protected roomStateFor(
    data: TStartedRoomData,
    players: string[],
    userID?: string,
  ): import('@avalon/types').StartedRoomState;
  protected roomStateFor(data: TRoomData, players: string[], userID?: string): TRoomState;
  protected roomStateFor(data: TRoomData, players: string[], userID?: string): TRoomState {
    const roomState = {
      ai: this.ai,
      roleSpectatorIDs: this.spectators.publicIDs,
      archived: Boolean(this.nextRoomID),
      roomID: this.roomID,
      leaderID: this.leaderID,
      vote: this.vote,
      chat: this.chat.history,
      options: this.options,
      players: players.map((id) => ({ id, isLeader: id === this.leaderID })),
      createAt: this.createAt,
    };

    if (data.stage === 'started') {
      return {
        ...roomState,
        startAt: data.startAt,
        stage: data.stage,
        game: data.manager.prepareStateForUser(userID),
      };
    } else {
      return {
        ...roomState,
        stage: data.stage,
      };
    }
  }

  updateOptions(options: GameOptions) {
    if (options.addons.trapper && options.addons.plotCards) {
      throw new Error('Trapper cannot be combined with plot cards');
    }
    this.options = options;
    this.updateRoomState();
  }

  startVoteFor(target: TVoteTarget) {
    if (target === 'endGame' || target === 'endAndRestartGame') {
      if (this.data.stage !== 'started' || this.data.manager.game.stage === 'end') {
        throw new Error(`Cant vote: ${target} in room with stage: ${this.data.stage}`);
      }

      if (this.vote) {
        throw new Error(`Cant start vote: ${target} in room with vote: ${this.vote.target}`);
      }

      this.vote = {
        target,
        votes: this.players.map((id) => ({
          id,
          isLeader: id === this.leaderID,
          voteResult: undefined,
        })),
        result: {
          total: this.players.length,
          yes: 0,
          no: 0,
          required: Math.floor(this.players.length / 2) + 1,
        },
      };
    }

    this.updateRoomState(true);
  }

  makeVote(userID: string, result: boolean) {
    if (!this.vote) {
      throw new Error('There are no active votes');
    }

    const userVote = this.vote.votes.find((player) => player.id === userID);

    if (!userVote || userVote.voteResult !== undefined) {
      throw new Error('You cannot participate in this vote');
    }

    userVote.voteResult = result;

    this.vote.result[result ? 'yes' : 'no'] += 1;

    if (this.vote.result.yes >= this.vote.result.required) {
      this.endVoteFor(this.vote.target);
    } else if (this.vote.result.no >= this.vote.result.total - this.vote.result.required + 1) {
      this.vote = undefined;
    }

    this.updateRoomState(true);
  }

  endVoteFor(target: TVoteTarget) {
    this.vote = undefined;

    if (target === 'endAndRestartGame' || target === 'endGame') {
      if (this.data.stage !== 'started' || this.data.manager.game.stage === 'end') {
        throw new Error(`Cant end vote: ${target} in room with stage: ${this.data.stage}`);
      }

      this.data.manager.game.endGame('manualy');
    }

    if (target === 'endAndRestartGame') {
      eventBus.emit('restartRoom', this);
    }
  }

  shuffle() {
    if (this.data.stage === 'started') {
      throw new Error('You cant shuffle started game');
    }

    this.players = _.shuffle(this.players);

    this.updateRoomState();
  }

  protected destroyRoom() {
    eventBus.emit('destroyRoom', this);
  }
}
