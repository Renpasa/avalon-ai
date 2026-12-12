import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let expedition;
let setup;
let gameLoop;
let lake;
let ballotEngine;
let gameTypes;
let sim;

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
  lake = await vite.ssrLoadModule('/src/engine/lake.ts');
  ballotEngine = await vite.ssrLoadModule('/src/engine/ballot.ts');
  gameTypes = await vite.ssrLoadModule('/src/types/game.ts');
  sim = await vite.ssrLoadModule('/scripts/balance-sim.mjs');
});

after(async () => {
  await vite?.close();
});

const engine = () => ({ room, expedition });
const fiveConfig = () => ({
  playerCount: 5,
  specialRoles: ['merlin', 'assassin'],
  humanPlayerIndex: 0,
  useLakeOfAvalon: true,
});

async function createHumanRoom(options = {}) {
  const {
    players = 5,
    mode = 'classic',
    variant,
    random = () => 0.25,
    expeditionRules,
  } = options;
  const store = room.createRoomStore({
    now: () => 0,
    roomTtlMs: 10 ** 12,
    maxRooms: 2,
    rateLimitMax: 1_000_000,
    rateLimitWindowMs: 0,
    random,
    expeditionRules,
    ...(variant ? { variant } : {}),
  });
  const host = await store.createRoom({ name: 'Host', mode });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < players; index += 1) {
    const joined = await store.joinRoom(host.joinCode, { name: `P${index}` });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const tokenOf = new Map(members.map((member) => [member.seatId, member.token]));
  const snap = (seatId) => store.getSnapshot(host.roomId, seatId, tokenOf.get(seatId));
  const act = async (seatId, type, payload = {}) => {
    const current = await snap(seatId);
    return store.act(host.roomId, {
      seat: seatId,
      token: tokenOf.get(seatId),
      actionId: `test-${seatId}-${current.revision}-${type}`,
      type,
      payload,
      expectedRevision: current.revision,
    });
  };
  return { store, roomId: host.roomId, host, members, snap, act };
}

async function confirmAll(ctx) {
  for (const member of ctx.members) {
    const snapshot = await ctx.snap(member.seatId);
    if (snapshot.permittedActions.canConfirmRole) {
      await ctx.act(member.seatId, 'confirm-role');
    }
  }
}

async function voteAll(ctx, approve) {
  for (const member of ctx.members) {
    const snapshot = await ctx.snap(member.seatId);
    if (snapshot.permittedActions.canVote) {
      await ctx.act(member.seatId, 'vote', { approve });
    }
  }
}

test('R0 defaults stay five seats, 3G2E, merlin+assassin, Lake on', async () => {
  const ctx = await createHumanRoom({ players: 5 });
  const opening = await ctx.snap(0);
  assert.equal(opening.seats.length, 5);
  assert.equal(opening.seats.filter((seat) => seat.kind === 'human').length, 5);
  assert.notEqual(opening.public.lakeHolder, null);
  assert.deepEqual(opening.permittedActions.requiredTeamSize, 2);

  const roles = [];
  for (const member of ctx.members) {
    const snapshot = await ctx.snap(member.seatId);
    roles.push(snapshot.private.role);
  }
  assert.equal(roles.filter((role) => role === 'merlin').length, 1);
  assert.equal(roles.filter((role) => role === 'assassin').length, 1);
  assert.equal(roles.filter((role) => role !== 'merlin' && role !== 'assassin').length, 3);
  assert.deepEqual(
    [...opening.public.missionResults],
    ['pending', 'pending', 'pending', 'pending', 'pending']
  );
  assert.deepEqual(opening.public.eliminatedSeats, []);
  assert.equal(opening.public.endReason, null);
});

