import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let expedition;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
});

after(async () => {
  await vite?.close();
});

let actionCounter = 0;

function nextActionId() {
  actionCounter += 1;
  return `sandbox-rule-${actionCounter}`;
}

function expAction(state, seatId, action, extra = {}) {
  return expedition.applyExpeditionAction(state, {
    seatId,
    actionId: nextActionId(),
    action,
    ...extra,
  });
}

function makeTeam(sides) {
  return sides.map((_, id) => id);
}

function create(sides) {
  return expedition.createExpedition(
    `sandbox-${actionCounter}-${sides.join('-')}`,
    0,
    makeTeam(sides),
    (seatId) => sides[seatId]
  );
}

test('all-good team has no ambush/guardian and can reach the objective', () => {
  let state = create(['good', 'good']);
  assert.equal(state.ambush, false);
  assert.equal(state.guardian.hp, 0);
  const view = expedition.expeditionViewFor(state, 0);
  assert.equal(view.ambush, false);
  assert.equal(view.guardian.hp, 0);
  assert.equal(view.canAttackGuardian, false);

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
    let view = expedition.expeditionViewFor(state, 0);
    if (view.self.ap <= 0) {
      // End the turn for the idle teammate too; only the first seat drives.
      for (const seatId of state.team) {
        if (seatId === 0) continue;
        const teammate = expedition.expeditionViewFor(state, seatId);
        if (teammate.self.ap > 0 && !teammate.self.down) {
          state = expAction(state, seatId, 'wait');
        }
      }
    }
    state = expAction(state, 0, 'move', cell);
  }
  const finalView = expedition.expeditionViewFor(state, 0);
  if (finalView.self.ap <= 0) {
    for (const seatId of state.team) {
      if (seatId === 0) continue;
      const teammate = expedition.expeditionViewFor(state, seatId);
      if (teammate.self.ap > 0 && !teammate.self.down) {
        state = expAction(state, seatId, 'wait');
      }
    }
  }
  state = expAction(state, 0, 'interact');
  assert.equal(state.status, 'success');
  assert.equal(state.reason, 'objective');
  assert.deepEqual(expedition.expeditionOutcome(state), {
    outcome: 'success',
    turnCount: state.turn,
    injuredSeatIds: [],
    returnedSeatIds: [0, 1],
    absentSeatIds: [],
  });
});

test('evil-present team gets the deterministic guardian ambush', () => {
  const state = create(['good', 'evil']);
  assert.equal(state.ambush, true);
  assert.equal(state.guardian.hp, 3);
  const view = expedition.expeditionViewFor(state, 0);
  assert.equal(view.ambush, true);
  assert.equal(view.guardian.hp, 3);
  assert.equal(view.canAttackGuardian, false);
});

test('ambush follows evil presence under swapped seat roles', () => {
  const evilFirst = create(['evil', 'good']);
  const evilSecond = create(['good', 'evil']);
  const allGood = create(['good', 'good']);
  assert.equal(evilFirst.ambush, true);
  assert.equal(evilSecond.ambush, true);
  assert.equal(allGood.ambush, false);
  assert.equal(evilFirst.guardian.hp, 3);
  assert.equal(evilSecond.guardian.hp, 3);
  assert.equal(allGood.guardian.hp, 0);
});

test('good cannot attack a non-hostile teammate even when adjacent', () => {
  const state = create(['good', 'good']);
  assert.equal(expedition.expeditionViewFor(state, 0).canAttackTeammate, false);
  assert.throws(
    () => expAction(state, 0, 'attack', { target: 1 }),
    (error) => error.code === 'FORBIDDEN'
  );
});

