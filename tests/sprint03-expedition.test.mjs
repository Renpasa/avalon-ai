import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';

const ROOT = new URL('..', import.meta.url).pathname;

let vite;
let room;
let expedition;
let http;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
  http = await vite.ssrLoadModule('/src/server/http.ts');
});

after(async () => {
  await vite?.close();
});

let actionCounter = 0;

function nextActionId() {
  actionCounter += 1;
  return `expedition-action-${actionCounter}`;
}

function fastStore() {
  return room.createRoomStore({ rateLimitMax: 100_000 });
}

function memberOf(ctx, seatId) {
  return ctx.members.find((member) => member.seatId === seatId);
}

async function snap(ctx, seatId = 0) {
  const member = memberOf(ctx, seatId);
  return ctx.store.getSnapshot(ctx.roomId, member.seatId, member.token);
}

async function actRaw(ctx, seatId, input) {
  const member = memberOf(ctx, seatId);
  return ctx.store.act(ctx.roomId, {
    seat: member.seatId,
    token: member.token,
    actionId: input.actionId ?? nextActionId(),
    type: input.type,
    payload: input.payload ?? {},
    expectedRevision: input.expectedRevision,
  });
}

async function act(ctx, seatId, type, payload, actionId) {
  const current = await snap(ctx, seatId);
  return actRaw(ctx, seatId, {
    type,
    payload,
    actionId,
    expectedRevision: current.revision,
  });
}

async function confirmAll(ctx) {
  for (const member of ctx.members) {
    await act(ctx, member.seatId, 'confirm-role', {});
  }
}

async function createHumanRoom(store, mode = 'expedition') {
  const host = await store.createRoom({ name: 'Expedition0', mode });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < 5; index += 1) {
    const joined = await store.joinRoom(host.joinCode, {
      name: `Expedition${index}`,
    });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const ctx = { store, roomId: host.roomId, members, mode };
  await confirmAll(ctx);
  return ctx;
}

async function requiredTeam(ctx) {
  const view = await snap(ctx, 0);
  const leader = view.public.leaderIndex;
  const required = view.permittedActions.requiredTeamSize;
  const team = Array.from({ length: required }, (_, index) => (leader + index) % 5);
  // Guardian/injury fixtures need an evil-present approved team. Read only
  // each seat's own private side and put one evil seat on the team.
  const evilSeats = [];
  for (const member of ctx.members) {
    const memberView = await snap(ctx, member.seatId);
    if (memberView.private.side === 'evil') evilSeats.push(member.seatId);
  }
  if (evilSeats.length > 0 && !team.some((seatId) => evilSeats.includes(seatId))) {
    team[team.length - 1] = evilSeats[0];
  }
  return { leader, required, team };
}

async function startExpedition(ctx, team) {
  const view = await snap(ctx, 0);
  await act(ctx, view.public.leaderIndex, 'propose', { team });
  for (const member of ctx.members) {
    const memberView = await snap(ctx, member.seatId);
    if (memberView.permittedActions.canVote) {
      await act(ctx, member.seatId, 'vote', { approve: true });
    }
  }
  const started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);
  assert.deepEqual(
    [...started.public.expedition.team].sort((a, b) => a - b),
    [...team].sort((a, b) => a - b)
  );
  return started;
}