test('research compositions assign exact sides and reject impossible splits', () => {
  const config = { ...fiveConfig(), playerCount: 7, roleComposition: { good: 5, evil: 2 } };
  const players = setup.assignRoles(config, () => 0.4);
  assert.equal(players.length, 7);
  assert.equal(players.filter((player) => player.side === 'good').length, 5);
  assert.equal(players.filter((player) => player.side === 'evil').length, 2);

  const eight = setup.assignRoles(
    { ...fiveConfig(), playerCount: 8, roleComposition: { good: 6, evil: 2 } },
    () => 0.2
  );
  assert.equal(eight.filter((player) => player.side === 'good').length, 6);
  assert.equal(eight.filter((player) => player.side === 'evil').length, 2);

  assert.throws(
    () =>
      setup.assignRoles(
        { ...fiveConfig(), playerCount: 7, roleComposition: { good: 7, evil: 1 } },
        () => 0.5
      ),
    /does not sum/
  );
  assert.throws(
    () =>
      setup.assignRoles(
        { ...fiveConfig(), playerCount: 7, roleComposition: { good: 0, evil: 7 } },
        () => 0.5
      ),
    /at least one good/
  );
  assert.throws(
    () =>
      setup.assignRoles(
        {
          ...fiveConfig(),
          playerCount: 7,
          specialRoles: ['merlin', 'percival', 'assassin'],
          roleComposition: { good: 1, evil: 6 },
        },
        () => 0.5
      ),
    /do not fit/
  );
});

test('7/8/9-seat rooms start with exactly two humans and AI fill to the configured count', async () => {
  for (const playerCount of [7, 8, 9]) {
    const ctx = await createHumanRoom({ players: 2, variant: { playerCount } });
    const snapshot = await ctx.snap(0);
    assert.equal(snapshot.seats.length, playerCount);
    assert.equal(snapshot.seats.filter((seat) => seat.kind === 'human').length, 2);
    assert.equal(
      snapshot.seats.filter((seat) => seat.kind === 'ai').length,
      playerCount - 2
    );
    assert.equal(snapshot.permittedActions.humanSeats, 2);
    assert.equal(snapshot.private.role !== null, true);
    assert.equal(snapshot.private.allRoles, undefined);
  }
});

test('custom 7-seat 5G2E room starts and uses engine-native mission sizes', async () => {
  const ctx = await createHumanRoom({
    players: 2,
    variant: { playerCount: 7, roleComposition: { good: 5, evil: 2 } },
  });
  const snapshot = await ctx.snap(0);
  assert.equal(snapshot.seats.length, 7);
  assert.equal(snapshot.permittedActions.requiredTeamSize, 2);
  assert.equal(setup.compositionFor(7, { good: 5, evil: 2 }).good, 5);
  assert.deepEqual(snapshot.public.missionResults, [
    'pending',
    'pending',
    'pending',
    'pending',
    'pending',
  ]);
});

test('larger legal teams, ballots and leader rotation use the configured seat count', async () => {
  const players = 7;
  const ctx = await createHumanRoom({ players, variant: { playerCount: players } });
  await confirmAll(ctx);

  let base = await ctx.snap(0);
  assert.equal(base.public.phase, 'proposing');
  assert.equal(base.permittedActions.requiredTeamSize, 2);
  const leader = base.public.leaderIndex;
  const team = [leader, (leader + 1) % players];
  await ctx.act(leader, 'propose', { team });
  base = await ctx.snap(0);
  assert.equal(base.public.phase, 'voting');
  assert.deepEqual([...base.public.proposedTeam], team);

  await voteAll(ctx, true);
  base = await ctx.snap(0);
  assert.equal(base.public.phase, 'mission');

  for (const seatId of team) {
    const snapshot = await ctx.snap(seatId);
    assert.equal(snapshot.permittedActions.canPlayMission, true);
    await ctx.act(seatId, 'mission', { card: 'success' });
  }

  base = await ctx.snap(0);
  assert.equal(base.public.missionResults[0], 'success');
  assert.equal(base.public.goodWins, 1);
  assert.equal(base.public.round, 1);
  assert.equal(base.public.leaderIndex, (leader + 1) % players);
  assert.equal(base.permittedActions.requiredTeamSize, 3);

  const rejectLeader = base.public.leaderIndex;
  await ctx.act(rejectLeader, 'propose', {
    team: [rejectLeader, (rejectLeader + 1) % players, (rejectLeader + 2) % players],
  });
  await voteAll(ctx, false);
  base = await ctx.snap(0);
  assert.equal(base.public.rejectCount, 1);
  assert.equal(base.public.leaderIndex, (rejectLeader + 1) % players);
  assert.equal(base.public.phase, 'proposing');

  assert.equal(gameTypes.requiresTwoFails(7, 3), true);
  assert.equal(gameTypes.requiresTwoFails(5, 3), false);
});

