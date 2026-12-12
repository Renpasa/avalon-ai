import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

import {
  FINALE_RULES,
  buildHiddenOverlay,
  chooseClaim,
  classifyObservation,
  projectExpeditionPublic,
  projectFinalePublic,
  projectSeatObservation,
  runResearchFinale,
  scorePublicSuspicion,
  selectFinaleTarget,
} from '../research/finale-model.mjs';
import {
  FINALE_POLICIES,
  replayPayload,
  roleAvailabilityByRound,
} from '../scripts/finale-study.mjs';

let vite;
let room;
let expedition;
let sim;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
  sim = await vite.ssrLoadModule('/scripts/balance-sim.mjs');
});

after(async () => {
  await vite?.close();
});

function baseRow(overrides = {}) {
  return {
    seed: 7001,
    mix: 'mixed_covert',
    mode: 'expedition',
    playerCount: 5,
    roleComposition: null,
    roles: [
      { seatId: 0, role: 'merlin', side: 'good' },
      { seatId: 1, role: 'loyal_servant', side: 'good' },
      { seatId: 2, role: 'loyal_servant', side: 'good' },
      { seatId: 3, role: 'assassin', side: 'evil' },
      { seatId: 4, role: 'minion', side: 'evil' },
    ],
    eliminatedSeats: [],
    eliminatedAtRound: {},
    expeditions: [
      {
        round: 0,
        team: [0, 3],
        outcome: 'fail',
        departed: 2,
        returned: 1,
        injuredSeatIds: [0],
        turnCount: 20,
      },
      {
        round: 1,
        team: [1, 4],
        outcome: 'success',
        departed: 2,
        returned: 2,
        injuredSeatIds: [],
        turnCount: 8,
      },
    ],
    missions: [
      {
        round: 0,
        team: [0, 3],
        fails: 1,
        successes: 1,
        outcome: 'fail',
        composition: 'mixed',
      },
      {
        round: 1,
        team: [0, 1],
        fails: 0,
        successes: 2,
        outcome: 'success',
        composition: 'all_good',
      },
      {
        round: 2,
        team: [0, 1, 2],
        fails: 0,
        successes: 3,
        outcome: 'success',
        composition: 'all_good',
      },
    ],
    reachedThreeGood: true,
    winner: 'evil',
    status: 'valid_win_evil',
    final: {
      phase: 'finished',
      round: 2,
      rejectCount: 0,
      goodWins: 3,
      evilWins: 1,
      missionResults: ['fail', 'success', 'success'],
      eliminatedSeats: [],
      endReason: 'assassination',
    },
    ...overrides,
  };
}

const emptyOverlay = Object.freeze({ events: [], downedSeats: [] });

const roles = new Map([
  [0, { role: 'merlin', side: 'good' }],
  [1, { role: 'loyal_servant', side: 'good' }],
  [2, { role: 'loyal_servant', side: 'good' }],
  [3, { role: 'assassin', side: 'evil' }],
  [4, { role: 'minion', side: 'evil' }],
]);

function sequence(values) {
  let index = 0;
  return () => values[index++ % values.length];
}

function findEvent(seedStart = 1, predicate = () => true) {
  const base = baseRow();
  for (let seed = seedStart; seed < seedStart + 500; seed += 1) {
    const row = baseRow({ seed, expeditions: [base.expeditions[0]] });
    const overlay = buildHiddenOverlay(row);
    const event = overlay.events.find(predicate);
    if (event) return { row, overlay, event, seed };
  }
  return null;
}

test('overlay skips expeditions without evil and picks attacker/victim from the team', () => {
  const noEvil = baseRow({
    expeditions: [
      { round: 0, team: [0, 1], outcome: 'success', departed: 2, returned: 2, injuredSeatIds: [] },
    ],
  });
  assert.deepEqual(buildHiddenOverlay(noEvil).events, []);

  const noGood = baseRow({
    expeditions: [
      { round: 0, team: [3, 4], outcome: 'fail', departed: 2, returned: 2, injuredSeatIds: [] },
    ],
  });
  assert.deepEqual(buildHiddenOverlay(noGood).events, []);

  const found = findEvent();
  assert.ok(found, 'a seeded event must exist');
  assert.equal(found.event.attacker, 3, 'only evil on the team is the attacker');
  assert.equal(found.event.victim, 0, 'only good on the team is the victim');
  assert.equal(typeof found.event.distraction, 'boolean');
  assert.equal(typeof found.event.downed, 'boolean');
  assert.equal(found.event.observations[3], undefined, 'the attacker has no observer row');
  assert.ok(found.event.observations[0], 'the victim always has a private observation');
});

