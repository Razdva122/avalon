import { Manager } from './index';
import { deploymentRoomsHandler } from './deployment-rooms';
import { eventBus } from '@/helpers';
import type { Server, ServerSocket, StartedRoomState } from '@avalon/types';
import type { Request, Response } from 'express';
import type { DBManager } from '@/db';
import { BotRoom } from '@/ai/room';
import { Room } from '@/room';

test.each(['created', 'locked', 'started'] as const)('host can transfer ownership in a %s room', (stage) => {
  const { manager, handlers, broadcasts } = fixture(true);
  manager.createRoom('table', 'alice', ['alice', 'bob', 'carol', 'dave', 'eve']);
  const room = manager.rooms.table;
  if (stage === 'locked') room.toggleLockedState();
  if (stage === 'started') room.startGame();
  const gameLeader = room.data.stage === 'started' ? room.data.manager.game.leader.userID : undefined;

  handlers.transferHost('table', 'bob');

  expect(room.leaderID).toBe('bob');
  expect(room.calculateRoomState().players.find((player) => player.id === 'bob')?.isLeader).toBe(true);
  expect(broadcasts).toContainEqual(
    expect.objectContaining({
      event: 'roomUpdated',
      value: expect.objectContaining({ leaderID: 'bob' }),
    }),
  );
  if (room.data.stage === 'started') expect(room.data.manager.game.leader.userID).toBe(gameLeader);
  handlers.transferHost('table', 'carol');
  handlers.lockRoom('table');
  expect(room.leaderID).toBe('bob');
  expect(room.data.stage).toBe(stage);
});

test('ownership transfer rejects non-hosts, absent players, malformed input and replaced rooms', () => {
  const { manager, handlers } = fixture(true);
  manager.createRoom('table', 'bob', ['alice', 'bob']);
  const room = manager.rooms.table;
  handlers.transferHost('table', 'alice');
  expect(room.leaderID).toBe('bob');
  room.leaderID = 'alice';
  for (const target of ['spectator', '', null, ['bob'], 'alice']) handlers.transferHost('table', target);
  expect(room.leaderID).toBe('alice');
  room.nextRoomID = 'next';
  handlers.transferHost('table', 'bob');
  expect(room.leaderID).toBe('alice');
});

jest.mock('@/voice/runtime', () => ({
  createRoomVoice: () => ({ destroyRoom() {}, reconcile() {}, revokeSocket() {} }),
  registerVoiceEndpoints() {},
}));

test('only the current lobby host can assign and advance the shared manual timer', () => {
  const { manager, handlers, broadcasts } = fixture(true);
  manager.createRoom('table', 'alice', ['alice', 'bob', 'carol', 'dave', 'eve'], {
    roles: {},
    addons: {},
    features: { useCustomTimer: true },
  });
  const room = manager.rooms.table;
  handlers.setCustomTimerPlayer('table', 'bob');
  room.startGame();
  const timer = (room.calculateRoomState() as StartedRoomState).game.timer;
  expect(timer?.playerID).toBeUndefined();
  handlers.startCustomTimer('table', 120);
  handlers.setCustomTimerDuration('table', 180);
  handlers.setCustomTimerPlayer('table', 'eve');
  handlers.nextCustomTimerPlayer('table');
  expect((room.calculateRoomState() as StartedRoomState).game.timer).toMatchObject({ playerID: 'alice', active: true });
  expect(broadcasts).toContainEqual(
    expect.objectContaining({
      event: 'gameUpdated',
      value: expect.objectContaining({ timer: expect.objectContaining({ playerID: 'alice' }) }),
    }),
  );
  handlers.transferHost('table', 'bob');
  handlers.setCustomTimerDuration('table', 30);
  expect((room.calculateRoomState() as StartedRoomState).game.timer?.durationSeconds).toBe(180);
  handlers.setCustomTimerPlayer('table', 'eve');
  handlers.nextCustomTimerPlayer('table');
  expect((room.calculateRoomState() as StartedRoomState).game.timer?.playerID).toBe('alice');
  handlers.setCustomTimerPlayer('missing', 'alice');
  handlers.nextCustomTimerPlayer('missing');
});
jest.mock('@/ai/service', () => ({
  AiService: class {
    register() {}
  },
}));
jest.mock('@/achievements', () => ({ AchievementManager: class {} }));