test('casualty regimes differ: temporary restores, lasting accumulates, elimination marks spectators', () => {
  const temporary = expedition.applyCasualtyRegime('temporary', [0], [1]);
  assert.deepEqual(temporary, { injuredSeats: [1], eliminatedSeats: [] });

  const lasting = expedition.applyCasualtyRegime('lasting', [0], [1]);
  assert.deepEqual(lasting, { injuredSeats: [0, 1], eliminatedSeats: [] });

  const elimination = expedition.applyCasualtyRegime('elimination', [0], [1]);
  assert.deepEqual(elimination, { injuredSeats: [1], eliminatedSeats: [1] });

  const temporaryFielding = expedition.resolveFielding({
    allSeats: [0, 1, 2, 3, 4],
    injuredSeats: [0, 1],
    requiredTeamSize: 4,
    casualty: 'temporary',
  });
  assert.deepEqual(temporaryFielding.restoredSeats, [0]);
  assert.deepEqual(temporaryFielding.eligibleSeats, [0, 2, 3, 4]);
  assert.equal(temporaryFielding.unableToField, false);

  const lastingFielding = expedition.resolveFielding({
    allSeats: [0, 1, 2, 3, 4],
    injuredSeats: [0, 1],
    requiredTeamSize: 3,
    casualty: 'lasting',
  });
  assert.deepEqual(lastingFielding.restoredSeats, []);
  assert.deepEqual(lastingFielding.eligibleSeats, [2, 3, 4]);
  assert.equal(lastingFielding.unableToField, false);

  const eliminationFielding = expedition.resolveFielding({
    allSeats: [0, 1, 2, 3, 4],
    injuredSeats: [],
    eliminatedSeats: [0, 1, 2, 4],
    requiredTeamSize: 2,
    casualty: 'elimination',
  });
  assert.deepEqual(eliminationFielding.eligibleSeats, [3]);
  assert.equal(eliminationFielding.unableToField, true);
});

test('eliminated seats are excluded from proposals and ballots', () => {
  const config = fiveConfig();
  const players = setup.assignRoles(config, () => 0.5);
  let state = gameLoop.createInitialGameState(config, players, () => 0.2);
  state = {
    ...state,
    leaderIndex: 1,
    phase: 'proposing',
    eliminatedSeats: [0],
  };

  const leaderOnly = { ...state, leaderIndex: 0 };
  assert.throws(
    () => gameLoop.proposeTeam(leaderOnly, [1, 2], players, 0),
    /spectator/
  );
  assert.throws(
    () => gameLoop.proposeTeam(state, [0, 2], players, 1),
    /spectator/
  );

  const proposed = gameLoop.proposeTeam(state, [1, 2], players, 1);
  const ballot = ballotEngine.openBallot(proposed, players);
  assert.deepEqual([...ballot.seats], [1, 2, 3, 4]);
  assert.throws(() => ballotEngine.castVote(ballot, 0, true), /not voting/);
  let liveBallot = ballot;
  for (const seatId of ballot.seats) {
    liveBallot = ballotEngine.castVote(liveBallot, seatId, true);
  }
  const afterVote = ballotEngine.closeBallot(liveBallot, proposed, config, players);
  assert.equal(afterVote.phase, 'mission');
});