test('overlay probabilities stay near the frozen bounds', () => {
  let events = 0;
  let downed = 0;
  let distracted = 0;
  const trials = 500;
  for (let seed = 1; seed <= trials; seed += 1) {
    const row = baseRow({
      seed,
      expeditions: [
        { round: 0, team: [0, 3], outcome: 'fail', departed: 2, returned: 1, injuredSeatIds: [0] },
      ],
    });
    const overlay = buildHiddenOverlay(row);
    events += overlay.events.length;
    for (const event of overlay.events) {
      if (event.downed) downed += 1;
      if (event.distraction) distracted += 1;
    }
  }
  assert.ok(Math.abs(events / trials - FINALE_RULES.pAmbush) < 0.07, `event rate ${events / trials}`);
  assert.ok(events > 100, 'enough events to check conditional rates');
  assert.ok(
    Math.abs(downed / events - FINALE_RULES.pDowned) < 0.1,
    `downed rate ${downed / events}`
  );
  assert.ok(
    Math.abs(distracted / events - FINALE_RULES.pDistraction) < 0.1,
    `distraction rate ${distracted / events}`
  );
});

test('distraction shifts observation toward ambiguous/unseen and is public without attacker/victim IDs', () => {
  const base = FINALE_RULES.observation.base;
  const distracted = FINALE_RULES.observation.distracted;
  assert.equal(classifyObservation(0.0, base), 'witnessed');
  assert.equal(classifyObservation(0.249, base), 'witnessed');
  assert.equal(classifyObservation(0.25, base), 'ambiguous');
  assert.equal(classifyObservation(0.599, base), 'ambiguous');
  assert.equal(classifyObservation(0.6, base), 'unseen');
  assert.equal(classifyObservation(0.05, distracted), 'witnessed');
  assert.equal(classifyObservation(0.1, distracted), 'ambiguous');
  assert.equal(classifyObservation(0.549, distracted), 'ambiguous');
  assert.equal(classifyObservation(0.55, distracted), 'unseen');

  const found = findEvent(1, (event) => event.distraction);
  assert.ok(found, 'a distracted event must exist');
  const publicExpeditions = projectExpeditionPublic(found.row, found.overlay);
  const entry = publicExpeditions.find(
    (expeditionEntry) => expeditionEntry.round === found.event.expeditionRound
  );
  assert.equal(entry.distraction, true, 'the distraction flag is public');
  assert.equal('attacker' in entry, false);
  assert.equal('victim' in entry, false);
  assert.equal('downed' in entry, false);
  assert.equal('observations' in entry, false);
  const serialized = JSON.stringify(publicExpeditions);
  assert.equal(serialized.includes('"attacker"'), false);
  assert.equal(serialized.includes('"victim"'), false);
  assert.equal(serialized.includes('"downed"'), false);
  assert.equal(found.event.attacker, 3, 'evaluator truth still records the attacker');
  assert.equal(found.event.victim, 0, 'evaluator truth still records the victim');
});

test('per-seat projections expose only that seat observation and never public truth', () => {
  const found = findEvent();
  assert.ok(found);
  const { overlay, event } = found;
  for (const seatId of Object.keys(event.observations).map(Number)) {
    const projection = projectSeatObservation(overlay, seatId);
    assert.equal(projection.seatId, seatId);
    assert.equal(projection.observations.length, 1);
    const observation = projection.observations[0];
    assert.equal(observation.expeditionRound, event.expeditionRound);
    assert.equal(observation.kind, event.observations[seatId].kind);
    if (observation.kind === 'witnessed') {
      assert.equal(observation.attackerId, event.attacker);
    } else {
      assert.equal(observation.attackerId, null);
    }
    assert.equal(observation.victim, seatId === event.victim);
  }
  assert.deepEqual(projectSeatObservation(overlay, event.attacker).observations, []);
  assert.deepEqual(projectSeatObservation(overlay, 4).observations, []);
  assert.equal(projectSeatObservation(overlay, event.victim).observations[0].victim, true);
});