test('owner can remove only the guest from a ready friend bot room', () => {
  const { manager, handlers } = fixture(true);
  const room = new BotRoom(
    'friend-room',
    'alice',
    manager.io,
    async () => ({ choice: 0, speech: '' }),
    async () => {},
    0,
    'en',
    5,
  );
  room.ai!.publicBotGame = true;
  room.ai!.withFriend = true;
  room.ai!.launchExpiresAt = Date.now() + 120000;
  room.joinAsHuman('alice');
  room.joinGame('guest');
  manager.rooms[room.roomID] = room;
  const deadline = room.ai!.launchExpiresAt;
  manager.updateRoomsList(room);
  expect(manager.roomListCutted[0]).toMatchObject({ aiHumanCount: 2, aiBotCount: 3, aiOpenSeats: 0 });
  handlers.kickPlayer(room.roomID, 'alice');
  handlers.kickPlayer(room.roomID, room.players[0]);
  expect(room.humanIDs).toEqual(['alice', 'guest']);
  handlers.kickPlayer(room.roomID, 'guest');
  expect(room.humanIDs).toEqual(['alice']);
  expect(room.players).not.toContain('guest');
  expect(room.players).toHaveLength(5);
  expect(room.ai!.launchExpiresAt).toBe(deadline);
  manager.updateRoomsList(room);
  expect(manager.roomListCutted[0]).toMatchObject({ aiHumanCount: 1, aiBotCount: 3, aiOpenSeats: 1 });
  room.joinGame('friend');
  room.ai!.status = 'running';
  handlers.kickPlayer(room.roomID, 'friend');
  expect(room.humanIDs).toEqual(['alice', 'friend']);
});

test('another player cannot kick the guest from a bot room', () => {
  const { manager, handlers } = fixture(true);
  const room = new BotRoom(
    'friend-room',
    'owner',
    manager.io,
    async () => ({ choice: 0, speech: '' }),
    async () => {},
    0,
    'en',
    5,
  );
  room.ai!.publicBotGame = true;
  room.ai!.withFriend = true;
  room.joinAsHuman('owner');
  room.joinGame('guest');
  manager.rooms[room.roomID] = room;
  handlers.kickPlayer(room.roomID, 'guest');
  expect(room.humanIDs).toEqual(['owner', 'guest']);
});

function fixture(auth = false) {
  const connections: ((socket: unknown) => void)[] = [];
  const broadcasts: { channel: string; event: string; value: unknown; detail?: unknown }[] = [];
  const io = {
    use() {},
    except() {
      return io;
    },
    on(event: string, fn: (socket: unknown) => void) {
      if (event === 'connection') connections.push(fn);
    },
    to(channel: string) {
      return {
        emit(event: string, value: unknown, detail?: unknown) {
          broadcasts.push({ channel, event, value, detail });
        },
      };
    },
  };
  const db = {
    getLastRooms: async () => [],
    getRoomFromDB: async (id: string) => (id === 'archive' ? { roomID: id, stage: 'started' } : null),
    getUserCompletedAchievements: async () => [],
  };
  const manager = new Manager(io as unknown as Server, db as unknown as DBManager);
  const connect = (userID?: string) => {
    const handlers: Record<string, (...args: unknown[]) => unknown> = {};
    const socket = {
      id: 'socket',
      data: userID ? { authUser: { id: userID } } : {},
      rooms: new Set<string>(['socket']),
      on(event: string, fn: (...args: unknown[]) => unknown) {
        handlers[event] = fn;
        return socket;
      },
      emit() {},
      join(id: string) {
        socket.rooms.add(id);
      },
      leave(id: string) {
        socket.rooms.delete(id);
      },
    };
    connections[connections.length - 1](socket as unknown as ServerSocket);
    return { handlers, socket };
  };
  return { manager, connect, ...connect(auth ? 'alice' : undefined), broadcasts };
}
beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  eventBus.removeAllListeners();
});

test('guest cannot subscribe arrays or private channel names; valid archives use room namespace', async () => {
  const { socket, handlers } = fixture();
  await handlers.joinRoom(['archive', 'alice'], () => {});
  await handlers.joinRoom('user:alice', () => {});
  expect([...socket.rooms]).toEqual(['socket']);
  await handlers.joinRoom('archive', () => {});
  expect([...socket.rooms]).toEqual(['socket', 'room:archive']);
});

