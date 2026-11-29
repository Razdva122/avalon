import { AiPause, compactRequest, type BotRequest } from './client';
import { getBotProfile } from './agents';
import { decisionPipeline, publicContext } from './pipeline';
import { AiService } from './service';
import { BotRoom } from './room';
import { Room } from '@/room';
import type { Manager } from '@/main';
import type { Server } from '@avalon/types';

const io = { to: () => io, except: () => io, emit: () => true } as unknown as Server;

test('live AI requests map current seats to public bot names and human nicknames', async () => {
  const host = {
    io,
    dbManager: { getUserByID: async () => ({ name: 'Дракон', email: 'private@example.com' }) },
  } as unknown as Manager;
  const service = new AiService(host);
  const room = (
    service as unknown as {
      createRoom: (id: string, owner: string, language: 'ru', count: 5) => BotRoom;
    }
  ).createRoom('nicknames', 'owner', 'ru', 5);
  room.joinAsHuman('owner');
  Room.prototype.startGame.call(room);
  if (room.data.stage !== 'started') throw Error('Not started');
  const human = room.data.manager.game.players.find((p) => p.userID === 'owner')!;
  room.data.manager.game.players.filter((p) => p !== human).forEach((p, i) => (p.index = i + 1));
  human.index = 5;
  const bot = room.data.manager.game.players.find((p) => p.userID !== 'owner')!;
  room.data.manager.game.leader = bot;
  room.data.manager.initRoomState();
  let input: BotRequest | undefined;
  Object.assign(room, {
    checkpoint: async () => {},
    decide: async (request: BotRequest) => {
      input = request;
      throw new AiPause('Captured');
    },
  });
  room.addMessage('owner', 'Дракону можно доверять');
  room.ai!.status = 'paused';
  room.ai!.canResumeTechnical = true;
  await room.run(true);
  expect(input).toBeDefined();
  const c = compactRequest(input!);
  expect(c).toHaveProperty(
    'playerNames',
    expect.arrayContaining([
      { seat: 5, name: 'Дракон' },
      { seat: bot.index, name: expect.stringMatching(/ · AI$/) },
    ]),
  );
  expect(JSON.stringify(c)).not.toContain('private@example.com');
  expect(input!.chat).toContainEqual(expect.objectContaining({ name: '5', text: 'Дракону можно доверять' }));
});

test('nickname mapping reaches human memory, decisions and public context without internal IDs', async () => {
  const request = {
    playerID: 'bot',
    name: '1',
    style: 'brief',
    task: 'Vote',
    speak: false,
    readAllChat: true,
    humanPlayerIDs: ['human'],
    choices: ['approve', 'reject'],
    playerNames: [
      { seat: 1, name: 'Дракон' },
      { seat: 2, name: 'Дракон' },
    ],
    state: {
      stage: 'votingForTeam',
      mission: 0,
      vote: 0,
      history: [],
      players: [
        { id: 'bot', index: 1, role: 'servant', features: {} },
        { id: 'human', index: 2, role: 'unknown', features: {} },
      ],
    },
    chat: [{ id: 'm1', name: '2', text: 'Дракону не доверяю' }],
  } as unknown as BotRequest;
  const phases: string[] = [];
  const contexts: unknown[] = [];
  const decide = decisionPipeline(async (_r, options) => {
    phases.push(options.phase!);
    contexts.push(options.context);
    return { choice: 0, speech: '', evidence: [] };
  });
  await decide(request);
  expect(phases).toEqual(['memory', 'decision']);
  for (const context of contexts) {
    expect(context).toHaveProperty('playerNames', [
      { seat: 1, name: 'Дракон' },
      { seat: 2, name: 'Дракон' },
    ]);
    expect(JSON.stringify(context)).not.toContain('"human"');
  }
  expect(publicContext(request, 'approve')).toHaveProperty('playerNames', [
    { seat: 1, name: 'Дракон' },
    { seat: 2, name: 'Дракон' },
  ]);
});

// Nicknames that could break prompt structure or be confused with seat numbers.
const unusualNames: [string, string][] = [
  ['double quotes', 'Дракон "Первый"'],
  ['single quote and backslash', "O'Neil \\ Jr."],
  ['JSON-like text', '{"seat":1,"name":"x"}'],
  ['line break', 'Первая строка\nВторая строка'],
  ['carriage return and tab', 'Ник\r\n\tс отступом'],
  ['emoji', '🐉 Дракон 🔥'],
  ['joined emoji', '👨‍👩‍👧 Семья'],
  ['bare seat number', '1'],
  ['seat number of another bot', '3'],
  ['hash seat', '#2'],
  ['seat word', 'Seat 4'],
  ['seat list', '2,3'],
];

const privateProfile = (name: string) => ({
  id: 'owner',
  name,
  email: 'private@example.com',
  password: '$2b$10$privatehashprivatehashprivatehashprivatehashpr',
  token: 'private-jwt-token',
  registrationDate: '2026-01-01T00:00:00.000Z',
});