test('role-holder death: dead assassin means no assassination, dead Merlin is untargetable', () => {
  const config = {
    ...fiveConfig(),
    variant: { casualty: 'elimination', victory: 'classic' },
  };
  const players = setup.assignRoles(config, () => 0.5);
  const assassin = players.find((player) => player.role === 'assassin');
  const merlin = players.find((player) => player.role === 'merlin');
  let state = gameLoop.createInitialGameState(config, players, () => 0.2);
  state = { ...state, goodWins: 3, round: 2, phase: 'mission' };

  const deadAssassin = { ...state, eliminatedSeats: [assassin.id] };
  const assassinDead = gameLoop.resolveRound(deadAssassin, config, players);
  assert.equal(assassinDead.phase, 'finished');
  assert.equal(assassinDead.winner, 'good');
  assert.equal(assassinDead.endReason, 'assassin_dead');

  const deadMerlin = { ...state, eliminatedSeats: [merlin.id] };
  const merlinDead = gameLoop.resolveRound(deadMerlin, config, players);
  assert.equal(merlinDead.phase, 'assassination');
  assert.equal(gameLoop.legalAssassinationTargets(merlinDead, players).includes(merlin.id), false);
  assert.throws(
    () => gameLoop.resolveAssassination(merlinDead, merlin.id, players, assassin.id),
    /out of the game/
  );
  const otherTarget = players.find(
    (player) => player.id !== assassin.id && player.id !== merlin.id
  );
  const missed = gameLoop.resolveAssassination(
    merlinDead,
    otherTarget.id,
    players,
    assassin.id
  );
  assert.equal(missed.winner, 'good');
  assert.equal(missed.endReason, 'assassination_missed');

  const allDead = {
    ...state,
    eliminatedSeats: players
      .filter((player) => player.id !== assassin.id)
      .map((player) => player.id),
  };
  const noTarget = gameLoop.resolveRound(allDead, config, players);
  assert.equal(noTarget.phase, 'finished');
  assert.equal(noTarget.winner, 'good');
  assert.equal(noTarget.endReason, 'no_assassination_target');
});

test('short 2-of-5 resolves at two Good missions and stays finite', async () => {
  const config = {
    ...fiveConfig(),
    variant: { casualty: 'temporary', victory: 'short_2_of_5' },
  };
  const players = setup.assignRoles(config, () => 0.5);
  let state = gameLoop.createInitialGameState(config, players, () => 0.2);
  state = { ...state, goodWins: 2, round: 1, phase: 'mission' };
  const next = gameLoop.resolveRound(state, config, players);
  assert.equal(next.phase, 'assassination');

  const row = await sim.simulateMatch(engine(), {
    seed: 2,
    mix: 'all_cooperative',
    mode: 'expedition',
    playerCount: 5,
    victoryRule: 'short_2_of_5',
    maxSteps: 5000,
  });
  assert.match(row.status, /^valid_win_(good|evil)$/);
  assert.ok(row.rounds <= 5);
  if (row.winner === 'good') {
    assert.equal(row.final.goodWins, 2);
  }
});

test('elimination integration: no eliminated seat acts, and public state exposes only seats', async () => {
  const row = await sim.simulateMatch(engine(), {
    seed: 24,
    mix: 'all_random',
    mode: 'expedition',
    playerCount: 5,
    casualtyRegime: 'elimination',
    victoryRule: 'casualty_aware',
    maxSteps: 5000,
  });
  assert.match(row.status, /^valid_win_(good|evil)$/);
  assert.deepEqual(row.eliminatedSeats, [4]);
  assert.deepEqual(row.spectatorActions, {});
  assert.ok(row.spectatorSteps > 0);
  const lastRound = Math.max(...Object.keys(row.activeByRound).map(Number));
  assert.equal(row.activeByRound[lastRound].includes(4), false);
  assert.equal(row.final.endReason !== null, true);
});

test('lasting casualties can end a coherent match with unable_to_field', async () => {
  const row = await sim.simulateMatch(engine(), {
    seed: 25,
    mix: 'all_random',
    mode: 'expedition',
    playerCount: 5,
    casualtyRegime: 'lasting',
    victoryRule: 'casualty_aware',
    maxSteps: 5000,
  });
  assert.match(row.status, /^valid_win_evil$/);
  assert.equal(row.final.endReason, 'unable_to_field');
});

test('variant policy inputs still leak no roles, tokens, store or true records', async () => {
  const observed = [];
  const row = await sim.simulateMatch(engine(), {
    seed: 77,
    mix: 'mixed_covert',
    mode: 'expedition',
    playerCount: 7,
    casualtyRegime: 'elimination',
    victoryRule: 'casualty_aware',
    maxSteps: 5000,
    observer: {
      onPolicyInput({ seatId, snapshot }) {
        observed.push({ seatId, snapshot });
      },
    },
  });
  assert.match(row.status, /^valid_win_(good|evil)$/);
  assert.equal(row.roles.length, 7);
  assert.ok(observed.length > 20);
  for (const { seatId, snapshot } of observed) {
    assert.equal(snapshot.private.seatId, seatId);
    assert.equal(snapshot.private.allRoles, undefined);
    assert.equal('token' in snapshot, false);
    assert.equal('store' in snapshot, false);
    assert.equal('players' in snapshot, false);
    assert.equal(snapshot.phase === 'finished', false);
    assert.equal(JSON.stringify(snapshot.public).includes('"role"'), false);
    assert.equal(JSON.stringify(snapshot.public).includes('"side"'), false);
    assert.ok(Array.isArray(snapshot.public.eliminatedSeats));
  }
});

