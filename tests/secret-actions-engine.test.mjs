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
  };
});

after(async () => {
  await server?.close();
});

function makePlayers() {
  return ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion'].map((role, id) => ({
    id,
    name: `P${id}`,
    role,
    side: role === 'merlin' || role === 'loyal_servant' ? 'good' : 'evil',
    isAI: id !== 0,
    visibleTo: [],
    visibleLabels: {},
  }));
}

function makeTrustMatrix(size = 5) {
  return Array.from({ length: size }, (_, viewerId) =>
    Array.from({ length: size }, (_, targetId) => (viewerId === targetId ? 1 : 0.5))
  );
}

function makeState(overrides = {}) {
  return {
    matchId: 'secret-actions-match',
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

test('A3 ballot freezes one public snapshot and publishes only after every vote', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const snapshot = engine.createPublicSnapshot(state, players);
  const ballot = engine.openBallot(state, players, snapshot);

  assert.equal(ballot.snapshot, snapshot);
  assert.equal(Object.isFrozen(ballot.snapshot), true);
  assert.deepEqual(ballot.seats, [0, 1, 2, 3, 4]);
  assert.deepEqual(state.votes, {}, 'opening a ballot must not publish anything');
  assert.equal(engine.ballotComplete(ballot), false);

  const contexts = players.map((player) =>
    engine.createSeatContext(player.id, state, players, ballot.snapshot)
  );
  assert.equal(contexts.every((context) => context.public === snapshot), true);

  let partial = engine.castVote(ballot, 0, true);
  assert.throws(
    () => engine.closeBallot(partial, state, CONFIG, players),
    ruleCode('VOTE_MISSING'),
    'missing votes must reject publication'
  );
  assert.deepEqual(state.votes, {}, 'rejected publication must not mutate state');

  assert.throws(() => engine.castVote(partial, 0, false), ruleCode('VOTE_DUPLICATE'));
  assert.throws(() => engine.castVote(partial, 9, true), ruleCode('VOTE_UNKNOWN'));
  assert.throws(() => engine.castVote(partial, 1, 'yes'), ruleCode('VOTE_INVALID'));

  partial = engine.castVote(partial, 1, true);
  partial = engine.castVote(partial, 2, true);
  partial = engine.castVote(partial, 3, false);
  partial = engine.castVote(partial, 4, false);
  assert.equal(engine.ballotComplete(partial), true);

  const resolved = engine.closeBallot(partial, state, CONFIG, players);
  assert.equal(resolved.phase, 'mission');
  assert.deepEqual(resolved.votes, { 0: true, 1: true, 2: true, 3: false, 4: false });

  // Late: replaying a completed ballot after the phase moved on is rejected.
  assert.throws(
    () => engine.closeBallot(partial, resolved, CONFIG, players),
    ruleCode('PHASE')
  );
  assert.throws(
    () => engine.openBallot({ ...state, phase: 'mission' }, players),
    ruleCode('PHASE')
  );
});

test('A3 mission round is simultaneous and the engine enforces Good-only success', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'mission', proposedTeam: [0, 3] });
  const snapshot = engine.createPublicSnapshot(state, players);
  const mission = engine.openMissionRound(state, players, snapshot);

  assert.equal(mission.snapshot, snapshot);
  assert.deepEqual(mission.team, [0, 3]);
  assert.deepEqual(state.missionCards, [], 'opening a mission must not publish cards');

  assert.throws(
    () => engine.playSecretCard(mission, 0, 'fail', players),
    ruleCode('GOOD_ONLY_SUCCESS')
  );
  assert.throws(() => engine.playSecretCard(mission, 1, 'success', players), ruleCode('CARD_UNKNOWN'));
  assert.throws(() => engine.playSecretCard(mission, 0, 'betray', players), ruleCode('CARD_INVALID'));

  let partial = engine.playSecretCard(mission, 0, 'success', players);
  assert.throws(() => engine.playSecretCard(partial, 0, 'success', players), ruleCode('CARD_DUPLICATE'));
  assert.throws(
    () => engine.closeMissionRound(partial, state, CONFIG, players),
    ruleCode('CARD_MISSING')
  );
  assert.deepEqual(state.missionCards, [], 'missing cards must reject publication');

  partial = engine.playSecretCard(partial, 3, 'fail', players);
  assert.equal(engine.missionRoundComplete(partial), true);

  const resolved = engine.closeMissionRound(partial, state, CONFIG, players);
  assert.equal(resolved.missionResults[0], 'fail');
  assert.deepEqual(resolved.gameHistory[0], {
    type: 'mission',
    round: 0,
    team: [0, 3],
    fails: 1,
    successes: 1,
  });
  assert.equal(resolved.evilWins, 1);

  assert.throws(
    () => engine.closeMissionRound(partial, resolved, CONFIG, players),
    ruleCode('PHASE')
  );
  assert.throws(
    () => engine.openMissionRound({ ...state, phase: 'voting' }, players),
    ruleCode('PHASE')
  );
});