async function captureLiveRequest(name: string) {
  const host = { io, dbManager: { getUserByID: async () => privateProfile(name) } } as unknown as Manager;
  const service = new AiService(host);
  const room = (
    service as unknown as {
      createRoom: (id: string, owner: string, language: 'ru', count: 5) => BotRoom;
    }
  ).createRoom('unusual-names', 'owner', 'ru', 5);
  room.joinAsHuman('owner');
  Room.prototype.startGame.call(room);
  if (room.data.stage !== 'started') throw Error('Not started');
  const players = room.data.manager.game.players;
  const human = players.find((p) => p.userID === 'owner')!;
  players.filter((p) => p !== human).forEach((p, i) => (p.index = i + 1));
  human.index = 5;
  room.data.manager.game.leader = players.find((p) => p !== human)!;
  room.data.manager.initRoomState();
  let input: BotRequest | undefined;
  Object.assign(room, {
    checkpoint: async () => {},
    decide: async (request: BotRequest) => {
      input = request;
      throw new AiPause('Captured');
    },
  });
  room.addMessage('owner', 'Сидящему на месте 3 не доверяю');
  room.ai!.status = 'paused';
  room.ai!.canResumeTechnical = true;
  await room.run(true);
  if (!input) throw Error('No request captured');
  const bots = players.filter((p) => p !== human).map((p) => ({ seat: p.index, name: getBotProfile(p.userID)!.name }));
  return { input, bots };
}

describe('unusual human nicknames in live bot requests', () => {
  test.each(unusualNames)('%s stays attached to the human seat', async (_case, name) => {
    const { input, bots } = await captureLiveRequest(name);
    const c = compactRequest(input);
    const names = c.playerNames!;

    // One entry per seat; the nickname is passed through unchanged and only for seat 5.
    expect(names.map((p) => p.seat).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(names.find((p) => p.seat === 5)).toEqual({ seat: 5, name });
    expect(names.filter((p) => p.name === name)).toEqual([{ seat: 5, name }]);
    // Bot seats keep their own public names, even when the nickname looks like their seat number.
    for (const bot of bots) expect(names).toContainEqual(bot);

    // Serialized model context keeps the exact mapping.
    expect(JSON.parse(JSON.stringify(c)).playerNames).toEqual(names);
    // The human chat author remains a seat number, never the nickname.
    expect(input.chat).toContainEqual(expect.objectContaining({ name: '5', text: 'Сидящему на месте 3 не доверяю' }));

    const serialized = JSON.stringify(c);
    for (const secret of ['private@example.com', '$2b$10$', 'private-jwt-token', '2026-01-01T00:00:00.000Z'])
      expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('"owner"');
  });
});

describe('unusual nicknames across memory, decision and public contexts', () => {
  const playerNames = [
    { seat: 1, name: 'Ланселот · AI' },
    { seat: 2, name: '3' },
    { seat: 3, name: '2' },
    { seat: 4, name: 'Дракон "Первый"\n🐉' },
  ];
  const request = {
    playerID: 'bot',
    name: '1',
    style: 'brief',
    task: 'Vote',
    speak: false,
    readAllChat: true,
    humanPlayerIDs: ['human-a', 'human-b', 'human-c'],
    choices: ['approve', 'reject'],
    // A copy, so a pipeline that mutates the request cannot also change the expected mapping.
    playerNames: structuredClone(playerNames),
    state: {
      stage: 'votingForTeam',
      mission: 0,
      vote: 0,
      history: [],
      players: [
        { id: 'bot', index: 1, role: 'servant', features: {} },
        { id: 'human-a', index: 2, role: 'unknown', features: {} },
        { id: 'human-b', index: 3, role: 'unknown', features: {} },
        { id: 'human-c', index: 4, role: 'unknown', features: {} },
      ],
    },
    chat: [
      { id: 'm1', name: '2', text: 'Я не «2», я «3»' },
      { id: 'm2', name: '3', text: 'А я «2»' },
      { id: 'm3', name: '4', text: 'Строка\n"с кавычками" 🐉' },
    ],
  } as unknown as BotRequest;

  test('seat-like and multiline names keep their seats in every context', async () => {
    const contexts: { phase: string; context: unknown }[] = [];
    const decide = decisionPipeline(async (_r, options) => {
      contexts.push({ phase: options.phase!, context: options.context });
      return { choice: 0, speech: '', evidence: [] };
    });
    await decide(request);
    expect(contexts.map((c) => c.phase)).toEqual(['memory', 'decision']);

    const all = [...contexts.map((c) => c.context), publicContext(request, 'approve')];
    for (const context of all) {
      expect(context).toHaveProperty('playerNames', playerNames);
      const roundTrip = JSON.parse(JSON.stringify(context)) as { playerNames: unknown };
      expect(roundTrip.playerNames).toEqual(playerNames);
      for (const id of ['human-a', 'human-b', 'human-c']) expect(JSON.stringify(context)).not.toContain(id);
    }
    // Chat authors stay bare seat numbers; names do not replace them.
    const memory = contexts[0].context as { chat: { by: string; text: string }[] };
    expect(memory.chat).toEqual([
      { by: '2', text: 'Я не «2», я «3»' },
      { by: '3', text: 'А я «2»' },
      { by: '4', text: 'Строка\n"с кавычками" 🐉' },
    ]);
  });

  test('public discussion passes the nickname mapping to the generator', async () => {
    const contexts: { phase: string; context: unknown }[] = [];
    const decide = decisionPipeline(async (_r, options) => {
      contexts.push({ phase: options.phase!, context: options.context });
      return { choice: 0, speech: '', publicReason: 'Беру «2» и «3»', evidence: [] };
    });
    await decide({
      ...request,
      task: 'Discuss the team',
      speak: true,
      publicDiscussion: true,
      choices: ['1,2', '2,3'],
      playerNames: structuredClone(playerNames),
      state: { ...request.state, stage: 'selectTeam' },
    } as BotRequest);

    const decision = contexts.find((c) => c.phase === 'decision');
    expect(decision).toBeDefined();
    expect(decision!.context).toHaveProperty('playerNames', playerNames);
    for (const id of ['human-a', 'human-b', 'human-c']) expect(JSON.stringify(decision!.context)).not.toContain(id);
  });
});
