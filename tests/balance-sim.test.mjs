import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let expedition;
let sim;
let setup;
let gameLoop;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
  setup = await vite.ssrLoadModule('/src/engine/setup.ts');
  gameLoop = await vite.ssrLoadModule('/src/engine/gameLoop.ts');
  sim = await vite.ssrLoadModule('/scripts/balance-sim.mjs');
});

after(async () => {
  await vite?.close();
});

const engine = () => ({ room, expedition });

test('policies receive only their own seat snapshot and never evaluator truth', async () => {
  const observed = [];
  const row = await sim.simulateMatch(engine(), {
    seed: 101,
    mix: 'all_cooperative',
    mode: 'expedition',
    maxSteps: 5000,
    observer: {
      onPolicyInput({ seatId, snapshot }) {
        observed.push({ seatId, snapshot });
      },
    },
  });

  assert.match(row.status, /^valid_win_(good|evil)$/, 'fixture must finish as a valid match');
  assert.equal(row.roles.length, 5);
  assert.equal(row.roles.filter((entry) => entry.side === 'good').length, 3);
  assert.equal(row.roles.filter((entry) => entry.side === 'evil').length, 2);
  assert.ok(observed.length > 20, 'policy decisions must be observed');

  for (const { seatId, snapshot } of observed) {
    assert.equal(snapshot.private.seatId, seatId);
    assert.ok(snapshot.private.role, 'a policy may read its own role');
    assert.equal(snapshot.private.allRoles, undefined, 'finished-state allRoles is evaluator-only');
    assert.equal('token' in snapshot, false, 'a policy must never receive a capability token');
    assert.equal('store' in snapshot, false, 'a policy must never receive the room store');
    assert.equal('players' in snapshot, false, 'true player records are evaluator-only');
    assert.equal(snapshot.phase === 'finished', false, 'policies never act on a finished match');
    assert.equal(JSON.stringify(snapshot.public).includes('"role"'), false);
    assert.equal(JSON.stringify(snapshot.public).includes('"side"'), false);
    if (snapshot.expedition) {
      assert.equal(snapshot.expedition.grid.width, 7);
      assert.equal(snapshot.expedition.grid.height, 5);
      assert.equal(snapshot.expedition.maxTurns, 20, 'default room must use R0 max turns');
      assert.equal(snapshot.expedition.self.maxHp, 3, 'default room must use R0 player HP');
      assert.equal(snapshot.expedition.self.maxAp, 3, 'default room must use R0 AP');
      if (snapshot.expedition.guardian.maxHp > 0) {
        assert.equal(snapshot.expedition.guardian.maxHp, 3, 'default room must use R0 guardian HP');
      }
    }
  }
});

test('default role/leader randomness still works while injection is exact', () => {
  const config = {
    playerCount: 5,
    specialRoles: ['merlin', 'assassin'],
    humanPlayerIndex: 0,
    useLakeOfAvalon: true,
  };
  const seededPlayers = setup.assignRoles(config, () => 0.5);
  assert.equal(seededPlayers.length, 5);
  assert.equal(seededPlayers.filter((player) => player.side === 'good').length, 3);
  assert.equal(seededPlayers.filter((player) => player.side === 'evil').length, 2);

  const seededState = gameLoop.createInitialGameState(config, seededPlayers, () => 0.6);
  assert.equal(seededState.leaderIndex, 3, 'injected leader randomness is exact');
  assert.equal(seededState.lakeHolder, 4);

  const defaultPlayers = setup.assignRoles(config);
  assert.equal(defaultPlayers.length, 5);
  assert.equal(defaultPlayers.filter((player) => player.side === 'good').length, 3);
  const defaultState = gameLoop.createInitialGameState(config, defaultPlayers);
  assert.ok(Number.isInteger(defaultState.leaderIndex));
  assert.ok(defaultState.leaderIndex >= 0 && defaultState.leaderIndex < 5);
});

test('same seed reproduces the same full match, roles and leader', async () => {
  const spec = { seed: 2026, mix: 'all_random', mode: 'expedition', maxSteps: 5000 };
  const first = await sim.simulateMatch(engine(), spec);
  const second = await sim.simulateMatch(engine(), spec);

  assert.deepEqual(second, first, 'seeded randomness must make the whole match replayable');
  assert.equal(first.roles.filter((entry) => entry.side === 'good').length, 3);
  assert.equal(first.roles.filter((entry) => entry.side === 'evil').length, 2);
});

test('a small cross-mix sample completes as full matches, not expedition-only toys', async () => {
  const specs = [
    { seed: 31, mix: 'all_cautious', mode: 'expedition' },
    { seed: 32, mix: 'mixed_covert', mode: 'expedition' },
    { seed: 33, mix: 'mixed_early', mode: 'classic' },
    { seed: 34, mix: 'role_targeted', mode: 'classic' },
  ];
  for (const spec of specs) {
    const row = await sim.simulateMatch(engine(), { ...spec, maxSteps: 5000 });
    assert.match(
      row.status,
      /^valid_win_(good|evil)$/,
      `${spec.mix}/${spec.mode}/${spec.seed} should be a valid full match, got ${row.status}`
    );
    assert.ok(row.steps > 0);
    assert.ok(row.rounds >= 3, 'a decided match has at least three resolved missions');
    assert.ok(row.missions.length >= 3);
    assert.ok(row.classicControl === (spec.mode === 'classic'));
  }
});