test('authenticated users join only their namespaced personal channel', () => {
  expect([...fixture(true).socket.rooms]).toEqual(['socket', 'user:alice']);
});

test('joining twice and leaving another room cannot corrupt online counters', async () => {
  const { manager, handlers } = fixture();
  await handlers.joinRoom('archive', () => {});
  await handlers.joinRoom('archive', () => {});
  handlers.leaveRoom('other');
  expect(manager.onlineCounter.archive).toBe(1);
  handlers.leaveRoom('archive');
  expect(manager.onlineCounter.archive || 0).toBe(0);
});

test('one account cannot retain unlimited waiting rooms', () => {
  const { manager } = fixture(true);
  manager.createRoom('one', 'alice', ['alice']);
  manager.createRoom('two', 'alice', ['alice']);
  manager.createRoom('three', 'alice', ['alice']);
  expect(() => manager.createRoom('four', 'alice', ['alice'])).toThrow('roomLimit');
  expect(Object.keys(manager.rooms)).toHaveLength(3);
  manager.destroyRoom('one');
  expect(() => manager.createRoom('four', 'alice', ['alice'])).not.toThrow();
});

test('waiting rooms are actually released after idle TTL, not just hidden from lobby', () => {
  const { manager } = fixture();
  manager.createRoom('waiting', 'alice', ['alice']);
  jest.advanceTimersByTime(30 * 60000);
  expect(manager.rooms.waiting).toBeUndefined();
  expect(manager.roomListCutted).not.toEqual(expect.arrayContaining([expect.objectContaining({ uuid: 'waiting' })]));
});

test('deployment counts live games and waiting rooms even when archives fill the lobby response', () => {
  const { manager } = fixture();
  manager.createRoom('waiting', 'alice', ['alice']);
  manager.createRoom('locked', 'bob', ['bob']);
  manager.rooms.locked.toggleLockedState();
  for (const id of ['running', 'finished']) {
    manager.createRoom(id, 'charlie', ['charlie', 'bob', 'alice', 'dave', 'eve']);
    manager.rooms[id].startGame();
  }
  const finished = manager.rooms.finished;
  if (finished.data.stage !== 'started') throw Error('game did not start');
  finished.data.manager.game.endGame('manualy');
  const stopped = new BotRoom('stopped', 'alice', manager.io, async () => ({ choice: 0, speech: '' }));
  stopped.stop();
  manager.rooms.stopped = stopped;
  const archive = finished.calculateRoomState() as StartedRoomState;
  manager.generateRoomsListFromDB(
    Array.from({ length: 21 }, (_, i) => ({ ...archive, roomID: `archive-${i}`, createAt: '2099-01-01' })),
  );

  expect(manager.roomListCutted).toHaveLength(20);
  expect(manager.roomListCutted.every((room) => room.result)).toBe(true);
  expect(manager.getActiveRoomIDs().sort()).toEqual(['locked', 'running', 'waiting']);
});

test.each([
  ['127.0.0.1', {}, true],
  ['::1', {}, true],
  ['::ffff:127.0.0.1', {}, true],
  ['172.18.0.4', { 'x-forwarded-for': '127.0.0.1' }, false],
  ['127.0.0.1', { 'x-forwarded-for': '203.0.113.1' }, false],
])('deployment room route accepts only direct loopback requests (%s)', (remoteAddress, headers, allowed) => {
  const getActiveRoomIDs = jest.fn(() => ['active']);
  const request = { socket: { remoteAddress }, headers } as unknown as Request;
  const response = { status: jest.fn(), set: jest.fn(), end: jest.fn(), json: jest.fn() };
  response.status.mockReturnValue(response);
  response.set.mockReturnValue(response);
  deploymentRoomsHandler({ getActiveRoomIDs })(request, response as unknown as Response);
  if (allowed) {
    expect(response.json).toHaveBeenCalledWith({ activeRooms: ['active'] });
    expect(response.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  } else {
    expect(response.status).toHaveBeenCalledWith(404);
    expect(getActiveRoomIDs).not.toHaveBeenCalled();
  }
});

test.each(['manualy', 'rejectedVote'] as const)(
  'expired completed games remain in the lobby after ending with %s',
  async (reason) => {
    const { manager, handlers, broadcasts } = fixture();
    manager.createRoom('completed', 'alice', ['alice', 'bob', 'carol', 'dave', 'eve']);
    const room = manager.rooms.completed;
    room.startGame();
    if (room.data.stage !== 'started') throw Error('game did not start');
    room.data.manager.game.endGame(reason);
    jest.advanceTimersByTime(30 * 60000);

    expect(manager.rooms.completed).toBeUndefined();
    const list = jest.fn();
    await handlers.getRoomsList(list);
    expect(list).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ uuid: 'completed', result: expect.objectContaining({ reason }) }),
      ]),
    );
    expect(broadcasts.filter(({ event }) => event === 'roomsListUpdated').pop()?.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ uuid: 'completed', result: expect.objectContaining({ reason }) }),
      ]),
    );
  },
);