function distance(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function bestMove(exp, target) {
  return [...exp.legalMoves].sort(
    (a, b) => distance(a, target) - distance(b, target) || a.y - b.y || a.x - b.x
  )[0];
}

async function completeReturns(ctx, team) {
  let view = await snap(ctx, 0);
  for (let step = 0; step < team.length * 2 + 4; step += 1) {
    if (view.public.expeditionResult) return view;
    let acted = false;
    for (const seatId of team) {
      const seatView = await snap(ctx, seatId);
      if (seatView.expedition?.self.canReturn) {
        view = await act(ctx, seatId, 'expedition', { action: 'return' });
        acted = true;
        break;
      }
    }
    if (!acted) return view;
  }
  throw new Error('Return stage did not resolve');
}

async function driveObjective(ctx, team, maxSteps = 120) {
  for (let step = 0; step < maxSteps; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) return completeReturns(ctx, team);
    let acted = false;
    for (const seatId of team) {
      const view = await snap(ctx, seatId);
      const exp = view.expedition;
      if (!exp || exp.self.down || exp.self.ap <= 0) continue;
      if (exp.canInteractObjective) {
        await act(ctx, seatId, 'expedition', { action: 'interact' });
        acted = true;
        break;
      }
      const move = bestMove(exp, exp.objective);
      if (move) {
        await act(ctx, seatId, 'expedition', { action: 'move', x: move.x, y: move.y });
      } else {
        await act(ctx, seatId, 'expedition', { action: 'wait' });
      }
      acted = true;
      break;
    }
    assert.equal(acted, true, 'a conscious expedition seat must still have an action');
  }
  throw new Error('Expedition did not return within the step budget');
}

async function driveParkedFailure(ctx, team, maxSteps = 160) {
  const spots = [
    { x: 2, y: 2 },
    { x: 3, y: 1 },
    { x: 3, y: 3 },
  ];
  for (let step = 0; step < maxSteps; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) return completeReturns(ctx, team);
    let acted = false;
    for (let index = 0; index < team.length; index += 1) {
      const seatId = team[index];
      const view = await snap(ctx, seatId);
      const exp = view.expedition;
      if (!exp || exp.self.down || exp.self.ap <= 0) continue;
      const target = spots[index];
      if (exp.self.x === target.x && exp.self.y === target.y) {
        await act(ctx, seatId, 'expedition', { action: 'wait' });
        acted = true;
        break;
      }
      const move = bestMove(exp, target);
      if (move) {
        await act(ctx, seatId, 'expedition', { action: 'move', x: move.x, y: move.y });
      } else {
        await act(ctx, seatId, 'expedition', { action: 'wait' });
      }
      acted = true;
      break;
    }
    assert.equal(acted, true, 'a conscious expedition seat must still have an action');
  }
  throw new Error('Expedition did not fail within the step budget');
}

function makePlayers(sides) {
  const roles = ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion'];
  return sides.map((side, id) => ({
    id,
    name: `P${id}`,
    role: side === 'evil' ? (id === 3 ? 'assassin' : 'minion') : roles[id] === 'assassin' ? 'loyal_servant' : roles[id],
    side,
    isAI: false,
    visibleTo: [],
    visibleLabels: {},
  }));
}

function makeGameState(matchId, team, overrides = {}) {
  return {
    matchId,
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [...team],
    votes: {},
    missionCards: [],
    missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
    phase: 'mission',
    goodWins: 0,
    evilWins: 0,
    lakeHolder: 2,
    lakeHistory: [],
    winner: null,
    gameHistory: [],
    trustMatrix: Array.from({ length: 5 }, (_, viewer) =>
      Array.from({ length: 5 }, (_, target) => (viewer === target ? 1 : 0.5))
    ),
    chatHistory: [],
    publicClaims: [],
    privateFacts: {},
    ...overrides,
  };
}

const GAME_CONFIG = {
  playerCount: 5,
  specialRoles: ['merlin', 'assassin'],
  humanPlayerIndex: 0,
  useLakeOfAvalon: true,
};

function expAction(state, seatId, action, extra = {}) {
  return expedition.applyExpeditionAction(state, {
    seatId,
    actionId: nextActionId(),
    action,
    ...extra,
  });
}