test('expedition rules seam defaults to R0 and an explicit R0 copy is byte-identical', () => {
  const sides = (seatId) => (seatId === 0 ? 'evil' : 'good');
  const implicit = expedition.createExpedition('default-rules', 0, [0, 1], sides);
  const explicit = expedition.createExpedition(
    'default-rules',
    0,
    [0, 1],
    sides,
    { ...sim.R0_EXPEDITION_RULES }
  );

  assert.deepEqual(implicit.rules, sim.R0_EXPEDITION_RULES);
  assert.deepEqual(explicit, implicit, 'the seam must not change default state');

  const custom = expedition.createExpedition('custom-rules', 0, [0, 1], sides, {
    playerHp: 2,
    ap: 2,
    attackCooldown: 0,
    guardianHp: 4,
    guardianRange: 1,
    maxTurns: 15,
  });
  const customView = expedition.expeditionViewFor(custom, 0);
  assert.equal(custom.maxTurns, 15);
  assert.equal(custom.guardian.maxHp, 4);
  assert.equal(customView.self.maxHp, 2);
  assert.equal(customView.self.maxAp, 2);
});

test('room store seam keeps R0 defaults and can disable Lake and override expedition rules', async () => {
  const store = room.createRoomStore({
    rateLimitMax: 1_000_000,
    rateLimitWindowMs: 0,
    now: () => 0,
    roomTtlMs: 10 ** 12,
    random: () => 0.5,
    useLakeOfAvalon: false,
    expeditionRules: { guardianHp: 4 },
  });
  const host = await store.createRoom({ name: 'Sim0', mode: 'expedition' });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < 5; index += 1) {
    const joined = await store.joinRoom(host.joinCode, { name: `Sim${index}` });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const snapshot = await store.getSnapshot(host.roomId, 0, host.token);
  assert.equal(snapshot.public.lakeHolder, null, 'Lake control is off');
  assert.equal(snapshot.private.allRoles, undefined);

  const defaultStore = room.createRoomStore({
    rateLimitMax: 1_000_000,
    rateLimitWindowMs: 0,
    now: () => 0,
    roomTtlMs: 10 ** 12,
    random: () => 0.5,
  });
  const defaultHost = await defaultStore.createRoom({ name: 'Def0', mode: 'expedition' });
  const defaultMembers = [{ seatId: 0, token: defaultHost.token }];
  for (let index = 1; index < 5; index += 1) {
    const joined = await defaultStore.joinRoom(defaultHost.joinCode, {
      name: `Def${index}`,
    });
    defaultMembers.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of defaultMembers) {
    await defaultStore.setReady(defaultHost.roomId, member.seatId, member.token, true);
  }
  await defaultStore.startRoom(defaultHost.roomId, 0, defaultHost.token);
  const defaultSnapshot = await defaultStore.getSnapshot(
    defaultHost.roomId,
    0,
    defaultHost.token
  );
  assert.notEqual(defaultSnapshot.public.lakeHolder, null, 'Lake stays on by default');
});

test('Wilson intervals and paired effect helpers stay bounded and finite', () => {
  const ci = sim.wilsonInterval(50, 100);
  assert.ok(ci.lower > 0 && ci.lower < 0.5);
  assert.ok(ci.upper > 0.5 && ci.upper < 1);

  const edge = sim.wilsonInterval(0, 0);
  assert.deepEqual(edge, { lower: 0, upper: 1, p: 0, n: 0 });

  const pairs = Array.from({ length: 40 }, (_, index) => ({
    seed: index,
    a: index % 2 === 0 ? 1 : 0,
    b: index % 4 === 0 ? 1 : 0,
  }));
  const effect = sim.pairedEffect(pairs);
  assert.equal(effect.n, 40);
  assert.equal(effect.diff, effect.meanA - effect.meanB);
  assert.ok(Number.isFinite(effect.ci.lower));
  assert.ok(Number.isFinite(effect.ci.upper));
  assert.ok(effect.ci.lower <= effect.diff && effect.diff <= effect.ci.upper);
});

test('virtual clock advances and fair finale scheduling gives multiple seats turns', async () => {
  const row = await sim.simulateMatch(engine(), {
    seed: 5,
    mix: 'all_cooperative',
    mode: 'expedition',
    playerCount: 10,
    experimental: true,
    maxSteps: 600,
    clockStepMs: 2500,
  });

  assert.match(row.status, /^valid_win_(good|evil)$/);
  assert.equal(row.clock.source, 'virtual');
  assert.equal(row.clock.stepMs, 2500);
  assert.ok(row.clock.endMs > 30_000, 'a 30s deadline must be reachable');
  assert.equal(row.clock.expiries, 1);
  assert.equal(row.finale.result.reason, 'finale_expired');
  const actedSeats = Object.values(row.finaleActionsBySeat).filter((count) => count > 0).length;
  assert.ok(actedSeats >= 2, `expected multiple finale seats to act, saw ${actedSeats}`);
});

test('advancing clock remains exactly reproducible for the same seed', async () => {
  const spec = {
    seed: 5,
    mix: 'all_cooperative',
    mode: 'expedition',
    playerCount: 10,
    experimental: true,
    maxSteps: 600,
    clockStepMs: 1000,
  };
  const first = await sim.simulateMatch(engine(), spec);
  const second = await sim.simulateMatch(engine(), spec);
  assert.deepEqual(second, first);
  assert.ok(first.clock.endMs > 0);
  assert.ok(Object.values(first.finaleActionsBySeat).filter((count) => count > 0).length >= 2);
});
