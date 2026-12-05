import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const CONFIG = {
  playerCount: 5,
  specialRoles: ['merlin', 'assassin'],
  humanPlayerIndex: 0,
  useLakeOfAvalon: false,
};

let server;
let engine;

before(async () => {
  server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  engine = {
    ...(await server.ssrLoadModule('/src/engine/gameLoop.ts')),
    ...(await server.ssrLoadModule('/src/engine/ballot.ts')),
    ...(await server.ssrLoadModule('/src/engine/context.ts')),
    ...(await server.ssrLoadModule('/src/engine/llm.ts')),
    ...(await server.ssrLoadModule('/src/engine/LlmManager.ts')),
    ...(await server.ssrLoadModule('/src/engine/transport.ts')),
    ...(await server.ssrLoadModule('/src/engine/persona.ts')),
    ...(await server.ssrLoadModule('/src/engine/setup.ts')),
    ...(await server.ssrLoadModule('/src/engine/provenance.ts')),
  };
});

after(async () => {
  await server?.close();
});

function makePlayers() {
  const players = ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion'].map(
    (role, id) => ({
      id,
      name: `P${id}`,
      role,
      side: role === 'merlin' || role === 'loyal_servant' ? 'good' : 'evil',
      isAI: id !== 0,
      visibleTo: [],
      visibleLabels: {},
      persona: engine.personaForSeat(id),
    })
  );
  for (const player of players) {
    const visibility = engine.calculateVisibility(player, players);
    player.visibleTo = visibility.canSee;
    player.visibleLabels = visibility.labels;
  }
  return players;
}

function makeTrustMatrix(size = 5) {
  return Array.from({ length: size }, (_, viewerId) =>
    Array.from({ length: size }, (_, targetId) => (viewerId === targetId ? 1 : 0.5))
  );
}

function makeState(overrides = {}) {
  return {
    matchId: 'repair-regressions-match',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [],
    votes: {},
    missionCards: [],
    missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
    phase: 'proposing',
    goodWins: 0,
    evilWins: 0,
    lakeHolder: null,
    lakeHistory: [],
    winner: null,
    gameHistory: [],
    trustMatrix: makeTrustMatrix(),
    chatHistory: [],
    privateFacts: {},
    ...overrides,
  };
}

function ruleCode(code) {
  return (error) => error?.code === code;
}

function completeBallot(ballot, value = true) {
  let next = ballot;
  for (const seatId of ballot.seats) next = engine.castVote(next, seatId, value);
  return next;
}

function completeMission(mission, players, cardFor = () => 'success') {
  let next = mission;
  for (const seatId of mission.team) {
    const player = players.find((p) => p.id === seatId);
    next = engine.playSecretCard(next, seatId, cardFor(player), players);
  }
  return next;
}

// ── Defect 1: stale ballot/mission identity ─────────────

test('R1 a ballot cannot be closed against another match with the same public shape', () => {
  const players = makePlayers();
  const matchA = {
    ...engine.createInitialGameState(CONFIG, players),
    phase: 'voting',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [0, 1],
  };
  const matchB = {
    ...engine.createInitialGameState(CONFIG, players),
    phase: 'voting',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [0, 1],
  };

  assert.notEqual(matchA.matchId, matchB.matchId, 'each match needs a distinct identity');
  const ballot = completeBallot(engine.openBallot(matchA, players));
  assert.throws(
    () => engine.closeBallot(ballot, matchB, CONFIG, players),
    ruleCode('PHASE'),
    'a ballot from a previous match must never resolve the new match'
  );
});

test('R1 a ballot cannot be closed against a later proposal in the same round', () => {
  const players = makePlayers();
  const state = makeState({
    phase: 'voting',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [0, 1],
  });
  const ballot = completeBallot(engine.openBallot(state, players));
  const laterProposal = {
    ...state,
    leaderIndex: 1,
    rejectCount: 1,
    proposedTeam: [2, 3],
  };

  assert.throws(
    () => engine.closeBallot(ballot, laterProposal, CONFIG, players),
    ruleCode('PHASE')
  );
  assert.throws(
    () => engine.closeBallot(ballot, { ...state, proposedTeam: [2, 3] }, CONFIG, players),
    ruleCode('PHASE'),
    'the exact proposed team is part of the ballot identity'
  );
});

