import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let expedition;
let finale;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
  finale = await vite.ssrLoadModule('/src/server/finale.ts');
});

after(async () => {
  await vite?.close();
});

let actionCounter = 0;

function nextActionId() {
  actionCounter += 1;
  return `closure-${actionCounter}`;
}

function expAction(state, seatId, action, extra = {}) {
  return expedition.applyExpeditionAction(state, {
    seatId,
    actionId: nextActionId(),
    action,
    ...extra,
  });
}

// ── Room helpers ──────────────────────────────────────────
function fastStore(options = {}) {
  return room.createRoomStore({ rateLimitMax: 100_000, random: () => 0.5, ...options });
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

async function createHumanRoom(store, mode = 'expedition', seats = 5) {
  const host = await store.createRoom({
    name: 'Closure0',
    mode,
    ...(seats !== 5 ? { seats } : {}),
  });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < seats; index += 1) {
    const joined = await store.joinRoom(host.joinCode, { name: `Closure${index}` });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const ctx = { store, roomId: host.roomId, members, mode, seats };
  await confirmAll(ctx);
  return ctx;
}

async function voteAll(ctx, approve) {
  for (const member of ctx.members) {
    const view = await snap(ctx, member.seatId);
    if (view.permittedActions.canVote) {
      await act(ctx, member.seatId, 'vote', { approve });
    }
  }
}

function distance(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function bestMove(legalMoves, target) {
  return [...legalMoves].sort(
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

async function driveObjective(ctx, team, maxSteps = 300) {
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
      const move = bestMove(exp.legalMoves, exp.objective);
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

async function driveParkedFailure(ctx, team, maxSteps = 300) {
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
      const move = bestMove(exp.legalMoves, target);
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

async function seatsBySide(ctx, side) {
  const seats = [];
  for (const member of ctx.members) {
    const view = await snap(ctx, member.seatId);
    if (view.private.side === side) seats.push(member.seatId);
  }
  return seats;
}

// ── 1. Per-seat witness projection ──────────────────────
test('one teammate attack is witnessed clearly, heard ambiguously and unseen when far', () => {
  let state = expedition.createExpedition(
    'witness-match',
    0,
    [0, 1, 2, 3, 4],
    (id) => (id === 0 ? 'evil' : 'good')
  );
  // Spawns: s0(0,1) s1(0,2) s2(0,3) s3(0,0) s4(0,4). Rearrange so the attack
  // has a clear witness (distance 1), a hearer (distance 2) and a far seat.
  state = expAction(state, 0, 'move', { x: 1, y: 1 });
  state = expAction(state, 1, 'move', { x: 1, y: 2 });
  state = expAction(state, 2, 'move', { x: 0, y: 2 });
  state = expAction(state, 2, 'move', { x: 0, y: 1 });
  state = expAction(state, 0, 'attack', { target: 1 });

  const clearView = expedition.expeditionViewFor(state, 2);
  const clearAttack = clearView.events.find((event) => event.kind === 'attack');
  assert.ok(clearAttack, 'the adjacent seat must clearly see the attack');
  assert.equal(clearAttack.clarity, 'clear');
  assert.equal(clearAttack.seatId, 0);
  assert.equal(clearAttack.target, 1);
  assert.equal(clearAttack.damage, 1);
  assert.equal('witnessedBy' in clearAttack, false, 'observer arrays must not project');
  assert.equal('heardBy' in clearAttack, false, 'observer arrays must not project');

  const heardView = expedition.expeditionViewFor(state, 3);
  const heardAttack = heardView.events.find((event) => event.kind === 'attack');
  assert.ok(heardAttack, 'the distance-2 seat must hear the attack');
  assert.equal(heardAttack.clarity, 'ambiguous');
  assert.deepEqual(
    Object.keys(heardAttack).sort(),
    ['clarity', 'kind', 'turn'],
    'an ambiguous view carries no actor/target/from/to/damage identity'
  );

  const farView = expedition.expeditionViewFor(state, 4);
  assert.equal(
    farView.events.some((event) => event.kind === 'attack'),
    false,
    'the far seat must not see the attack at all'
  );

  // hostileSeatIds and good retaliation derive only from that seat's view.
  assert.deepEqual(clearView.hostileSeatIds, [0]);
  assert.deepEqual(clearView.attackableTeammateIds, [0]);
  assert.equal(clearView.canAttackTeammate, true);
  assert.deepEqual(heardView.hostileSeatIds, [], 'a hearer cannot identify the attacker');
  assert.equal(heardView.canAttackTeammate, false);
  assert.deepEqual(farView.hostileSeatIds, []);
  assert.equal(farView.canAttackTeammate, false);
});

// ── 2. All-good no-ambush control ───────────────────────
test('all-good team has no ambush/guardian and cannot preempt; evil-present can', () => {
  const allGood = expedition.createExpedition('all-good', 0, [0, 1], () => 'good');
  assert.equal(allGood.ambush, false);
  assert.equal(allGood.guardian.hp, 0);
  const goodView = expedition.expeditionViewFor(allGood, 0);
  assert.equal(goodView.ambush, false);
  assert.equal(goodView.guardian.hp, 0);
  assert.equal(goodView.canAttackGuardian, false);
  assert.throws(
    () => expAction(allGood, 0, 'attack', { target: 1 }),
    (error) => error.code === 'FORBIDDEN'
  );

  const evilPresent = expedition.createExpedition('evil-present', 0, [0, 1], (id) =>
    id === 0 ? 'evil' : 'good'
  );
  assert.equal(evilPresent.ambush, true);
  assert.equal(evilPresent.guardian.hp, 3);
  const attacked = expAction(evilPresent, 0, 'attack', { target: 1 });
  assert.equal(attacked.participants[1].hp, 2, 'an evil seat can attack an adjacent non-hostile');

  // All-good can still legally reach the objective without forced combat.
  let drive = expedition.createExpedition('all-good-drive', 0, [0, 1], () => 'good');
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
    const view = expedition.expeditionViewFor(drive, 0);
    if (view.self.ap <= 0) {
      for (const seatId of drive.team) {
        if (seatId === 0) continue;
        const teammate = expedition.expeditionViewFor(drive, seatId);
        if (teammate.self.ap > 0 && !teammate.self.down) drive = expAction(drive, seatId, 'wait');
      }
    }
    drive = expAction(drive, 0, 'move', cell);
  }
  const done = expedition.expeditionViewFor(drive, 0);
  if (done.self.ap <= 0) {
    for (const seatId of drive.team) {
      if (seatId === 0) continue;
      const teammate = expedition.expeditionViewFor(drive, seatId);
      if (teammate.self.ap > 0 && !teammate.self.down) drive = expAction(drive, seatId, 'wait');
    }
  }
  drive = expAction(drive, 0, 'interact');
  assert.equal(drive.status, 'success');
  assert.equal(drive.reason, 'objective');
});

// ── 3. Return/absence naming and eligibility ────────────
function oneReturnExpedition() {
  let state = expedition.createExpedition('one-return', 0, [0, 1, 2], (id) =>
    id === 0 ? 'evil' : 'good'
  );
  const act = (seatId, action, extra = {}) => {
    state = expAction(state, seatId, action, extra);
  };
  const advanceTurn = () => {
    const startTurn = state.turn;
    let guard = 0;
    while (state.status === 'active' && state.turn === startTurn && guard < 40) {
      const next = state.team.find(
        (id) => state.participants[id].hp > 0 && state.participants[id].ap > 0
      );
      if (next === undefined) break;
      act(next, 'wait');
      guard += 1;
    }
  };
  const drain = () => {
    let guard = 0;
    while (state.status === 'active' && guard < 200) {
      const next = state.team.find(
        (id) => state.participants[id].hp > 0 && state.participants[id].ap > 0
      );
      if (next === undefined) break;
      act(next, 'wait');
      guard += 1;
    }
  };
  for (let i = 0; i < 3 && state.status === 'active'; i += 1) {
    act(0, 'attack', { target: 1 });
    if (state.status !== 'active') break;
    advanceTurn();
  }
  act(0, 'move', { x: 0, y: 2 });
  advanceTurn();
  for (let i = 0; i < 3 && state.status === 'active'; i += 1) {
    act(0, 'attack', { target: 2 });
    if (state.status !== 'active') break;
    advanceTurn();
  }
  drain();
  return state;
}

test('public result names returned and absent seats; boundary rule restores eligibility', () => {
  const state = oneReturnExpedition();
  assert.equal(state.status, 'fail');
  const outcome = expedition.expeditionOutcome(state);
  assert.deepEqual(outcome.returnedSeatIds, [0]);
  assert.deepEqual(outcome.absentSeatIds, [1, 2]);
  assert.deepEqual(outcome.injuredSeatIds, [1, 2]);

  const result = expedition.buildExpeditionResult(state, (id) => `P${id}`);
  assert.deepEqual(result.returnedNames, ['P0']);
  assert.deepEqual(result.absentNames, ['P1', 'P2']);
  assert.deepEqual(result.injuredNames, ['P1', 'P2']);
  assert.equal(result.returnedSeatIds.includes(1), false);
  assert.equal(result.returnedSeatIds.includes(2), false);
  for (const key of ['events', 'attackerId', 'betrayer', 'side', 'reason']) {
    assert.equal(key in result, false, `public result must not expose ${key}`);
    assert.equal(JSON.stringify(result).includes(`"${key}"`), false);
  }

  // The temporary-injury boundary rule alone restores next eligibility.
  const fielding = expedition.resolveFielding({
    allSeats: [0, 1, 2, 3, 4],
    injuredSeats: outcome.absentSeatIds,
    requiredTeamSize: 2,
    casualty: 'temporary',
  });
  assert.equal(fielding.unableToField, false);
  assert.equal(fielding.eligibleSeats.length >= 2, true);
  assert.deepEqual(fielding.eligibleSeats, [0, 3, 4]);
});

test('room-level: expedition result names returned/absent and absent seats keep agency', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const view = await snap(ctx, 0);
  const required = view.permittedActions.requiredTeamSize;
  const evil = await seatsBySide(ctx, 'evil');
  const good = await seatsBySide(ctx, 'good');
  const team = good.includes(evil[0]) ? good.slice(0, required) : [...good.slice(0, required - 1), evil[0]];
  await act(ctx, view.public.leaderIndex, 'propose', { team });
  await voteAll(ctx, true);
  const returned = await driveParkedFailure(ctx, team);
  assert.equal(returned.public.expeditionResult?.outcome, 'fail');

  const result = returned.public.expeditionResult;
  assert.ok(Array.isArray(result.returnedSeatIds));
  assert.ok(Array.isArray(result.absentSeatIds));
  assert.ok(Array.isArray(result.returnedNames));
  assert.ok(Array.isArray(result.absentNames));
  assert.deepEqual(
    [...result.returnedSeatIds, ...result.absentSeatIds].sort((a, b) => a - b),
    [...team].sort((a, b) => a - b)
  );
  assert.equal(
    result.returnedSeatIds.some((seatId) => result.absentSeatIds.includes(seatId)),
    false
  );

  // A downed (absent) seat still chats and claims.
  const absent = result.absentSeatIds[0];
  const absentView = await snap(ctx, absent);
  assert.equal(absentView.permittedActions.canChat, true);
  assert.equal(absentView.permittedActions.canClaim, true);
  await act(ctx, absent, 'chat', { text: '我在遠征中倒下，但仍在議會。' });
  const afterChat = await snap(ctx, absent);
  assert.equal(
    afterChat.public.chat.some((message) => message.text.includes('我在遠征中倒下')),
    true
  );
});

// ── 4. Conflicting voluntary testimony in one council ──
test('returning seats keep only their own witness summary and can testify in conflict', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  // Round 0: all-good success to reach round 1 (3-person team).
  let view = await snap(ctx, 0);
  const round0Required = view.permittedActions.requiredTeamSize;
  const round0Team = (await seatsBySide(ctx, 'good')).slice(0, round0Required);
  await act(ctx, view.public.leaderIndex, 'propose', { team: round0Team });
  await voteAll(ctx, true);
  await driveObjective(ctx, round0Team);

  view = await snap(ctx, 0);
  assert.equal(view.public.phase, 'proposing');
  assert.equal(view.public.round, 1);
  const required = view.permittedActions.requiredTeamSize;
  assert.equal(required, 3);

  const evil = await seatsBySide(ctx, 'evil');
  const good = await seatsBySide(ctx, 'good');
  const team = [...good.slice(0, required - 1), evil[0]].slice(0, required);
  await act(ctx, view.public.leaderIndex, 'propose', { team });
  await voteAll(ctx, true);

  const started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);

  // createExpedition sorts the team, so the evil seat spawns last at (0,3);
  // its neighbours spawn at (0,2) (target) and (0,1) (witness).
  const sorted = [...team].sort((a, b) => a - b);
  const actorSeat = sorted.find((id) => evil.includes(id));
  const others = sorted.filter((id) => id !== actorSeat);
  const witness = others[0];
  const target = others[1];

  // The witness already spawns at (0,1), two cells from the actor at (0,3).
  await act(ctx, actorSeat, 'expedition', { action: 'attack', target });

  // Wait out to timeout, forcing the return and witness persistence.
  for (let step = 0; step < 400; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) break;
    let acted = false;
    for (const seatId of audit.public.expedition.team) {
      const seatView = await snap(ctx, seatId);
      const exp = seatView.expedition;
      if (!exp || exp.self.down || exp.self.ap <= 0) continue;
      await act(ctx, seatId, 'expedition', { action: 'wait' });
      acted = true;
      break;
    }
    if (!acted) throw new Error('expedition deadlocked before return');
  }

  const returned = await completeReturns(ctx, team);
  assert.notEqual(returned.public.expeditionResult, undefined);

  const actorView = await snap(ctx, actorSeat);
  const witnessView = await snap(ctx, witness);
  assert.ok(Array.isArray(actorView.private.expeditionWitness), 'the actor keeps its summary');
  assert.ok(Array.isArray(witnessView.private.expeditionWitness), 'the witness keeps its summary');

  const actorAttack = actorView.private.expeditionWitness.find((e) => e.kind === 'attack');
  const witnessAttack = witnessView.private.expeditionWitness.find((e) => e.kind === 'attack');
  assert.equal(actorAttack?.clarity, 'clear');
  assert.ok(witnessAttack, 'the witness heard the attack');
  assert.equal(witnessAttack.clarity, 'ambiguous');
  assert.deepEqual(Object.keys(witnessAttack).sort(), ['clarity', 'kind', 'turn']);

  // Non-team seats never receive a witness summary.
  const nonTeam = [0, 1, 2, 3, 4].find((seatId) => !team.includes(seatId));
  const nonTeamView = await snap(ctx, nonTeam);
  assert.equal('expeditionWitness' in nonTeamView.private, false);

  // Both returning seats may submit conflicting ordinary chat in the same council.
  await act(ctx, actorSeat, 'chat', { text: '我看見是你先動手。' });
  await act(ctx, target, 'chat', { text: '不，我什麼都沒做。' });
  const council = await snap(ctx, 0);
  assert.equal(council.public.chat.some((m) => m.text.includes('我看見是你先動手')), true);
  assert.equal(council.public.chat.some((m) => m.text.includes('我什麼都沒做')), true);

  const serialized = JSON.stringify(council.public);
  for (const hidden of ['"side"', '"role"', 'witnessedBy', 'heardBy', 'expeditionWitness']) {
    assert.equal(serialized.includes(hidden), false, `public log leaked ${hidden}`);
  }
});

test('ambiguous expedition UI text names no seat or target', async () => {
  const screen = await vite.ssrLoadModule('/src/multiplayer/expedition-text.ts');
  const label = screen.describeEvent(
    { seats: [] },
    { turn: 7, kind: 'attack', clarity: 'ambiguous' }
  );
  assert.match(label, /只聽到聲響/);
  assert.doesNotMatch(label, /座位|AI-|P0/);
});

// ── 5. Finale ring obstacle ─────────────────────────────
const roleOf = new Map([
  [0, { role: 'merlin', side: 'good' }],
  [1, { role: 'assassin', side: 'evil' }],
  [2, { role: 'loyal_servant', side: 'good' }],
  [3, { role: 'minion', side: 'evil' }],
]);

function finaleSetup(seats = [0, 1, 2, 3], positions = {}) {
  const state = finale.createFinale({ matchId: 'closure-finale', seats, startAt: 0 });
  return Object.freeze({
    ...state,
    positions: Object.freeze({ ...state.positions, ...positions }),
  });
}

function finaleAct(state, seatId, action, extra = {}, now = 0) {
  const identity = roleOf.get(seatId) ?? { role: 'loyal_servant', side: 'good' };
  return finale.applyFinaleAction(
    state,
    { seatId, action, now, ...extra },
    identity.role,
    identity.side
  );
}

test('finale exposes fixed obstacle cells and blocks moves into them', () => {
  const state = finaleSetup([0, 1], { 0: { x: 1, y: 0 }, 1: { x: 4, y: 4 } });
  const view = finale.finaleViewFor(state, 0, { now: 0, role: 'merlin', side: 'good' });
  assert.ok(Array.isArray(view.obstacles), 'the public finale view exposes obstacles');
  assert.deepEqual(
    view.obstacles.map((cell) => `${cell.x},${cell.y}`).sort(),
    ['0,0', '0,6', '6,0', '6,6'].sort()
  );

  assert.throws(
    () => finaleAct(state, 0, 'move', { x: 0, y: 0 }),
    (error) => error.code === 'MOVE_BLOCKED'
  );

  const moved = finaleAct(state, 0, 'move', { x: 1, y: 1 });
  assert.deepEqual(moved.positions[0], { x: 1, y: 1 });

  const movedView = finale.finaleViewFor(moved, 0, { now: 0, role: 'merlin', side: 'good' });
  assert.equal(
    movedView.self.legalMoves.some((cell) =>
      view.obstacles.some((obstacle) => obstacle.x === cell.x && obstacle.y === cell.y)
    ),
    false,
    'obstacle cells are never offered as legal moves'
  );
});

// ── 6. Physical guard / interpose ───────────────────────
test('guard protects only while adjacent; a moved-away guard resolves normally', () => {
  const base = finaleSetup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 4 },
    2: { x: 2, y: 3 },
    3: { x: 4, y: 4 },
  });
  const guarded = finaleAct(base, 2, 'protect', { targetId: 0 });
  const guardedView = finale.finaleViewFor(guarded, 0, {
    now: 0,
    role: 'merlin',
    side: 'good',
  });
  assert.equal(guardedView.self.protected, true, 'an adjacent guard shields the target');

  const protectedAttempt = finaleAct(guarded, 1, 'attempt', { targetId: 0 });
  assert.equal(protectedAttempt.status, 'good');
  assert.equal(protectedAttempt.endReason, 'finale_protected');

  // Paired run: same roles/suspect, but the guard moves away first.
  const movedAway = finaleAct(guarded, 2, 'move', { x: 2, y: 2 });
  const movedView = finale.finaleViewFor(movedAway, 0, {
    now: 0,
    role: 'merlin',
    side: 'good',
  });
  assert.equal(movedView.self.protected, false, 'a distant guard no longer shields');

  const attempt = finaleAct(movedAway, 1, 'attempt', { targetId: 0 });
  assert.equal(attempt.status, 'active', 'the moved-away guard cannot block the attempt');
  const resolved = finale.resolveFinaleAttempt(attempt, 'merlin', 0);
  assert.equal(resolved.status, 'evil');
  assert.equal(resolved.endReason, 'finale_hit');

  const serialized = JSON.stringify(movedView);
  for (const hidden of ['"role"', '"side"', 'guards', 'protectedTargets', 'protectors']) {
    assert.equal(serialized.includes(hidden), false, `finale view leaked ${hidden}`);
  }
});