test('stopping a ready AI room removes it from lobby responses and broadcasts but keeps its direct link', async () => {
  const { BotRoom } = await import('@/ai/room');
  const { manager, handlers, broadcasts } = fixture(true);
  const room = new BotRoom('bot-ready', 'alice', manager.io, async () => ({ choice: 0, speech: '' }));
  room.joinAsHuman('alice');
  room.ai!.beginner = true;
  room.ai!.botDifficulty = 'regular';
  manager.rooms[room.roomID] = room;
  manager.updateRoomsList(room);
  expect(manager.roomListCutted).toContainEqual(
    expect.objectContaining({ uuid: room.roomID, aiStatus: 'ready', aiBeginner: true, aiBotDifficulty: 'regular' }),
  );

  room.stop();
  manager.updateRoomsList(room);
  const list = jest.fn();
  handlers.getRoomsList(list);
  expect(list).toHaveBeenCalledWith([]);
  expect(broadcasts.filter(({ event }) => event === 'roomsListUpdated').pop()?.value).toEqual([]);
  expect(manager.rooms[room.roomID]).toBe(room);
  const direct = jest.fn();
  await handlers.joinRoom(room.roomID, direct);
  expect(direct).toHaveBeenCalledWith(
    expect.objectContaining({ roomID: room.roomID, ai: expect.objectContaining({ status: 'stopped' }) }),
  );
});

test('startup lobby loading hides stopped archives and cannot restore a stopped live room from a stale snapshot', async () => {
  const { BotRoom } = await import('@/ai/room');
  const { manager, handlers } = fixture();
  manager.createRoom('human-ended', 'alice', ['alice', 'bob', 'carol', 'dave', 'eve']);
  const human = manager.rooms['human-ended'];
  human.startGame();
  if (human.data.stage !== 'started') throw Error('game did not start');
  human.data.manager.game.endGame('manualy');
  const saved = human.calculateRoomState() as StartedRoomState;
  const stopped = new BotRoom('live-stopped', 'alice', manager.io, async () => ({ choice: 0, speech: '' }));
  stopped.stop();
  manager.rooms[stopped.roomID] = stopped;
  manager.generateRoomsListFromDB([
    ...Array.from({ length: 55 }, (_, index) => ({
      ...saved,
      roomID: `stopped-${index}`,
      createAt: '2026-10-11T12:00:00.000Z',
      ai: { ...stopped.ai!, status: 'stopped' as const },
    })),
    { ...saved, roomID: stopped.roomID, ai: { ...stopped.ai!, status: 'running' } },
    {
      ...saved,
      roomID: 'ai-finished',
      ai: { ...stopped.ai!, status: 'finished', beginner: true, botDifficulty: 'regular' },
    },
    saved,
  ]);
  const list = jest.fn();
  handlers.getRoomsList(list);
  expect(list.mock.calls[0][0].map(({ uuid }: { uuid: string }) => uuid).sort()).toEqual([
    'ai-finished',
    'human-ended',
  ]);
  expect(list.mock.calls[0][0]).toContainEqual(
    expect.objectContaining({ uuid: 'ai-finished', aiBeginner: true, aiBotDifficulty: 'regular' }),
  );
});