test('R1 a mission round cannot be closed against a later round or another match', () => {
  const players = makePlayers();
  const state = makeState({
    phase: 'mission',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [0, 1],
  });
  const mission = completeMission(engine.openMissionRound(state, players), players);

  assert.throws(
    () => engine.closeMissionRound(mission, { ...state, round: 1 }, CONFIG, players),
    ruleCode('PHASE')
  );
  assert.throws(
    () => engine.closeMissionRound(mission, { ...state, proposedTeam: [0, 2] }, CONFIG, players),
    ruleCode('PHASE'),
    'the approved team is part of the mission identity'
  );
});

test('R1 a mission cannot be resolved from a different match with identical public fields', () => {
  const players = makePlayers();
  const matchA = {
    ...engine.createInitialGameState(CONFIG, players),
    phase: 'mission',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [0, 1],
  };
  const matchB = {
    ...engine.createInitialGameState(CONFIG, players),
    phase: 'mission',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [0, 1],
  };
  const mission = completeMission(engine.openMissionRound(matchA, players), players);

  assert.throws(
    () => engine.closeMissionRound(mission, matchB, CONFIG, players),
    ruleCode('PHASE')
  );
});

test('R1 secret rounds reject synthetic states without a non-empty matchId', () => {
  const players = makePlayers();
  const { matchId: _ballotId, ...ballotState } = makeState({
    phase: 'voting',
    proposedTeam: [0, 1],
  });
  assert.throws(
    () => engine.openBallot(ballotState, players),
    ruleCode('PHASE'),
    'a missing match identity is not a match'
  );
  assert.throws(
    () => engine.openBallot({ ...ballotState, matchId: '' }, players),
    ruleCode('PHASE'),
    'an empty match identity is not a match'
  );

  const voting = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const ballot = completeBallot(engine.openBallot(voting, players));
  assert.throws(
    () => engine.closeBallot({ ...ballot, matchId: '' }, voting, CONFIG, players),
    ruleCode('PHASE')
  );

  const { matchId: _missionId, ...missionState } = makeState({
    phase: 'mission',
    proposedTeam: [0, 1],
  });
  assert.throws(
    () => engine.openMissionRound(missionState, players),
    ruleCode('PHASE'),
    'a mission round cannot exist without a match identity'
  );

  const missionReady = makeState({ phase: 'mission', proposedTeam: [0, 1] });
  const mission = completeMission(engine.openMissionRound(missionReady, players), players);
  assert.throws(
    () => engine.closeMissionRound({ ...mission, matchId: '' }, missionReady, CONFIG, players),
    ruleCode('PHASE')
  );
});

// ── Defect 2: authoritative validation ─────────────────

test('R2 vote aggregates reject aliased seat keys such as 00 and 04', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const base = { 0: false, 1: true, 2: true, 3: true, 4: true };

  assert.throws(
    () => engine.submitVotes(state, { ...base, '00': true }, CONFIG, players),
    ruleCode('VOTE_DUPLICATE'),
    '"00" is a string alias of seat 0, not a second voter'
  );
  assert.throws(
    () => engine.submitVotes(state, { 0: true, 1: true, 2: true, 3: true, '04': false }, CONFIG, players),
    ruleCode('VOTE_UNKNOWN'),
    '"04" is not a canonical seat identifier'
  );
  assert.throws(
    () => engine.submitVotes(state, { '00': true, 1: true, 2: true, 3: true, 4: true }, CONFIG, players),
    ruleCode('VOTE_UNKNOWN'),
    'a padded key must not stand in for the missing canonical seat'
  );
});

test('R2 vote aggregates require an exact unique complete set of canonical seats', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const complete = { 0: true, 1: true, 2: true, 3: false, 4: false };

  assert.throws(
    () => engine.submitVotes(state, { 0: true, 1: true }, CONFIG, players),
    ruleCode('VOTE_MISSING')
  );
  assert.throws(
    () => engine.submitVotes(state, { ...complete, 5: true }, CONFIG, players),
    ruleCode('VOTE_UNKNOWN')
  );
  assert.throws(
    () => engine.submitVotes(state, { ...complete, 4: 'yes' }, CONFIG, players),
    ruleCode('VOTE_INVALID')
  );

  const resolved = engine.submitVotes(state, complete, CONFIG, players);
  assert.deepEqual(Object.keys(resolved.votes).sort(), ['0', '1', '2', '3', '4']);
  assert.deepEqual(resolved.votes, complete);
});