test('evil teammate attack becomes visible hostile behavior, and good may retaliate', () => {
  let state = create(['evil', 'good', 'good']);
  let accused = expedition.expeditionViewFor(state, 2);
  assert.equal(accused.canAttackTeammate, false);

  state = expAction(state, 2, 'move', { x: 1, y: 3 });
  state = expAction(state, 2, 'move', { x: 1, y: 2 });
  state = expAction(state, 2, 'move', { x: 1, y: 1 });
  accused = expedition.expeditionViewFor(state, 2);
  assert.equal(accused.canAttackTeammate, false);

  state = expAction(state, 0, 'attack', { target: 1 });
  // Spend the remaining actions so the engine opens a fresh turn and seat 2
  // regains AP before retaliating.
  state = expAction(state, 0, 'wait');
  state = expAction(state, 1, 'wait');
  accused = expedition.expeditionViewFor(state, 2);
  assert.equal(accused.canAttackTeammate, true);
  assert.deepEqual(accused.hostileSeatIds, [0]);
  assert.deepEqual(accused.attackableTeammateIds, [0]);

  const before = state.participants[0].hp;
  state = expAction(state, 2, 'attack', { target: 0 });
  assert.equal(state.participants[0].hp, before - 1);
  assert.deepEqual(
    [...new Set(expedition.expeditionViewFor(state, 2).hostileSeatIds)].sort((a, b) => a - b),
    [0, 2]
  );
});

test('public expedition status never exposes ambush, guardian or hostile behavior', () => {
  const state = create(['evil', 'good']);
  const publicStatus = expedition.publicExpeditionStatus(state);
  assert.deepEqual(Object.keys(publicStatus).sort(), ['active', 'team']);
  const json = JSON.stringify(publicStatus);
  for (const hidden of ['ambush', 'guardian', 'hostileSeatIds', 'attackableTeammateIds', '"side"']) {
    assert.equal(json.includes(hidden), false, `public status leaked ${hidden}`);
  }
  const teamView = expedition.expeditionViewFor(state, 0);
  const teamJson = JSON.stringify(teamView);
  for (const hidden of ['"side"', '"role"']) {
    assert.equal(teamJson.includes(hidden), false, `team view leaked ${hidden}`);
  }
});

test('guardian hazard only exists when evil is present and can down a solo evil seat', () => {
  let hazard = create(['evil']);
  hazard = expAction(hazard, 0, 'move', { x: 1, y: 1 });
  hazard = expAction(hazard, 0, 'move', { x: 2, y: 1 });
  hazard = expAction(hazard, 0, 'move', { x: 2, y: 2 });
  while (hazard.status === 'active') hazard = expAction(hazard, 0, 'wait');
  assert.equal(hazard.status, 'fail');
  assert.equal(hazard.reason, 'guardian');

  let allGood = create(['good']);
  assert.equal(allGood.guardian.hp, 0);
  while (allGood.status === 'active') {
    allGood = expAction(allGood, 0, 'wait');
  }
  assert.equal(allGood.status, 'fail');
  assert.equal(allGood.reason, 'timeout');
});

test('evil sabotage still fails without a classic fail card, and good retaliation is not an alignment oracle', () => {
  let sabotage = create(['evil']);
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
    let view = expedition.expeditionViewFor(sabotage, 0);
    if (view.self.ap <= 0) sabotage = expAction(sabotage, 0, 'wait');
    sabotage = expAction(sabotage, 0, 'move', cell);
  }
  let view = expedition.expeditionViewFor(sabotage, 0);
  if (view.self.ap <= 0) sabotage = expAction(sabotage, 0, 'wait');
  sabotage = expAction(sabotage, 0, 'interact', { sabotage: true });
  assert.equal(sabotage.status, 'fail');
  assert.equal(sabotage.reason, 'sabotage');
  assert.deepEqual(expedition.expeditionOutcome(sabotage).injuredSeatIds, []);

  // A good seat that retaliates becomes a witnessed hostile actor too. This is
  // behavior evidence, not a hidden-alignment check.
  let retaliate = create(['evil', 'good', 'good']);
  retaliate = expAction(retaliate, 2, 'move', { x: 1, y: 3 });
  retaliate = expAction(retaliate, 2, 'move', { x: 1, y: 2 });
  retaliate = expAction(retaliate, 2, 'move', { x: 1, y: 1 });
  retaliate = expAction(retaliate, 0, 'attack', { target: 1 });
  // Seat 1 must be adjacent to the later attacker to witness that attack.
  retaliate = expAction(retaliate, 1, 'move', { x: 1, y: 2 });
  retaliate = expAction(retaliate, 0, 'wait');
  retaliate = expAction(retaliate, 1, 'wait');
  retaliate = expAction(retaliate, 2, 'attack', { target: 0 });
  const viewAfter = expedition.expeditionViewFor(retaliate, 1);
  assert.equal(viewAfter.hostileSeatIds.includes(0), true);
  assert.equal(viewAfter.hostileSeatIds.includes(2), true);
});