test('classic room never enters expedition and keeps classic mission cards', async () => {
  const store = fastStore();
  const defaultRoom = await store.createRoom({ name: 'DefaultMode' });
  assert.equal(defaultRoom.mode, 'classic');
  assert.equal('expedition' in defaultRoom, false);

  const ctx = await createHumanRoom(store, 'classic');
  let view = await snap(ctx);
  assert.equal(view.mode, 'classic');
  assert.equal('expedition' in view, false);
  assert.equal('expedition' in view.public, false);
  assert.equal('injuredSeatIds' in view.public, false);
  assert.equal('canExpedition' in view.permittedActions, false);
  assert.equal(JSON.stringify(view.public).includes('expedition'), false);

  const { leader, required, team } = await requiredTeam(ctx);
  assert.equal(team.length, required);
  await act(ctx, leader, 'propose', { team });
  for (const member of ctx.members) {
    await act(ctx, member.seatId, 'vote', { approve: true });
  }

  view = await snap(ctx, team[0]);
  assert.equal(view.public.phase, 'mission');
  assert.equal('expedition' in view, false);
  assert.equal(view.permittedActions.canPlayMission, true);
  await act(ctx, team[0], 'mission', { card: 'success' });
  await act(ctx, team[1], 'mission', { card: 'success' });

  view = await snap(ctx, team[0]);
  assert.equal(view.public.missionResults[0], 'success');
  assert.equal(view.public.goodWins, 1);
  assert.equal(
    view.public.history.some((event) => event.type === 'mission' && event.fails === 0),
    true
  );
});

test('only the approved team sees the map and events; non-team has no map or permission', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const { team } = await requiredTeam(ctx);
  await startExpedition(ctx, team);
  const nonTeam = [1, 2, 3, 4, 0].find((seatId) => !team.includes(seatId));

  for (const member of ctx.members) {
    const view = await snap(ctx, member.seatId);
    assert.equal(view.permittedActions.canPlayMission, false);
    if (team.includes(member.seatId)) {
      assert.ok(view.expedition, `team seat ${member.seatId} must see the map`);
      assert.equal(view.expedition.grid.width, 7);
      assert.equal(view.expedition.grid.height, 5);
      assert.deepEqual(view.expedition.objective, { x: 6, y: 2 });
      assert.deepEqual(view.expedition.guardian, {
        x: 4,
        y: 2,
        hp: 3,
        maxHp: 3,
      });
      assert.equal(view.expedition.participants.length, team.length);
      assert.equal(view.expedition.events.length >= team.length, true);
      assert.equal(view.permittedActions.canExpedition, true);
      for (const hidden of ['"side"', '"role"']) {
        assert.equal(JSON.stringify(view.expedition).includes(hidden), false);
      }
    } else {
      assert.equal('expedition' in view, false);
      assert.equal(view.permittedActions.canExpedition, false);
    }
    assert.equal('expedition' in view.public, true);
    assert.deepEqual(Object.keys(view.public.expedition).sort(), ['active', 'team']);
    assert.deepEqual(
      [...view.public.expedition.team].sort((a, b) => a - b),
      [...team].sort((a, b) => a - b)
    );
    const publicJson = JSON.stringify(view.public);
    for (const hidden of [
      'participants',
      'legalMoves',
      'events',
      'grid',
      'objective',
      'guardian',
      'maxTurns',
      '"hp"',
      '"ap"',
      '"x"',
      '"y"',
    ]) {
      assert.equal(
        publicJson.includes(hidden),
        false,
        `public snapshot leaked ${hidden}`
      );
    }
  }

  await act(ctx, nonTeam, 'chat', { text: '議會仍在討論遠征隊。' });
  await act(ctx, nonTeam, 'claim', { kind: 'accuse', targetId: team[0] });
  const nonTeamView = await snap(ctx, nonTeam);
  assert.equal(
    nonTeamView.public.chat.some((message) => message.text.includes('議會仍在討論')),
    true
  );
  assert.equal(
    nonTeamView.public.publicClaims.some((claim) => claim.actorId === nonTeam),
    true
  );
});