test('new chat messages still broadcast when bounded history is full; retries do not', () => {
  const { manager, broadcasts } = fixture();
  manager.createRoom('chat-room', 'alice', ['alice']);
  const room = manager.rooms['chat-room'];
  for (let i = 0; i < 1000; i++) room.chat.addMessage(`message ${i}`, 'alice', String(i));
  room.addMessage('alice', 'newest', 'new');
  room.addMessage('alice', 'newest', 'new');
  expect(room.chat.history).toHaveLength(1000);
  expect(broadcasts.filter((event) => event.event === 'newMessage')).toEqual([
    expect.objectContaining({ channel: 'room:chat-room', value: expect.objectContaining({ text: 'newest' }) }),
  ]);
});

test('room responses distinguish saved archives and rooms replaced by the next game', async () => {
  const { manager, handlers } = fixture();
  const archive = jest.fn();
  await handlers.joinRoom('archive', archive);
  expect(archive).toHaveBeenCalledWith(expect.objectContaining({ archived: true }));
  manager.createRoom('live', 'alice', ['alice']);
  const live = jest.fn();
  await handlers.joinRoom('live', live);
  expect(live).toHaveBeenCalledWith(expect.objectContaining({ archived: false }));
  manager.rooms.live.nextRoomID = 'next';
  const replaced = jest.fn();
  await handlers.joinRoom('live', replaced);
  expect(replaced).toHaveBeenCalledWith(expect.objectContaining({ archived: true }));
});

test.each([29, 64])('a game ending %i minutes after creation keeps its room for 30 more minutes', async (minutes) => {
  const { manager, handlers } = fixture();
  manager.createRoom('postgame', 'alice', ['alice', 'bob', 'carol', 'dave', 'eve']);
  const room = manager.rooms.postgame;
  room.startGame();
  jest.advanceTimersByTime(minutes * 60000);
  if (room.data.stage !== 'started') throw Error('game did not start');
  room.data.manager.game.endGame('manualy');
  jest.advanceTimersByTime(30 * 60000 - 1);
  expect(manager.rooms.postgame).toBe(room);
  const state = jest.fn();
  await handlers.joinRoom('postgame', state);
  expect(state).toHaveBeenCalledWith(expect.objectContaining({ archived: false }));
  jest.advanceTimersByTime(1);
  expect(manager.rooms.postgame).toBeUndefined();
});

test('ordinary game sockets admit only the mixed-room human, never bot identities or spectators', async () => {
  const { BotRoom } = await import('@/ai/room');
  const { Room } = await import('@/room');
  const { manager, handlers } = fixture(true);
  const room = new BotRoom('mixed', 'alice', manager.io, async () => ({ choice: 0, speech: '' }));
  room.joinAsHuman('alice');
  manager.rooms.mixed = room;
  Room.prototype.startGame.call(room);
  room.ai!.status = 'running';
  if (room.data.stage !== 'started') throw Error('not started');
  const game = room.data.manager.game;
  game.leader = game.players.find((p) => p.userID === 'alice')!;
  handlers.selectPlayer('mixed', game.players[0].userID);
  expect(game.players[0].features.isSelected).toBe(true);
  room.ai!.status = 'paused';
  handlers.selectPlayer('mixed', game.players[0].userID);
  expect(game.players[0].features.isSelected).toBe(true);
  room.ai!.status = 'running';
  room.ai!.humanPlayerID = 'someone-else';
  handlers.selectPlayer('mixed', game.players[0].userID);
  expect(game.players[0].features.isSelected).toBe(true);
  room.stop();
});