test('R2 direct mission execution requires exact seat-keyed submissions', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'mission', proposedTeam: [0, 1] });

  assert.throws(
    () => engine.executeMission(state, { 0: 'success' }, CONFIG, players),
    ruleCode('CARD_MISSING'),
    'an incomplete seat-keyed submission is missing participants'
  );
  assert.throws(
    () => engine.executeMission(state, { 0: 'success', 1: 'success', 2: 'fail' }, CONFIG, players),
    ruleCode('CARD_UNKNOWN'),
    'a seat outside the approved team is an extra participant'
  );
  assert.throws(
    () => engine.executeMission(state, { 0: 'fail', 1: 'success' }, CONFIG, players),
    ruleCode('GOOD_ONLY_SUCCESS'),
    'seat identity makes a Good fail detectable'
  );
  assert.throws(
    () => engine.executeMission(state, ['success', 'success'], CONFIG, players),
    ruleCode('CARD_INVALID'),
    'a positional array must not bypass seat identity'
  );

  const resolved = engine.executeMission(state, { 0: 'success', 1: 'success' }, CONFIG, players);
  assert.equal(resolved.missionResults[0], 'success');
});

test('R2 proposal and assassination boundaries require an explicit actor', () => {
  const players = makePlayers();
  const proposing = makeState({ phase: 'proposing', round: 0, leaderIndex: 0 });
  const assassination = makeState({ phase: 'assassination' });

  assert.throws(
    () => engine.proposeTeam(proposing, [0, 1], players),
    ruleCode('ACTOR'),
    'the leader must be named, not inferred from omission'
  );
  assert.throws(
    () => engine.proposeTeam(proposing, [0, '1'], players, 0),
    ruleCode('TEAM_UNKNOWN')
  );
  assert.throws(
    () => engine.resolveAssassination(assassination, 0, players),
    ruleCode('ACTOR'),
    'the assassin must be named, not inferred from omission'
  );
  assert.throws(
    () => engine.resolveAssassination(assassination, 0.5, players, 3),
    ruleCode('TARGET_INVALID')
  );
  assert.throws(
    () => engine.resolveAssassination(assassination, 0, players, 0),
    ruleCode('ACTOR')
  );

  assert.equal(engine.resolveAssassination(assassination, 0, players, 3).winner, 'evil');
});

// ── Defect 3: public mission data ──────────────────────

test('R3 public snapshot and player payload expose only aggregate mission outcomes', () => {
  const players = makePlayers();
  const missionEvent = { type: 'mission', round: 0, team: [0, 3], fails: 1, successes: 1 };
  const state = makeState({
    phase: 'roundEnd',
    round: 1,
    gameHistory: [missionEvent],
    missionCards: ['success', 'fail'],
    proposedTeam: [0, 3],
  });

  const snapshot = engine.createPublicSnapshot(state, players);
  assert.deepEqual(snapshot.history[0], missionEvent);
  assert.deepEqual(Object.keys(snapshot.history[0]).sort(), [
    'fails',
    'round',
    'successes',
    'team',
    'type',
  ]);

  const serialized = JSON.stringify(snapshot);
  for (const hidden of ['missionCards', 'submissions', 'visibleLabels', 'privateFacts', 'trustMatrix']) {
    assert.equal(serialized.includes(hidden), false, `public snapshot leaked ${hidden}`);
  }

  const prompt = engine.buildSeatPrompt(engine.createSeatContext(3, state, players), 'vote');
  assert.doesNotMatch(prompt, /missionCards|submissions/);
  assert.doesNotMatch(prompt, /"cards"/);
  assert.match(prompt, /"fails":1/);
  assert.match(prompt, /"successes":1/);

  const line = engine.formatPublicMissionLog(missionEvent);
  assert.match(line, /成功 1/);
  assert.match(line, /失敗 1/);
  assert.doesNotMatch(line, /success,|fail,|success\}|fail\}/);
});

// ── Defect 4: truthful provenance ──────────────────────