test('range, cooldown, turn, duplicate and wrong-actor actions are rejected server-side', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const { team } = await requiredTeam(ctx);
  await startExpedition(ctx, team);
  const seatId = team[0];
  const nonTeam = [0, 1, 2, 3, 4].find((id) => !team.includes(id));

  await assert.rejects(
    act(ctx, seatId, 'mission', { card: 'success' }),
    (error) => error.status === 423 && error.code === 'PHASE_LOCKED'
  );

  let view = await snap(ctx, seatId);
  await assert.rejects(
    act(ctx, seatId, 'expedition', {
      action: 'move',
      x: view.expedition.self.x + 2,
      y: view.expedition.self.y,
    }),
    (error) => error.status === 400 && error.code === 'EXPEDITION_RANGE'
  );
  await assert.rejects(
    act(ctx, seatId, 'expedition', { action: 'attack', target: 'guardian' }),
    (error) => error.status === 400 && error.code === 'EXPEDITION_RANGE'
  );
  await assert.rejects(
    act(ctx, nonTeam, 'expedition', { action: 'wait' }),
    (error) => error.status === 403
  );

  const staleView = await snap(ctx, seatId);
  const move = bestMove(staleView.expedition, {
    x: staleView.expedition.self.x + 1,
    y: staleView.expedition.self.y,
  });
  await actRaw(ctx, seatId, {
    type: 'expedition',
    payload: { action: 'move', x: move.x, y: move.y },
    expectedRevision: staleView.revision,
  });
  await assert.rejects(
    actRaw(ctx, seatId, {
      type: 'expedition',
      payload: { action: 'wait' },
      expectedRevision: staleView.revision,
    }),
    (error) => error.status === 409 && error.code === 'STALE_REVISION'
  );

  const duplicateId = nextActionId();
  const firstWait = await act(ctx, seatId, 'expedition', { action: 'wait' }, duplicateId);
  const duplicate = await actRaw(ctx, seatId, {
    type: 'expedition',
    payload: { action: 'wait' },
    actionId: duplicateId,
    expectedRevision: firstWait.revision,
  });
  assert.equal(duplicate.revision, firstWait.revision);
  assert.equal(duplicate.expedition.self.ap, firstWait.expedition.self.ap);
  const fresh = await snap(ctx, seatId);
  assert.equal(fresh.expedition.self.x, firstWait.expedition.self.x);
  assert.equal(fresh.expedition.self.y, firstWait.expedition.self.y);

  // Pure variant: duplicate ids are rejected once the action has resolved.
  let pure = expedition.createExpedition(
    'duplicate-match',
    0,
    [0, 1],
    (id) => (id === 0 ? 'good' : 'evil')
  );
  const resolvedId = nextActionId();
  pure = expedition.applyExpeditionAction(pure, {
    seatId: 0,
    actionId: resolvedId,
    action: 'wait',
  });
  assert.throws(
    () =>
      expedition.applyExpeditionAction(pure, {
        seatId: 0,
        actionId: resolvedId,
        action: 'wait',
      }),
    (error) => error.code === 'DUPLICATE_ACTION'
  );

  // Cooldown: reach the guardian, attack, then attack again in the same turn.
  let cooldown = expedition.createExpedition('cooldown-match', 0, [0], () => 'evil');
  cooldown = expAction(cooldown, 0, 'move', { x: 1, y: 1 });
  cooldown = expAction(cooldown, 0, 'move', { x: 2, y: 1 });
  cooldown = expAction(cooldown, 0, 'move', { x: 3, y: 1 });
  cooldown = expAction(cooldown, 0, 'move', { x: 4, y: 1 });
  cooldown = expAction(cooldown, 0, 'attack', { target: 'guardian' });
  assert.throws(
    () => expAction(cooldown, 0, 'attack', { target: 'guardian' }),
    (error) => error.code === 'COOLDOWN'
  );

  // Turn limit: a solo seat can rest out all 20 turns, then cannot act.
  let noAp = expedition.createExpedition('ap-match', 0, [0, 1], (id) =>
    id === 0 ? 'good' : 'evil'
  );
  noAp = expAction(noAp, 0, 'wait');
  assert.throws(
    () => expAction(noAp, 0, 'wait'),
    (error) => error.code === 'NO_AP'
  );

  let timed = expedition.createExpedition('timeout-match', 0, [0], () => 'good');
  for (let turn = 0; turn < 20; turn += 1) {
    timed = expAction(timed, 0, 'wait');
  }
  assert.equal(timed.status, 'fail');
  assert.equal(timed.reason, 'timeout');
  assert.equal(timed.turn, 20);
  assert.deepEqual(expedition.expeditionOutcome(timed), {
    outcome: 'fail',
    turnCount: 20,
    injuredSeatIds: [],
    returnedSeatIds: [0],
    absentSeatIds: [],
  });
  assert.throws(
    () => expAction(timed, 0, 'wait'),
    (error) => error.code === 'EXPEDITION_NOT_ACTIVE'
  );

  // Wrong actor and out-of-range attacks are rejected by the pure variant too.
  const pureSeat = expedition.createExpedition('rules-match', 0, [0, 1], (id) =>
    id === 0 ? 'good' : 'evil'
  );
  assert.throws(
    () => expAction(pureSeat, 4, 'wait'),
    (error) => error.code === 'ACTOR'
  );
  assert.throws(
    () => expAction(pureSeat, 0, 'attack', { target: 'guardian' }),
    (error) => error.code === 'RANGE'
  );
  assert.throws(
    () => expAction(pureSeat, 0, 'attack', { target: 1 }),
    (error) => error.code === 'FORBIDDEN'
  );
});