test('expiring a finished bot room frees a slot and keeps the replay available', async () => {
  const { manager, handlers, broadcasts } = fixture(true);
  await Promise.resolve();
  const room = new BotRoom('finished-bot', 'bob', manager.io, async () => ({ choice: 0, speech: '' }));
  manager.rooms[room.roomID] = room;
  Room.prototype.startGame.call(room);
  if (room.data.stage !== 'started') throw Error('game did not start');
  room.data.manager.game.endGame('rejectedVote');
  room.ai!.status = 'finished';
  const snapshot = structuredClone(room.calculateRoomState());
  const load = jest.fn(async () => structuredClone(snapshot));
  Object.assign(manager.aiService, { archiveRepository: { load, hasTerminalReplay: async () => true } });

  for (let i = 0; i < 499; i++) manager.rooms[`active-${i}`] = { leaderID: 'bob' } as Room;
  manager.updateRoomsList(room);
  expect(() => manager.createRoom('new', 'alice', ['alice'])).toThrow('roomLimit');
  await jest.advanceTimersByTimeAsync(30 * 60000 - 1);
  expect(manager.rooms[room.roomID]).toBe(room);

  // Join starts against the live room but the chat lookup finishes after expiry.
  let resumeJoin!: (chat: []) => void;
  jest.spyOn(manager.chatService, 'history').mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resumeJoin = resolve;
      }),
  );
  const joiningReplay = jest.fn();
  const joining = handlers.joinRoom(room.roomID, joiningReplay);
  await Promise.resolve();

  await jest.advanceTimersByTimeAsync(1);
  expect(manager.rooms[room.roomID]).toBeUndefined();
  resumeJoin([]);
  await joining;
  expect(joiningReplay).toHaveBeenCalledWith(expect.objectContaining({ roomID: room.roomID, archived: true }));
  expect(broadcasts).toContainEqual({ channel: 'room:finished-bot', event: 'destroyRoom', value: 'finished-bot' });
  expect(manager.roomListCutted).toContainEqual(expect.objectContaining({ uuid: room.roomID, aiStatus: 'finished' }));
  const created = jest.fn();
  handlers.createRoom(created);
  expect(manager.rooms[created.mock.calls[0][0]]).toBeDefined();

  const replay = jest.fn();
  await handlers.joinRoom(room.roomID, replay);
  expect(replay).toHaveBeenCalledWith(
    expect.objectContaining({
      roomID: room.roomID,
      archived: true,
      ai: expect.objectContaining({ status: 'finished' }),
      game: expect.objectContaining({ stage: 'end', result: expect.objectContaining({ reason: 'rejectedVote' }) }),
    }),
  );
});

test('AI expiry retries a failed final replay write before releasing the room', async () => {
  const { manager, handlers } = fixture();
  const room = new BotRoom('stopped-bot', 'owner', manager.io, async () => ({ choice: 0, speech: '' }));
  manager.rooms[room.roomID] = room;
  Room.prototype.startGame.call(room);
  let saved = structuredClone(room.calculateRoomState());
  const save = jest
    .fn(async (state) => {
      saved = structuredClone(state);
    })
    .mockRejectedValueOnce(new Error('database unavailable'));
  Object.assign(manager.aiService, {
    archiveRepository: {
      load: async () => structuredClone(saved),
      hasTerminalReplay: async () => saved.ai?.status === 'stopped',
      save,
    },
  });
  room.stop();
  manager.updateRoomsList(room);

  await jest.advanceTimersByTimeAsync(30 * 60000);
  expect(save).toHaveBeenCalledTimes(1);
  expect(manager.rooms[room.roomID]).toBe(room);

  await jest.advanceTimersByTimeAsync(60000);
  expect(save).toHaveBeenCalledTimes(2);
  expect(manager.rooms[room.roomID]).toBeUndefined();
  const replay = jest.fn();
  await handlers.joinRoom(room.roomID, replay);
  expect(replay).toHaveBeenCalledWith(
    expect.objectContaining({
      archived: true,
      ai: expect.objectContaining({ status: 'stopped' }),
      game: expect.objectContaining({ stage: 'end', result: expect.objectContaining({ reason: 'manualy' }) }),
    }),
  );
});

test('stopped AI drafts expire without affecting active AI rooms', async () => {
  const { manager } = fixture();
  const decide = async () => ({ choice: 0, speech: '' });
  const draft = new BotRoom('draft', 'owner', manager.io, decide);
  const active = new BotRoom('active', 'owner', manager.io, decide);
  manager.rooms.draft = draft;
  manager.rooms.active = active;
  draft.stop();
  active.ai!.status = 'running';
  manager.updateRoomsList(draft);
  manager.updateRoomsList(active);

  await jest.advanceTimersByTimeAsync(30 * 60000);
  expect(manager.rooms.draft).toBeUndefined();
  expect(manager.rooms.active).toBe(active);
});