function chooserSnapshot() {
  return {
    seats: [{ id: 0 }, { id: 1 }, { id: 2 }, { id: 3 }],
    private: { seatId: 0 },
    public: {
      eliminatedSeats: [],
      history: [],
      publicClaims: [],
    },
  };
}

function sequence(values) {
  let index = 0;
  return () => values[index++ % values.length];
}

test('seeded random assassin picks a legal non-ally and heuristic ties are seeded', () => {
  const memory = { knownEvil: new Set(), knownGood: new Set(), allies: new Set([1, 2]) };
  const snapshot = chooserSnapshot();
  const randomTarget = sim.chooseAssassinationTarget(
    snapshot,
    { rng: () => 0.99, memory: { ...memory, allies: new Set([1, 2]) } },
    'random_legal'
  );
  assert.equal(randomTarget, 3);

  const first = sim.chooseAssassinationTarget(
    snapshot,
    { rng: sequence([0.9, 0.1, 0.5]), memory: { ...memory, allies: new Set() } },
    'cooperative'
  );
  const second = sim.chooseAssassinationTarget(
    snapshot,
    { rng: sequence([0.1, 0.9, 0.5]), memory: { ...memory, allies: new Set() } },
    'cooperative'
  );
  assert.notEqual(first, second, 'equal suspicion must not fall back to seat id');
  assert.ok([1, 2, 3].includes(first));
  assert.ok([1, 2, 3].includes(second));

  const eliminated = sim.chooseAssassinationTarget(
    { ...snapshot, public: { ...snapshot.public, eliminatedSeats: [3] } },
    { rng: () => 0.99, memory: { ...memory, allies: new Set() } },
    'random_legal'
  );
  assert.notEqual(eliminated, 3);
});

test('Lake cannot be forced on a single spectator', () => {
  const config = fiveConfig();
  const players = setup.assignRoles(config, () => 0.5);
  let state = gameLoop.createInitialGameState(config, players, () => 0.2);
  state = {
    ...state,
    round: 1,
    phase: 'mission',
    lakeHolder: 0,
    eliminatedSeats: [1, 2, 3, 4],
  };
  const next = gameLoop.resolveRound(state, config, players);
  assert.notEqual(next.phase, 'lake');
  assert.throws(
    () =>
      lake.inspectPlayer(
        { ...state, phase: 'lake', eliminatedSeats: [0], lakeHolder: 0 },
        players.find((player) => player.id === 1).id,
        players,
        0
      ),
    /Eliminated seats cannot hold/
  );
});

test('3-departed / 1-returning is captured from the public expedition result', async () => {
  const row = await sim.simulateMatch(engine(), {
    seed: 7,
    mix: 'all_random',
    mode: 'expedition',
    maxSteps: 5000,
  });
  assert.match(row.status, /^valid_win_(good|evil)$/);
  const literal = row.expeditions.find((entry) => entry.threeDepartedOneReturning);
  assert.ok(literal, 'seed 7 all_random must produce a literal 3-out/1-return expedition');
  assert.equal(literal.departed, 3);
  assert.equal(literal.returned, 1);
  assert.equal(literal.injuredSeatIds.length, 2);
  assert.equal(row.expeditionTimeoutFails, 0);
});

test('expedition spawn capacity stays five; native larger mission teams do not expand the map', () => {
  assert.throws(
    () => expedition.createExpedition('spawn-cap', 0, [0, 1, 2, 3, 4, 5], () => 'good'),
    /exceeds the map/
  );
  assert.equal(Math.max(...gameTypes.MISSION_SIZES[7]), 4);
  assert.equal(Math.max(...gameTypes.MISSION_SIZES[8]), 5);
  assert.equal(Math.max(...gameTypes.MISSION_SIZES[9]), 5);
  const five = expedition.createExpedition(
    'spawn-five',
    0,
    [0, 1, 2, 3, 4],
    () => 'good'
  );
  assert.equal(five.team.length, 5);
});