test('objective interaction produces variant success and returns to council', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const { team } = await requiredTeam(ctx);
  await startExpedition(ctx, team);

  const returned = await driveObjective(ctx, team);
  assert.equal(returned.public.expeditionResult.outcome, 'success');
  assert.equal(returned.public.expeditionResult.turnCount > 0, true);
  assert.deepEqual(returned.public.expeditionResult.injuredSeatIds, []);
  assert.equal('expedition' in returned, false);
  assert.equal('expedition' in returned.public, false);
  assert.notEqual(returned.public.phase, 'mission');
  assert.equal(returned.public.missionResults[returned.public.expeditionResult.round], 'success');
  assert.equal(returned.public.goodWins, 1);
  assert.equal(returned.public.evilWins, 0);
  const mission = returned.public.history.filter((event) => event.type === 'mission').at(-1);
  assert.deepEqual(
    [...mission.team].sort((a, b) => a - b),
    [...team].sort((a, b) => a - b)
  );
  assert.equal(mission.fails, 0);
  assert.equal(mission.successes, 1);
  assert.equal('events' in returned.public.expeditionResult, false);
});

test('guardian hazard and evil betrayal fail without a fake good fail card', () => {
  const goodPlayers = makePlayers(['good', 'good', 'good', 'good', 'good']);

  // Guardian hazard downs a solo seat.
  let hazard = expedition.createExpedition('hazard-match', 0, [0], () => 'evil');
  hazard = expAction(hazard, 0, 'move', { x: 1, y: 1 });
  hazard = expAction(hazard, 0, 'move', { x: 2, y: 1 });
  hazard = expAction(hazard, 0, 'move', { x: 2, y: 2 });
  while (hazard.status === 'active') {
    hazard = expAction(hazard, 0, 'wait');
  }
  assert.equal(hazard.status, 'fail');
  assert.equal(hazard.reason, 'guardian');
  const hazardState = makeGameState('hazard-match', [0]);
  const hazardResolved = expedition.resolveExpeditionMission(
    hazardState,
    hazard,
    goodPlayers,
    GAME_CONFIG
  );
  assert.deepEqual(hazardResolved.missionResults, [
    'fail',
    'pending',
    'pending',
    'pending',
    'pending',
  ]);
  assert.equal(hazardResolved.evilWins, 1);
  assert.equal(hazardResolved.goodWins, 0);
  assert.deepEqual(hazardResolved.missionCards, []);
  const hazardMission = hazardResolved.gameHistory.at(-1);
  assert.equal(hazardMission.type, 'mission');
  assert.equal(hazardMission.fails, 1);
  assert.equal(hazardMission.successes, 0);

  // Evil betrayal: a legal teammate attack, then sabotage at the objective.
  let betray = expedition.createExpedition('betray-match', 0, [0, 1], (id) =>
    id === 0 ? 'evil' : 'good'
  );
  for (let turn = 0; turn < 3; turn += 1) {
    betray = expAction(betray, 0, 'attack', { target: 1 });
    if (betray.status !== 'active') break;
    betray = expAction(betray, 0, 'wait');
    if (betray.participants[1].hp > 0 && betray.participants[1].ap > 0) {
      betray = expAction(betray, 1, 'wait');
    }
  }
  assert.equal(betray.participants[1].hp, 0);
  while (betray.status === 'active') {
    betray = expAction(betray, 0, 'wait');
  }
  const injured = expedition.expeditionOutcome(betray);
  assert.equal(injured.outcome, 'fail');
  assert.deepEqual(injured.injuredSeatIds, [1]);
  const betrayalResult = expedition.buildExpeditionResult(betray, (id) => `P${id}`);
  assert.equal(betrayalResult.outcome, 'fail');
  assert.deepEqual(betrayalResult.injuredNames, ['P1']);
  assert.equal(JSON.stringify(betrayalResult).includes('"events"'), false);
  assert.equal(JSON.stringify(betrayalResult).includes('attackerId'), false);
  assert.equal(JSON.stringify(betrayalResult).includes('betrayer'), false);
  assert.match(betrayalResult.note, /not public proof|私人遭遇事件不是公開證據/);

  const betrayPlayers = makePlayers(['evil', 'good', 'good', 'good', 'good']);
  const betrayResolved = expedition.resolveExpeditionMission(
    makeGameState('betray-match', [0, 1]),
    betray,
    betrayPlayers,
    GAME_CONFIG
  );
  assert.equal(betrayResolved.missionResults[0], 'fail');
  assert.equal(betrayResolved.evilWins, 1);
  assert.deepEqual(betrayResolved.missionCards, []);

  // Direct sabotage by an evil seat on the objective is also a variant fail.
  let sabotage = expedition.createExpedition('sabotage-match', 0, [0], () => 'evil');
  const path = [
    { x: 1, y: 1 },
    { x: 2, y: 1 },
    { x: 3, y: 1 },
    { x: 4, y: 1 },
    { x: 5, y: 1 },
    { x: 6, y: 1 },
    { x: 6, y: 2 },
  ];
  for (const cell of path) {
    sabotage = expAction(sabotage, 0, 'move', { x: cell.x, y: cell.y });
  }
  sabotage = expAction(sabotage, 0, 'interact', { sabotage: true });
  assert.equal(sabotage.status, 'fail');
  assert.equal(sabotage.reason, 'sabotage');
  assert.deepEqual(expedition.expeditionOutcome(sabotage).injuredSeatIds, []);
});