test('R4 provenance keeps an earlier fallback after a later live success', () => {
  assert.equal(engine.summarizeModes([]), null);
  assert.equal(engine.summarizeModes(['fallback']), 'fallback');
  assert.equal(engine.summarizeModes(['mock']), 'mock');
  assert.equal(engine.summarizeModes(['live', 'live']), 'live');
  assert.equal(engine.summarizeModes(['live', 'mock']), 'mixed');
  assert.equal(engine.summarizeModes(['fallback', 'live']), 'mixed');

  let history = [];
  history = engine.appendModes(history, ['fallback']);
  history = engine.appendModes(history, ['live']);
  assert.deepEqual(history, ['fallback', 'live']);
  assert.equal(engine.summarizeModes(history), 'mixed', 'later live must not erase the fallback');
  assert.match(engine.modeLabel('mixed', 'spy:deterministic'), /MIXED/);
  assert.match(engine.modeLabel('fallback', 'spy:deterministic'), /FALLBACK/);
});

// ── Defect 5: ten distinct personas ────────────────────

test('R5 ten seats receive ten distinct personas while five-seat voices stay stable', () => {
  assert.ok(engine.PERSONAS.length >= 10);
  assert.equal(
    new Set(engine.PERSONAS.map((persona) => persona.id)).size,
    engine.PERSONAS.length
  );
  assert.equal(
    new Set(engine.PERSONAS.map((persona) => persona.name)).size,
    engine.PERSONAS.length
  );

  const tenSeatIds = Array.from({ length: 10 }, (_, seatId) => engine.personaForSeat(seatId).id);
  assert.equal(new Set(tenSeatIds).size, 10, 'seats 0-9 must not repeat a persona');

  const fiveSeatIds = Array.from({ length: 5 }, (_, seatId) => engine.personaForSeat(seatId).id);
  assert.deepEqual(fiveSeatIds, ['bulwark', 'ember', 'veil', 'lynx', 'abbot']);
});

test('R5 ten-seat setup keeps distinct personas without changing role visibility', () => {
  const players = engine.assignRoles({
    playerCount: 10,
    specialRoles: ['merlin', 'percival', 'assassin', 'morgana', 'mordred', 'oberon'],
    humanPlayerIndex: 0,
    useLakeOfAvalon: false,
  });

  assert.equal(players.length, 10);
  assert.equal(new Set(players.map((player) => player.persona.id)).size, 10);
  assert.equal(new Set(players.map((player) => player.persona.name)).size, 10);

  const legalLabels = new Set(['邪惡 (Evil)', '梅林？ (Merlin?)', '同伴 (Ally)']);
  for (const player of players) {
    for (const label of Object.values(player.visibleLabels)) {
      assert.ok(legalLabels.has(label), `persona must not add visibility label ${label}`);
    }
  }

  const fiveSeat = engine.assignRoles({
    playerCount: 5,
    specialRoles: ['merlin', 'assassin'],
    humanPlayerIndex: 0,
    useLakeOfAvalon: false,
  });
  assert.deepEqual(
    fiveSeat.map((player) => player.persona.id),
    ['bulwark', 'ember', 'veil', 'lynx', 'abbot']
  );
});

// ── Defect 6: repeated public claims must stay reversible ──

test('R6 repeated claims stay inside the open interval and remain reversible', () => {
  const players = makePlayers();
  let state = makeState();

  for (let index = 0; index < 100; index += 1) {
    state = engine.recordPublicClaim(
      state,
      { kind: 'accuse', actorId: 0, targetId: 3 },
      players
    );
  }

  const accused = state.trustMatrix[2][3];
  assert.ok(accused > 0, 'accusations must never create exact zero belief');
  assert.ok(accused < 0.05, 'accusations must still approach zero');
  assert.equal(state.trustMatrix[2][3], state.trustMatrix[4][3]);

  state = engine.recordPublicClaim(state, { kind: 'defend', actorId: 1, targetId: 3 }, players);
  assert.ok(state.trustMatrix[2][3] > accused, 'a defense must reverse the accusation');

  for (let index = 0; index < 100; index += 1) {
    state = engine.recordPublicClaim(
      state,
      { kind: 'defend', actorId: 0, targetId: 3 },
      players
    );
  }
  const defended = state.trustMatrix[2][3];
  assert.ok(defended < 1, 'defenses must never create exact one belief');
  assert.ok(defended > 0.95, 'defenses must still approach one');

  state = engine.recordPublicClaim(state, { kind: 'accuse', actorId: 1, targetId: 3 }, players);
  assert.ok(state.trustMatrix[2][3] < defended, 'an accusation must reverse the defense');
});