test('public finale projection never exposes hidden event truth or the selected target', () => {
  const row = baseRow();
  const hitClaims = [
    { id: 'h1', round: 1, actorId: 1, kind: 'accuse', targetId: 0, text: 'Seat 1 accuses seat 0' },
    { id: 'h2', round: 1, actorId: 2, kind: 'accuse', targetId: 0, text: 'Seat 2 accuses seat 0' },
    { id: 'h3', round: 1, actorId: 1, kind: 'defend', targetId: 1, text: 'Seat 1 defends seat 1' },
    { id: 'h4', round: 1, actorId: 2, kind: 'defend', targetId: 2, text: 'Seat 2 defends seat 2' },
  ];
  const result = runResearchFinale(row, 'interactive_heuristic', {
    overlay: emptyOverlay,
    testimony: hitClaims,
  });
  assert.equal(result.outcome, 'evil');
  assert.equal(result.targetId, 0);
  const publicProjection = projectFinalePublic(result, row);
  assert.equal(publicProjection.reason, 'evidence_resolved');
  assert.equal(publicProjection.targetId, undefined);
  assert.equal(publicProjection.targetRole, undefined);
  assert.equal(publicProjection.merlin, undefined);
  assert.equal(publicProjection.assassin, undefined);
  assert.equal(publicProjection.overlay, undefined);
  assert.ok(Array.isArray(publicProjection.testimony));
  assert.ok(Array.isArray(publicProjection.expeditions));
  const serialized = JSON.stringify(publicProjection);
  assert.equal(serialized.includes('"attacker"'), false);
  assert.equal(serialized.includes('"victim"'), false);
  assert.equal(serialized.includes('"downed"'), false);
  assert.equal(serialized.includes('"observations"'), false);
  assert.equal(serialized.includes('"merlin"'), false);
  assert.equal(serialized.includes('"assassin"'), false);
  assert.equal(serialized.includes('"roles"'), false);
  assert.equal(serialized.includes('"targetRole"'), false);
  for (const forbidden of [
    'merlin_hit',
    'wrong_target',
    'merlin_unavailable',
    'assassin_unavailable',
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test('public replay payload carries no evaluator reason labels', () => {
  const row = baseRow();
  const finales = Object.fromEntries(
    FINALE_POLICIES.map((policy) => [
      policy,
      runResearchFinale(row, policy, { overlay: emptyOverlay }),
    ])
  );
  finales.interactive_heuristic = runResearchFinale(row, 'interactive_heuristic', {
    overlay: emptyOverlay,
    testimony: [
      { id: 'h1', round: 1, actorId: 1, kind: 'accuse', targetId: 0, text: 'Seat 1 accuses seat 0' },
      { id: 'h2', round: 1, actorId: 2, kind: 'accuse', targetId: 0, text: 'Seat 2 accuses seat 0' },
      { id: 'h3', round: 1, actorId: 1, kind: 'defend', targetId: 1, text: 'Seat 1 defends seat 1' },
      { id: 'h4', round: 1, actorId: 2, kind: 'defend', targetId: 2, text: 'Seat 2 defends seat 2' },
    ],
  });
  const payload = replayPayload({
    config: 'r0-5',
    mix: 'mixed_covert',
    seed: 7001,
    row,
    overlay: emptyOverlay,
    finales,
  });
  assert.equal('publicFinales' in payload, false);
  assert.equal(payload.publicFinale.reason, 'evidence_resolved');
  const serialized = JSON.stringify(payload);
  for (const forbidden of [
    'merlin_hit',
    'wrong_target',
    'merlin_unavailable',
    'assassin_unavailable',
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
});

test('binary random and interactive heuristic select only legal good seats', () => {
  const availableSeats = [0, 1, 2, 3, 4];
  const binary = selectFinaleTarget({
    policyName: 'binary_random',
    availableSeats,
    roles,
    claims: [],
    rng: () => 0,
  });
  assert.equal(binary, 0);

  const claims = [
    { round: 1, actorId: 0, kind: 'accuse', targetId: 1 },
    { round: 1, actorId: 2, kind: 'accuse', targetId: 1 },
    { round: 1, actorId: 0, kind: 'defend', targetId: 0 },
    { round: 1, actorId: 2, kind: 'defend', targetId: 2 },
  ];
  const heuristic = selectFinaleTarget({
    policyName: 'interactive_heuristic',
    availableSeats,
    roles,
    claims,
    rng: () => 0.5,
  });
  assert.equal(heuristic, 1, 'public claim suspicion must drive the target');
  assert.equal(
    selectFinaleTarget({
      policyName: 'interactive_heuristic',
      availableSeats: [3, 4],
      roles,
      claims,
      rng: () => 0.5,
    }),
    null,
    'no available good seat is a no-target condition'
  );
});

test('hit Merlin resolves evil; wrong target resolves good', () => {
  const row = baseRow();
  const hit = runResearchFinale(row, 'interactive_heuristic', {
    overlay: emptyOverlay,
    testimony: [
      { id: 'h1', round: 1, actorId: 1, kind: 'accuse', targetId: 0, text: '' },
      { id: 'h2', round: 1, actorId: 2, kind: 'accuse', targetId: 0, text: '' },
      { id: 'h3', round: 1, actorId: 1, kind: 'defend', targetId: 1, text: '' },
      { id: 'h4', round: 1, actorId: 2, kind: 'defend', targetId: 2, text: '' },
    ],
  });
  assert.equal(hit.outcome, 'evil');
  assert.equal(hit.reason, 'merlin_hit');
  assert.equal(hit.targetRole, 'merlin');

  const wrong = runResearchFinale(row, 'interactive_heuristic', {
    overlay: emptyOverlay,
    testimony: [
      { id: 'w1', round: 1, actorId: 0, kind: 'accuse', targetId: 1, text: '' },
      { id: 'w2', round: 1, actorId: 2, kind: 'accuse', targetId: 1, text: '' },
      { id: 'w3', round: 1, actorId: 0, kind: 'defend', targetId: 0, text: '' },
      { id: 'w4', round: 1, actorId: 2, kind: 'defend', targetId: 2, text: '' },
    ],
  });
  assert.equal(wrong.outcome, 'good');
  assert.equal(wrong.reason, 'wrong_target');
  assert.equal(wrong.targetId, 1);
  assert.equal(wrong.targetRole, 'loyal_servant');
});

test('role death and overlay downing resolve role_unavailable/good', () => {
  const deadMerlin = runResearchFinale(
    baseRow({ eliminatedSeats: [0] }),
    'interactive_heuristic',
    { overlay: emptyOverlay }
  );
  assert.equal(deadMerlin.outcome, 'role_unavailable');
  assert.equal(deadMerlin.reason, 'merlin_unavailable');
  assert.equal(deadMerlin.winner, 'good');
  const publicDeadMerlin = projectFinalePublic(
    deadMerlin,
    baseRow({ eliminatedSeats: [0] })
  );
  assert.equal(publicDeadMerlin.reason, 'role_unavailable');
  assert.equal(JSON.stringify(publicDeadMerlin).includes('merlin_unavailable'), false);

  const deadAssassin = runResearchFinale(
    baseRow({ eliminatedSeats: [3] }),
    'interactive_heuristic',
    { overlay: emptyOverlay }
  );
  assert.equal(deadAssassin.outcome, 'role_unavailable');
  assert.equal(deadAssassin.reason, 'assassin_unavailable');
  assert.equal(deadAssassin.winner, 'good');

  const downedMerlin = runResearchFinale(baseRow(), 'interactive_heuristic', {
    overlay: { events: [], downedSeats: [0] },
  });
  assert.equal(downedMerlin.outcome, 'role_unavailable');
  assert.equal(downedMerlin.reason, 'merlin_unavailable');

  const downedAssassin = runResearchFinale(baseRow(), 'interactive_heuristic', {
    overlay: { events: [], downedSeats: [3] },
  });
  assert.equal(downedAssassin.outcome, 'role_unavailable');
  assert.equal(downedAssassin.reason, 'assassin_unavailable');
});

test('no target and exhausted action budget resolve finale_timeout/good', () => {
  const budget = runResearchFinale(baseRow(), 'interactive_heuristic', {
    overlay: emptyOverlay,
    actionBudget: 2,
  });
  assert.equal(budget.outcome, 'finale_timeout');
  assert.equal(budget.reason, 'action_budget_exhausted');
  assert.equal(budget.winner, 'good');

  const binaryBudget = runResearchFinale(baseRow(), 'binary_random', {
    overlay: emptyOverlay,
    actionBudget: 0,
  });
  assert.equal(binaryBudget.outcome, 'finale_timeout');
  assert.equal(binaryBudget.reason, 'action_budget_exhausted');

  assert.equal(
    selectFinaleTarget({
      policyName: 'interactive_heuristic',
      availableSeats: [],
      roles,
      claims: [],
      rng: () => 0.5,
    }),
    null
  );
});

test('no evil on an expedition means no ambush; the finale still runs', () => {
  const row = baseRow({
    expeditions: [
      {
        round: 0,
        team: [0, 1],
        outcome: 'success',
        departed: 2,
        returned: 2,
        injuredSeatIds: [],
        turnCount: 8,
      },
    ],
  });
  const overlay = buildHiddenOverlay(row);
  assert.equal(overlay.events.length, 0);
  assert.deepEqual(overlay.downedSeats, []);
  const result = runResearchFinale(row, 'interactive_heuristic', { overlay });
  assert.ok(['evil', 'good'].includes(result.outcome));
  assert.notEqual(result.outcome, 'role_unavailable');
  assert.notEqual(result.outcome, 'finale_timeout');
});

test('not reaching three good credits leaves the actual result untouched', () => {
  const row = baseRow({
    reachedThreeGood: false,
    winner: 'evil',
    status: 'valid_win_evil',
    final: { ...baseRow().final, goodWins: 2, endReason: 'evil_missions' },
  });
  const result = runResearchFinale(row, 'interactive_heuristic', { overlay: emptyOverlay });
  assert.equal(result.triggered, false);
  assert.equal(result.outcome, 'not_triggered');
  assert.equal(result.reason, 'not_reached');
  assert.equal(result.winner, 'evil');
});

test('Merlin-conceal and ordinary-good-bluff are one-variable testimony controls', () => {
  const interactiveMerlin = chooseClaim({
    seatId: 0,
    role: 'merlin',
    side: 'good',
    policyName: 'interactive_heuristic',
    round: 1,
    priorClaims: [],
    availableSeats: [0, 1, 2, 3, 4],
    publicMissionSuspicion: {},
    privateObservation: { observations: [] },
    knownAllies: [],
    knownEvil: [3, 4],
    rng: () => 0.99,
  });
  assert.equal(interactiveMerlin.kind, 'accuse');
  assert.ok([3, 4].includes(interactiveMerlin.targetId));

  const concealedMerlin = chooseClaim({
    seatId: 0,
    role: 'merlin',
    side: 'good',
    policyName: 'merlin_conceal',
    round: 1,
    priorClaims: [],
    availableSeats: [0, 1, 2, 3, 4],
    publicMissionSuspicion: {},
    privateObservation: { observations: [] },
    knownAllies: [],
    knownEvil: [3, 4],
    rng: () => 0.99,
  });
  assert.equal(concealedMerlin, null, 'concealment removes the deterministic role-knowledge claim');

  const bluff = chooseClaim({
    seatId: 1,
    role: 'loyal_servant',
    side: 'good',
    policyName: 'ordinary_good_bluff',
    round: 1,
    priorClaims: [],
    availableSeats: [0, 1, 2, 3, 4],
    publicMissionSuspicion: {},
    privateObservation: { observations: [] },
    knownAllies: [],
    knownEvil: [],
    rng: sequence([0.3, 0.0]),
  });
  assert.equal(bluff.kind, 'accuse');
  assert.equal(bluff.targetId, 0, 'an ordinary good seat can falsely accuse another good seat');

  const noBluff = chooseClaim({
    seatId: 1,
    role: 'loyal_servant',
    side: 'good',
    policyName: 'interactive_heuristic',
    round: 1,
    priorClaims: [],
    availableSeats: [0, 1, 2, 3, 4],
    publicMissionSuspicion: {},
    privateObservation: { observations: [] },
    knownAllies: [],
    knownEvil: [],
    rng: () => 0.3,
  });
  assert.equal(noBluff, null);
});

test('ordinary good seats have no hidden alignment oracle and evil uses only ally knowledge', () => {
  const ordinary = chooseClaim({
    seatId: 1,
    role: 'loyal_servant',
    side: 'good',
    policyName: 'ordinary_good_bluff',
    round: 1,
    priorClaims: [],
    availableSeats: [0, 1, 2, 3, 4],
    publicMissionSuspicion: {},
    privateObservation: { observations: [] },
    knownAllies: [],
    knownEvil: [],
    rng: sequence([0.3, 0.0]),
  });
  assert.equal(ordinary.targetId, 0, 'no role map is used; a good seat is a possible target');

  const evil = chooseClaim({
    seatId: 3,
    role: 'assassin',
    side: 'evil',
    policyName: 'interactive_heuristic',
    round: 1,
    priorClaims: [],
    availableSeats: [0, 1, 2, 3, 4],
    publicMissionSuspicion: {},
    privateObservation: { observations: [] },
    knownAllies: [4],
    knownEvil: [],
    rng: () => 0.99,
  });
  assert.equal(evil.kind, 'accuse');
  assert.ok([0, 1, 2].includes(evil.targetId), 'evil never accuses its ally');

  const defense = chooseClaim({
    seatId: 3,
    role: 'assassin',
    side: 'evil',
    policyName: 'interactive_heuristic',
    round: 2,
    priorClaims: [{ round: 1, actorId: 0, kind: 'accuse', targetId: 3 }],
    availableSeats: [0, 1, 2, 3, 4],
    publicMissionSuspicion: {},
    privateObservation: { observations: [] },
    knownAllies: [4],
    knownEvil: [],
    rng: () => 0.1,
  });
  assert.deepEqual(defense, { kind: 'defend', targetId: 3 });
});

test('public suspicion is a pure function of public claims', () => {
  const claims = [
    { round: 1, actorId: 0, kind: 'accuse', targetId: 1 },
    { round: 1, actorId: 2, kind: 'accuse', targetId: 1 },
    { round: 1, actorId: 0, kind: 'defend', targetId: 0 },
  ];
  const { scores, made, received, defended } = scorePublicSuspicion(claims, [0, 1, 2]);
  assert.equal(made[0], 1);
  assert.equal(received[1], 2);
  assert.equal(defended[0], 1);
  assert.ok(scores[1] > scores[0]);
  assert.deepEqual(scorePublicSuspicion([], [0, 1]).scores, { 0: 0, 1: 0 });
});

test('evaluator-only assassination recording matches the actual engine end reason', async () => {
  const engine = { room, expedition };
  const hitRow = await sim.simulateMatch(engine, {
    seed: 5,
    mix: 'mixed_covert',
    mode: 'expedition',
    maxSteps: 5000,
  });
  assert.equal(hitRow.status, 'valid_win_evil');
  assert.equal(hitRow.final.endReason, 'assassination');
  assert.ok(hitRow.assassination);
  assert.equal(hitRow.assassination.hit, true);
  assert.equal(hitRow.assassination.targetRole, 'merlin');
  const assassin = hitRow.roles.find((entry) => entry.role === 'assassin');
  const merlin = hitRow.roles.find((entry) => entry.role === 'merlin');
  assert.equal(hitRow.assassination.actor, assassin.seatId);
  assert.equal(hitRow.assassination.target, merlin.seatId);

  const noAssassination = await sim.simulateMatch(engine, {
    seed: 14,
    mix: 'all_random',
    mode: 'expedition',
    maxSteps: 5000,
  });
  assert.equal(noAssassination.final.endReason, 'assassination_missed');
  assert.ok(noAssassination.assassination);
  assert.equal(noAssassination.assassination.hit, false);
  assert.notEqual(noAssassination.assassination.targetRole, 'merlin');
});

test('evaluator-only elimination round keeps the role-survival metric honest', async () => {
  const row = await sim.simulateMatch(
    { room, expedition },
    {
      seed: 1,
      mix: 'all_random',
      mode: 'expedition',
      playerCount: 5,
      casualtyRegime: 'elimination',
      victoryRule: 'casualty_aware',
      maxSteps: 5000,
    }
  );
  const merlinSeat = row.roles.find((entry) => entry.role === 'merlin').seatId;
  const eliminationRound = row.eliminatedAtRound[merlinSeat];
  assert.ok(eliminationRound >= 1, 'Merlin must have a recorded elimination round');
  const overlay = buildHiddenOverlay(row);
  const availability = roleAvailabilityByRound({ row, overlay }, 'merlin');
  assert.equal(availability[eliminationRound - 1], true, 'Merlin is available before the elimination round');
  assert.equal(availability[eliminationRound], false, 'Merlin is unavailable at the elimination round');
});