test('3-out/1-return restores eligibility and starts the next expedition', () => {
  const restored = expedition.restoreInjuriesAtBoundary([0, 1, 2], [0, 1, 2, 3, 4], 3);
  assert.deepEqual(restored.injuredSeats, [1, 2]);
  assert.deepEqual(restored.restoredSeats, [0]);
  assert.deepEqual(restored.eligibleSeats, [0, 3, 4]);
  assert.deepEqual(
    [...restored.injuredSeats, ...restored.eligibleSeats].sort((a, b) => a - b),
    [0, 1, 2, 3, 4],
    'injured seats remain at the council table'
  );

  const team = restored.eligibleSeats;
  const next = expedition.createExpedition('return-match', 4, team, () => 'good');
  assert.equal(next.status, 'active');
  assert.equal(next.turn, 1);
  assert.deepEqual(next.team, [0, 3, 4]);
  assert.equal(next.participants[0].hp, 3);
  assert.equal(next.participants[3].ap, 3);
  assert.equal(
    new Set(team.map((seatId) => `${next.participants[seatId].x},${next.participants[seatId].y}`)).size,
    team.length,
    'the restored team spawns on distinct cells'
  );
});

test('AI expedition actions are legal and deterministic under the default and injected policy', () => {
  function runWith(policy) {
    let state = expedition.createExpedition(
      'ai-match',
      0,
      [0, 1, 2],
      (seatId) => (seatId === 0 ? 'evil' : 'good')
    );
    const actions = [];
    for (let step = 0; step < 400 && state.status === 'active'; step += 1) {
      const seatId = state.team.find((id) => {
        const participant = state.participants[id];
        return participant.hp > 0 && participant.ap > 0;
      });
      assert.notEqual(seatId, undefined, 'an active expedition has a conscious seat');
      const decision = expedition.chooseExpeditionAction(state, seatId, policy);
      actions.push({ seatId, ...decision });
      state = expedition.applyExpeditionAction(state, {
        seatId,
        actionId: `ai-${step}`,
        ...decision,
      });
    }
    return {
      actions,
      status: state.status,
      turn: state.turn,
      outcome: expedition.expeditionOutcome(state),
    };
  }

  const first = runWith(undefined);
  const second = runWith(undefined);
  assert.deepEqual(first.actions, second.actions, 'default AI policy must be deterministic');
  assert.deepEqual(first.outcome, second.outcome);
  for (const decision of first.actions) {
    assert.equal(['move', 'attack', 'interact', 'wait'].includes(decision.action), true);
  }

  const injected = (context) =>
    context.legalMoves.length > 0
      ? { action: 'move', ...context.legalMoves[0] }
      : { action: 'wait' };
  const injectedFirst = runWith(injected);
  const injectedSecond = runWith(injected);
  assert.deepEqual(injectedFirst.actions, injectedSecond.actions);
  assert.deepEqual(injectedFirst.outcome, injectedSecond.outcome);
  assert.equal(injectedFirst.actions.every((entry) => entry.action === 'move' || entry.action === 'wait'), true);
  assert.equal(injectedFirst.status, 'fail');
});