// ── 7. Casualty participation rule ─────────────────────
async function fullExperimental(store, seats = 7) {
  const host = await store.createRoom({ name: 'ExpC0', mode: 'expedition', seats });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < seats; index += 1) {
    const joined = await store.joinRoom(host.joinCode, { name: `ExpC${index}` });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const ctx = { store, roomId: host.roomId, members, seats };
  await confirmAll(ctx);
  const roles = new Map();
  for (const member of members) {
    const view = await snap(ctx, member.seatId);
    roles.set(member.seatId, { role: view.private.role, side: view.private.side });
  }
  ctx.roles = roles;
  return ctx;
}

async function driveToFinale(ctx, evilFirstRound = false) {
  for (let step = 0; step < 700; step += 1) {
    const view = await snap(ctx, 0);
    if (view.finale) return view;
    const phase = view.public.phase;
    const excluded = new Set([
      ...(view.public.eliminatedSeats ?? []),
      ...(view.public.injuredSeatIds ?? []),
    ]);
    const eligible = [...ctx.roles.entries()]
      .filter(([seatId]) => !excluded.has(seatId))
      .map(([seatId]) => seatId);
    const good = eligible.filter((seatId) => ctx.roles.get(seatId).side === 'good');
    const evil = eligible.filter((seatId) => ctx.roles.get(seatId).side === 'evil');

    if (phase === 'proposing') {
      const leader = view.public.leaderIndex;
      const required = view.permittedActions.requiredTeamSize;
      let team;
      if (evilFirstRound && view.public.round === 0 && evil.length > 0) {
        team = [...good.slice(0, required - 1), evil[0]].slice(0, required);
      } else {
        team = good.slice(0, required);
      }
      await act(ctx, leader, 'propose', { team });
      continue;
    }
    if (phase === 'voting') {
      await voteAll(ctx, true);
      continue;
    }
    if (phase === 'mission') {
      const audit = await snap(ctx, 0);
      const team = audit.public.expedition?.team ?? [];
      if (evilFirstRound && audit.public.round === 0 && evil.length > 0) {
        await driveParkedFailure(ctx, team);
      } else {
        await driveObjective(ctx, team);
      }
      continue;
    }
    if (phase === 'lake') {
      const holder = view.public.lakeHolder;
      const target = ctx.members
        .map((member) => member.seatId)
        .find((seatId) => seatId !== holder && !(view.public.lakeHistory ?? []).includes(seatId));
      await act(ctx, holder, 'lake', { targetId: target });
      continue;
    }
    if (phase === 'assassination') {
      const next = await snap(ctx, 0);
      if (next.finale) return next;
      throw new Error('Experimental room fell back to classic assassination');
    }
    if (phase === 'finished') throw new Error('Match ended before the finale');
    throw new Error(`Unexpected phase ${String(phase)}`);
  }
  throw new Error('Finale did not start');
}

test('room-level: a temporary injured seat is still in the actual finale roster', async () => {
  const store = fastStore({
    variant: { playerCount: 7 },
    testInjuredSeats: [4],
  });
  const ctx = await fullExperimental(store, 7);
  const opening = await snap(ctx, 0);
  assert.equal((opening.public.injuredSeatIds ?? []).includes(4), true);
  const finale = await driveToFinale(ctx);
  assert.equal(finale.finale.seats.length, 7);
  assert.equal(finale.finale.seats.some((seat) => seat.seatId === 4), true);
  const pure = room.finaleSeatIds([0, 1, 2, 3, 4, 5, 6], [5]);
  assert.deepEqual(pure, [0, 1, 2, 3, 4, 6]);
});
