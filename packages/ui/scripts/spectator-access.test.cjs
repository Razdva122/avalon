const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const vue = require('vue');
const { createI18n } = require('vue-i18n');

const translations = {};
const localSource = fs.readFileSync(require.resolve('../src/components/view/panels/spectatorMessages.ts'), 'utf8');
new Function(
  'exports',
  ts.transpileModule(localSource, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
)(translations);

const source = fs.readFileSync(require.resolve('../src/helpers/composables/useSpectatorAccess.ts'), 'utf8');
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;

function fixture(t, id = 'viewer') {
  const handlers = {};
  const calls = [];
  const socket = {
    connected: true,
    on: (name, fn) => (handlers[name] = fn),
    off: (name) => delete handlers[name],
    timeout: () => socket,
    emitWithAck: (...args) => new Promise((resolve) => calls.push({ args, resolve })),
  };
  const runtime = { ...vue, onUnmounted: vue.onScopeDispose };
  const exports = {};
  new Function('require', 'exports', code)((name) => (name === 'vue' ? runtime : { socket }), exports);
  const scope = vue.effectScope();
  const user = vue.ref(id);
  const uuid = vue.ref('table');
  const snapshot = vue.ref(1);
  const room = vue.ref({
    roomID: 'table',
    players: [{ id: 'alice' }, { id: 'bob' }],
    stage: 'locked',
    leaderID: 'alice',
  });
  const spectator = scope.run(() => exports.useSpectatorAccess(() => uuid.value, room, user, snapshot));
  t.after(() => {
    scope.stop();
    assert.deepEqual(handlers, {});
  });
  return { room, user, uuid, snapshot, spectator, handlers, calls };
}

test('disclosure updates all seats without replacing the game or jumping out of history', async (t) => {
  const f = fixture(t, 'bob');
  f.room.value.stage = 'started';
  f.room.value.game = { stage: 'selectTeam', mission: 1 };
  f.room.value.pointer = 2;
  const game = f.room.value.game;
  f.handlers.roleSpectatorsUpdated('other', ['wrong']);
  assert.equal(f.room.value.roleSpectatorIDs, undefined);
  f.handlers.roleSpectatorsUpdated('table', ['viewer']);
  await vue.nextTick();
  assert.deepEqual(f.room.value.roleSpectatorIDs, ['viewer']);
  assert.equal(f.room.value.game, game);
  assert.equal(f.room.value.pointer, 2);
  assert.equal(f.calls.length, 0);
  assert.equal(f.spectator.roles, undefined);
  f.room.value.leaderID = 'bob';
  await vue.nextTick();
  assert.deepEqual(f.calls[0].args, ['getSpectatorAccess', 'table']);
  f.calls[0].resolve({ status: 'host', requests: [{ requestID: 'r', userID: 'viewer' }] });
  await vue.nextTick();
  assert.equal(f.spectator.access.requests.length, 1);
  f.room.value.leaderID = 'alice';
  await vue.nextTick();
  assert.equal(f.spectator.access, undefined);
});

test('deal beats a delayed lobby response, role switches refresh and disconnect clears secrets', async (t) => {
  const f = fixture(t);
  f.handlers.roleSpectatorsUpdated('table', ['viewer']);
  f.room.value.stage = 'started';
  f.room.value.game = { stage: 'selectTeam', mission: 1 };
  await vue.nextTick();
  assert.equal(f.calls.length, 2);
  f.calls[1].resolve({ status: 'approved', roles: { alice: 'goodLancelot' } });
  f.calls[0].resolve({ status: 'approved' });
  await vue.nextTick();
  assert.equal(f.spectator.roles.alice, 'goodLancelot');
  f.room.value.game.stage = 'switchLancelots';
  await vue.nextTick();
  f.calls[2].resolve({ status: 'approved', roles: { alice: 'evilLancelot' } });
  await vue.nextTick();
  assert.equal(f.spectator.roles.alice, 'evilLancelot');
  f.handlers.disconnect();
  assert.equal(f.spectator.roles, undefined);
  f.snapshot.value++;
  await vue.nextTick();
  f.calls.at(-1).resolve({ status: 'approved', roles: { alice: 'evilLancelot' } });
  await vue.nextTick();
  assert.equal(f.spectator.roles.alice, 'evilLancelot');
  f.room.value.game.stage = 'end';
  await vue.nextTick();
  assert.equal(f.spectator.active, false);
  assert.equal(f.spectator.roles, undefined);
});

test('late approvals cannot reveal roles to a seated player, another account or another room', async (t) => {
  const f = fixture(t);
  f.handlers.roleSpectatorsUpdated('table', ['viewer']);
  f.handlers.spectatorAccessChanged('other');
  assert.equal(f.calls.length, 1);
  f.user.value = 'bob';
  await vue.nextTick();
  f.calls[0].resolve({ status: 'approved', roles: { alice: 'merlin' } });
  await vue.nextTick();
  assert.equal(f.spectator.access, undefined);
  f.user.value = 'viewer';
  await vue.nextTick();
  f.uuid.value = 'rematch';
  await vue.nextTick();
  f.calls.at(-1).resolve({ status: 'approved', roles: { alice: 'merlin' } });
  await vue.nextTick();
  assert.equal(f.spectator.roles, undefined);
  assert.equal(f.spectator.access, undefined);
});

function panelFixture(t, access) {
  const { parse, compileScript } = require('@vue/compiler-sfc');
  const filename = require.resolve('../src/components/view/panels/SpectatorPanel.vue');
  const { descriptor } = parse(fs.readFileSync(filename, 'utf8'), { filename });
  const js = ts.transpileModule(compileScript(descriptor, { id: 'spectator-panel' }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const imports = {
    vue,
    'vue-i18n': { useI18n: ({ messages }) => createI18n({ legacy: false, messages, locale: 'ru' }).global },
    './spectatorMessages': translations,
    '@/store': { useStore: () => ({ state: { profile: { id: 'user' } } }) },
    '@/components/user/UserPreview.vue': {},
    '@/helpers/event-bus': {},
  };
  const exports = {};
  new Function('require', 'exports', js)((id) => imports[id], exports);
  const scope = vue.effectScope();
  t.after(() => scope.stop());
  const props = vue.reactive({ access, ids: [], started: false, failed: false, busy: false });
  const events = [];
  const panel = scope.run(() => exports.default.setup(props, { expose() {}, emit: (...args) => events.push(args) }));
  return { props, panel: vue.proxyRefs(panel), events };
}

test('the next viewer in the queue needs a separate deliberate decision', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = { requestID: 'first', userID: 'one' };
  const second = { requestID: 'second', userID: 'two' };
  const { panel, props, events } = panelFixture(t, { status: 'host', requests: [first, second] });
  assert.equal(panel.dialog, 'decide');
  panel.close();
  panel.openAction();
  assert.equal(panel.dialog, 'decide');
  panel.decide('allow');
  props.access.requests.shift();
  await vue.nextTick();
  panel.decide('allow');
  assert.deepEqual(events, [['decide', 'first', 'allow']]);
  t.mock.timers.tick(500);
  panel.decide('block');
  assert.deepEqual(events[1], ['decide', 'second', 'block']);
  props.access.requests.shift();
  await vue.nextTick();
  assert.equal(panel.dialog, undefined);
});

test('personal request status never replaces the public disclosure or lets the viewer resubmit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { panel, props, events } = panelFixture(t, { status: 'available' });
  props.ids = ['other'];
  assert.equal(panel.disclosure, 'Зритель увидит все роли');
  panel.openAction();
  panel.sendRequest();
  props.access = { status: 'pending' };
  await vue.nextTick();
  assert.equal(panel.dialog, undefined);
  props.started = true;
  props.access = { status: 'declined', retryAfterMs: 12500 };
  await vue.nextTick();
  assert.match(panel.countdown, /0:13$/);
  t.mock.timers.tick(3000);
  assert.match(panel.countdown, /0:10$/);
  panel.sendRequest();
  props.access = { status: 'blocked' };
  await vue.nextTick();
  assert.equal(panel.countdown, undefined);
  assert.equal(panel.action.label, translations.spectatorMessages.ru.spectators.blocked);
  assert.equal(panel.disclosure, 'Зритель видит все роли');
  panel.sendRequest();
  assert.deepEqual(events, [['request']]);
});