test('public return outcome contains no secret betrayal identity', () => {
  let state = expedition.createExpedition('secret-match', 0, [0, 1], (id) =>
    id === 0 ? 'evil' : 'good'
  );
  for (let turn = 0; turn < 3; turn += 1) {
    state = expAction(state, 0, 'attack', { target: 1 });
    if (state.status !== 'active') break;
    state = expAction(state, 0, 'wait');
    if (state.participants[1].hp > 0 && state.participants[1].ap > 0) {
      state = expAction(state, 1, 'wait');
    }
  }
  while (state.status === 'active') {
    state = expAction(state, 0, 'wait');
  }

  const result = expedition.buildExpeditionResult(state, (seatId) => `P${seatId}`);
  assert.deepEqual(Object.keys(result).sort(), [
    'absentNames',
    'absentSeatIds',
    'injuredNames',
    'injuredSeatIds',
    'note',
    'outcome',
    'returnedNames',
    'returnedSeatIds',
    'round',
    'team',
    'turnCount',
  ]);
  assert.deepEqual(result.injuredSeatIds, [1]);
  assert.equal(result.injuredSeatIds.includes(0), false);
  for (const key of ['events', 'attackerId', 'betrayer', 'side', 'reason']) {
    assert.equal(key in result, false, `public result must not expose ${key}`);
  }
});