test('adopting a lobby as an AI room clears its ordinary expiry timer without destroying voice', () => {
  jest.useFakeTimers();
  try {
    const { manager } = fixture();
    const voice = jest.spyOn(manager.voice, 'destroyRoom');
    const before = jest.getTimerCount();
    manager.createRoom('lobby', 'owner', ['owner']);
    expect(jest.getTimerCount()).toBe(before + 1);
    const adopted = new BotRoom('lobby', 'owner', manager.io, async () => ({ choice: 0, speech: '' }));
    manager.rooms.lobby = adopted;
    manager.updateRoomsList(adopted);
    expect(jest.getTimerCount()).toBe(before);
    expect(manager.rooms.lobby).toBe(adopted);
    expect(voice).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

describe('spectator access in human games', () => {
  async function table() {
    const { manager, connect, broadcasts } = fixture();
    manager.createRoom('table', 'alice', ['alice', 'bob', 'carol', 'dave', 'eve']);
    const room = manager.rooms.table;
    const enter = async (id: string, roomID = 'table') => {
      const { handlers } = connect(id);
      await handlers.joinRoom(roomID, () => {});
      const call = (event: string, ...args: string[]) => {
        const reply = jest.fn();
        handlers[event](roomID, ...args, reply);
        expect(reply).toHaveBeenCalledTimes(1);
        return reply.mock.calls[0][0];
      };
      return {
        handlers,
        access: () => call('getSpectatorAccess'),
        request: () => call('requestSpectatorAccess'),
        decide: (request: string, choice: string) => call('decideSpectatorAccess', request, choice),
      };
    };
    const host = await enter('alice');
    const viewer = await enter('viewer');
    return { manager, room, enter, connect, broadcasts, host, viewer };
  }

  test.each(['created', 'locked', 'started'])(
    'approval in a %s room discloses identities but keeps roles private',
    async (stage) => {
      const { room, enter, broadcasts, host, viewer } = await table();
      if (stage === 'locked') room.toggleLockedState();
      if (stage === 'started') room.startGame();
      const other = await enter('other');
      broadcasts.length = 0;
      expect(viewer.request()).toBe(true);
      expect(viewer.access()).toEqual({ status: 'pending' });
      expect(viewer.request()).toHaveProperty('error');
      expect(broadcasts.filter((entry) => entry.channel === 'user:alice')).toEqual([
        { channel: 'user:alice', event: 'spectatorAccessChanged', value: 'table' },
      ]);
      expect(broadcasts.some((entry) => entry.channel === 'room:table')).toBe(false);
      const [{ requestID, userID }] = host.access().requests;
      expect(userID).toBe('viewer');
      expect(other.decide(requestID, 'allow')).toHaveProperty('error');
      expect(host.decide(requestID, 'allow')).toBe(true);
      expect(host.decide(requestID, 'block')).toHaveProperty('error');
      if (stage !== 'started') {
        expect(viewer.access()).toEqual({ status: 'approved' });
        expect(room.calculateRoomState().roleSpectatorIDs).toEqual(['viewer']);
        room.startGame();
      }
      if (room.data.stage !== 'started') throw Error('Game did not start');
      const game = room.data.manager.game;
      const roles = Object.fromEntries(game.players.map((p) => [p.userID, p.role.role]));
      expect(viewer.access()).toEqual({ status: 'approved', roles });
      expect((await enter('viewer')).access()).toEqual({ status: 'approved', roles });
      expect(other.access()).toEqual({ status: 'available' });
      expect(host.access()).toEqual({ status: 'host', requests: [] });
      expect(room.players).not.toContain('viewer');
      expect((room.calculateRoomState() as StartedRoomState).game.players.every((p) => p.role === 'unknown')).toBe(
        true,
      );
      expect(broadcasts).toContainEqual({
        channel: 'room:table',
        event: 'roleSpectatorsUpdated',
        value: 'table',
        detail: ['viewer'],
      });
      for (const id of [...room.players, undefined]) {
        expect(room.calculateRoomState(id).roleSpectatorIDs).toEqual(['viewer']);
      }
      for (const entry of broadcasts.filter((e) => e.event === 'roomUpdated' && e.channel === 'room:table')) {
        const state = entry.value as StartedRoomState;
        expect(state.game?.players.every((p) => p.role === 'unknown') ?? true).toBe(true);
      }
      viewer.handlers.leaveRoom('table');
      expect(viewer.access()).toHaveProperty('error');
      game.endGame('manualy');
      expect((await enter('viewer')).access()).toHaveProperty('error');
      expect(room.calculateRoomState().roleSpectatorIDs).toBeUndefined();
    },
  );

  test('each approval applies to just one pending spectator and leaves the other request intact', async () => {
    const { host, viewer, enter, room } = await table();
    const other = await enter('other');
    viewer.request();
    other.request();
    const [first, second] = host.access().requests;
    expect(host.decide(second.requestID, 'allow')).toBe(true);
    expect(host.access().requests).toEqual([first]);
    expect(viewer.access().status).toBe('pending');
    expect(room.calculateRoomState().roleSpectatorIDs).toEqual(['other']);
    room.startGame();
    expect(host.decide(first.requestID, 'allow')).toBe(true);
    expect(room.calculateRoomState().roleSpectatorIDs).toEqual(['other', 'viewer']);
    expect(viewer.access().roles).toEqual(other.access().roles);
    expect(() => room.startGame()).toThrow('forbidden');
  });

  test('only joined authenticated spectators can ask and only the current host can decide', async () => {
    const { host, viewer, connect, enter, room } = await table();
    const bob = await enter('bob');
    expect(connect().handlers.requestSpectatorAccess).toBeUndefined();
    const reply = jest.fn();
    connect('outsider').handlers.requestSpectatorAccess('table', reply);
    expect(reply).toHaveBeenCalledWith({ error: 'forbidden' });
    expect(host.request()).toHaveProperty('error');
    expect(bob.request()).toHaveProperty('error');
    expect(bob.access()).toHaveProperty('error');
    viewer.request();
    const [{ requestID }] = host.access().requests;
    host.handlers.transferHost('table', 'bob');
    expect(host.decide(requestID, 'allow')).toHaveProperty('error');
    expect(bob.access().requests).toEqual([{ userID: 'viewer', requestID }]);
    expect(bob.decide(requestID, 'anything')).toEqual({ error: 'invalidRequest' });
    room.startGame();
    expect(bob.decide(requestID, 'allow')).toBe(true);
    expect(viewer.access().roles).toBeDefined();
  });

  test('decline cools down, block survives reconnects and taking a seat, rematch starts clean', async () => {
    const { host, viewer, enter, broadcasts, room, manager } = await table();
    viewer.request();
    const old = host.access().requests[0].requestID;
    host.decide(old, 'decline');
    expect(viewer.access()).toEqual({ status: 'declined', retryAfterMs: 60000 });
    expect((await enter('viewer')).request()).toHaveProperty('error');
    jest.advanceTimersByTime(60000);
    expect(viewer.request()).toBe(true);
    expect(host.decide(old, 'allow')).toHaveProperty('error');
    expect(host.decide(host.access().requests[0].requestID, 'block')).toBe(true);
    const again = await enter('viewer');
    again.handlers.joinGame('table');
    expect(room.players).toContain('viewer');
    again.handlers.leaveGame('table');
    jest.advanceTimersByTime(120000);
    broadcasts.length = 0;
    expect(again.access()).toEqual({ status: 'blocked' });
    expect(again.request()).toHaveProperty('error');
    expect(broadcasts).toHaveLength(0);
    room.startGame();
    expect(viewer.request()).toHaveProperty('error');
    if (room.data.stage !== 'started') throw Error('Game did not start');
    room.data.manager.game.endGame('manualy');
    manager.restartRoom('table');
    expect((await enter('viewer', room.nextRoomID)).request()).toBe(true);
  });

  test.each([false, true])('taking a seat cancels a spectator request or grant (approved=%s)', async (approved) => {
    const { host, viewer, room } = await table();
    viewer.request();
    const [{ requestID }] = host.access().requests;
    if (approved) host.decide(requestID, 'allow');
    viewer.handlers.joinGame('table');
    expect(host.decide(requestID, 'allow')).toHaveProperty('error');
    expect(host.access().requests).toEqual([]);
    expect(room.calculateRoomState().roleSpectatorIDs ?? []).toEqual([]);
    room.startGame();
    expect(viewer.access()).toHaveProperty('error');
    expect(viewer.request()).toHaveProperty('error');
  });

  test('human spectator endpoints reject bot games and replaced rooms', async () => {
    const { room, viewer } = await table();
    room.ai = { status: 'ready', fallbacks: 0, message: '' };
    expect(viewer.request()).toHaveProperty('error');
    expect(viewer.access()).toHaveProperty('error');
    room.ai = undefined;
    room.nextRoomID = 'next';
    expect(viewer.request()).toHaveProperty('error');
  });
});