test('A3 proposal validation rejects phase, actor, size, duplicate and unknown seats', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'proposing', round: 0, leaderIndex: 0 });

  assert.throws(() => engine.proposeTeam(state, [0], players, 0), ruleCode('TEAM_SIZE'));
  assert.throws(() => engine.proposeTeam(state, [0, 0], players, 0), ruleCode('TEAM_DUPLICATE'));
  assert.throws(() => engine.proposeTeam(state, [0, 9], players, 0), ruleCode('TEAM_UNKNOWN'));
  assert.throws(() => engine.proposeTeam(state, [0, 1], players, 1), ruleCode('ACTOR'));
  assert.throws(
    () => engine.proposeTeam({ ...state, phase: 'voting' }, [0, 1], players, 0),
    ruleCode('PHASE')
  );

  const proposed = engine.proposeTeam(state, [0, 1], players, 0);
  assert.equal(proposed.phase, 'voting');
  assert.deepEqual(proposed.proposedTeam, [0, 1]);
});

test('A3 vote aggregate rejects missing, invalid, unknown and late submissions', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const complete = { 0: true, 1: true, 2: true, 3: false, 4: false };

  assert.throws(
    () => engine.submitVotes(state, { 0: true, 1: true }, CONFIG, players),
    ruleCode('VOTE_MISSING')
  );
  assert.throws(
    () => engine.submitVotes(state, { ...complete, 4: 'yes' }, CONFIG, players),
    ruleCode('VOTE_INVALID')
  );
  assert.throws(
    () => engine.submitVotes(state, { ...complete, 9: true }, CONFIG, players),
    ruleCode('VOTE_UNKNOWN')
  );
  assert.throws(
    () => engine.submitVotes({ ...state, phase: 'mission' }, complete, CONFIG, players),
    ruleCode('PHASE')
  );

  const approved = engine.submitVotes(state, complete, CONFIG, players);
  assert.equal(approved.phase, 'mission');
  assert.deepEqual(state.votes, {}, 'engine validation must not mutate the caller state');
});

test('A3 mission execution validates phase, exact seat-keyed team and card values', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'mission', proposedTeam: [0, 3] });

  assert.throws(() => engine.executeMission(state, { 0: 'success' }, CONFIG, players), ruleCode('CARD_MISSING'));
  assert.throws(
    () => engine.executeMission(state, { 0: 'success', 3: 'betray' }, CONFIG, players),
    ruleCode('CARD_INVALID')
  );
  assert.throws(
    () => engine.executeMission({ ...state, phase: 'voting' }, { 0: 'success', 3: 'success' }, CONFIG, players),
    ruleCode('PHASE')
  );

  const resolved = engine.executeMission(state, { 0: 'success', 3: 'fail' }, CONFIG, players);
  assert.equal(resolved.missionResults[0], 'fail');
});

test('A3 assassination validates phase, actor, target and self-target', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'assassination' });

  assert.throws(() => engine.resolveAssassination(state, 3, players, 3), ruleCode('TARGET_SELF'));
  assert.throws(() => engine.resolveAssassination(state, 9, players, 3), ruleCode('TARGET_INVALID'));
  assert.throws(() => engine.resolveAssassination(state, 0, players, 0), ruleCode('ACTOR'));
  assert.throws(
    () => engine.resolveAssassination({ ...state, phase: 'finished' }, 0, players, 3),
    ruleCode('PHASE')
  );

  assert.equal(engine.resolveAssassination(state, 0, players, 3).winner, 'evil');
  assert.equal(engine.resolveAssassination(state, 1, players, 3).winner, 'good');
});

test('A3 mock and live paths are visibly distinct and single-seat', async () => {
  assert.equal(engine.buildBatchPrompt, undefined);
  assert.equal(engine.LlmManager.prototype.enqueueBatch, undefined);

  const players = makePlayers();
  const state = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const snapshot = engine.createPublicSnapshot(state, players);

  const mock = new engine.LlmManager({ mode: 'mock', mockDelayMs: 0 });
  const mockOutcome = await mock.requestSeat({ seatId: 1, action: 'vote', state, players, snapshot });
  assert.equal(mockOutcome.receipt.mode, 'mock');
  assert.equal(mockOutcome.receipt.model, 'mock:deterministic');
  assert.equal(mockOutcome.receipt.transport, 'in-process');

  const spy = new engine.SpyTransport(() =>
    JSON.stringify({ thoughts: 'spy', chat: null, action: { vote: true } })
  );
  const live = new engine.LlmManager({ transport: spy, mode: 'live', liveCooldownMs: 0 });
  const liveOutcome = await live.requestSeat({ seatId: 1, action: 'vote', state, players, snapshot });
  assert.equal(liveOutcome.receipt.mode, 'live');
  assert.equal(liveOutcome.receipt.model, 'spy:deterministic');
  assert.equal(liveOutcome.receipt.transport, 'spy');
  assert.equal(spy.requests.length, 1);
  assert.equal(spy.requests[0].seatId, 1);

  const missingKey = new engine.LlmManager({ mode: 'live', liveCooldownMs: 0 });
  await assert.rejects(
    missingKey.requestSeat({ seatId: 1, action: 'vote', state, players, snapshot }),
    /API Key missing/
  );
});