test('entry mode selector is a labelled radio group wired to createRoom', () => {
  const entrySource = readFileSync(
    join(ROOT, 'src/multiplayer/EntryScreen.tsx'),
    'utf8'
  );
  const apiSource = readFileSync(join(ROOT, 'src/multiplayer/api.ts'), 'utf8');

  assert.match(entrySource, /useState<RoomMode>\('classic'\)/);
  assert.match(entrySource, /data-testid="friends-mode"/);
  assert.equal((entrySource.match(/name="roomMode"/g) ?? []).length, 2);
  assert.match(
    entrySource,
    /type="radio"[\s\S]{0,200}?name="roomMode"[\s\S]{0,200}?value="classic"[\s\S]{0,200}?data-testid="friends-mode-classic"/
  );
  assert.match(
    entrySource,
    /type="radio"[\s\S]{0,200}?name="roomMode"[\s\S]{0,200}?value="expedition"[\s\S]{0,200}?data-testid="friends-mode-expedition"/
  );
  assert.match(entrySource, /createRoom\(name, mode, seats\)/);
  assert.match(apiSource, /mode: RoomMode = 'classic'/);
  assert.match(apiSource, /seats = 5/);
  assert.match(apiSource, /JSON\.stringify\(\{ name, mode, seats \}\)/);
});

test('expedition UI exposes the grid, controls, HP/AP, injured badge and return result', () => {
  const expeditionSource = readFileSync(
    join(ROOT, 'src/multiplayer/ExpeditionScreen.tsx'),
    'utf8'
  );
  const gameSource = readFileSync(join(ROOT, 'src/multiplayer/GameScreen.tsx'), 'utf8');
  const appSource = readFileSync(join(ROOT, 'src/multiplayer/MultiplayerApp.tsx'), 'utf8');

  for (const testId of [
    'friends-expedition',
    'friends-expedition-grid',
    'friends-expedition-hp',
    'friends-expedition-ap',
    'friends-expedition-move-up',
    'friends-expedition-move-down',
    'friends-expedition-move-left',
    'friends-expedition-move-right',
    'friends-expedition-attack-guardian',
    'friends-expedition-interact',
    'friends-expedition-wait',
    'friends-expedition-waiting',
    'friends-expedition-result',
    'friends-injured-badge',
    'friends-chat-input',
    'friends-chat-send',
    'friends-claim-accuse',
    'friends-claim-defend',
  ]) {
    assert.equal(
      expeditionSource.includes(`data-testid="${testId}"`) ||
        expeditionSource.includes(`data-testid={\`${testId}`),
      true,
      `missing expedition testid ${testId}`
    );
  }
  assert.match(expeditionSource, /Injured — council only/);
  assert.match(expeditionSource, /ExpeditionReturnPanel/);
  assert.match(gameSource, /ExpeditionReturnPanel/);
  assert.match(gameSource, /InjuredBadge/);
  assert.match(appSource, /ExpeditionScreen/);
  assert.match(appSource, /public\.expedition\?\.active/);
});

test('HTTP room creation accepts expedition mode and rejects unknown modes', async () => {
  const store = fastStore();
  const server = await http.startRoomServer({ port: 0, host: '127.0.0.1', store });
  try {
    const created = await fetch(`${server.url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'HttpExpedition', mode: 'expedition' }),
    });
    assert.equal(created.status, 201);
    const body = await created.json();
    assert.equal(body.mode, 'expedition');
    assert.equal('expedition' in body, false);
    assert.deepEqual(body.public.injuredSeatIds, []);

    const snapshot = await fetch(
      `${server.url}/api/rooms/${body.roomId}/snapshot?seat=0&token=${encodeURIComponent(body.token)}`
    );
    assert.equal(snapshot.status, 200);
    const snapshotBody = await snapshot.json();
    assert.equal(snapshotBody.mode, 'expedition');
    assert.equal('expedition' in snapshotBody, false);

    const invalid = await fetch(`${server.url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'BadMode', mode: 'sandbox' }),
    });
    assert.equal(invalid.status, 400);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.error.code, 'INVALID_MODE');
  } finally {
    await server.close();
  }
});
