import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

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
    ...(await server.ssrLoadModule('/src/engine/ai.ts')),
    ...(await server.ssrLoadModule('/src/engine/context.ts')),
    ...(await server.ssrLoadModule('/src/engine/llm.ts')),
    ...(await server.ssrLoadModule('/src/engine/LlmManager.ts')),
    ...(await server.ssrLoadModule('/src/engine/transport.ts')),
    ...(await server.ssrLoadModule('/src/engine/persona.ts')),
  };
});

after(async () => {
  await server?.close();
});

const ROLES = ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion'];

function makePlayers() {
  return ROLES.map((role, id) => ({
    id,
    name: `P${id}`,
    role,
    side: role === 'merlin' || role === 'loyal_servant' ? 'good' : 'evil',
    isAI: id !== 0,
    visibleTo: [],
    visibleLabels: {},
    persona: engine.personaForSeat(id),
  }));
}

function makeTrustMatrix() {
  const size = 5;
  const matrix = Array.from({ length: size }, (_, viewerId) =>
    Array.from({ length: size }, (_, targetId) => (viewerId === targetId ? 1 : 0.5))
  );
  // Seat 1 is bold (ember), seat 2 is cautious (veil). Both currently lean
  // toward trusting seats 3 and 4 enough to approve the same team.
  matrix[1][3] = 0.6;
  matrix[1][4] = 0.6;
  matrix[2][3] = 0.65;
  matrix[2][4] = 0.6;
  return matrix;
}

function makeState(overrides = {}) {
  return {
    matchId: 'public-claims-match',
    round: 0,
    leaderIndex: 2,
    rejectCount: 0,
    proposedTeam: [3, 4],
    votes: {},
    missionCards: [],
    missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
    phase: 'voting',
    goodWins: 0,
    evilWins: 0,
    lakeHolder: null,
    lakeHistory: [],
    winner: null,
    gameHistory: [],
    trustMatrix: makeTrustMatrix(),
    chatHistory: [],
    publicClaims: [],
    privateFacts: {},
    ...overrides,
  };
}

function closeTo(actual, expected, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} is not close to ${expected}`);
}

test('A2 a public accusation changes trust and flips one AI vote', () => {
  const players = makePlayers();
  const base = makeState();

  const emberVoteBefore = engine.aiVote(base, players[1], base.proposedTeam, players[1].persona);
  const veilVoteBefore = engine.aiVote(base, players[2], base.proposedTeam, players[2].persona);
  assert.equal(emberVoteBefore, true);
  assert.equal(veilVoteBefore, true);

  const after = engine.recordPublicClaim(
    base,
    { kind: 'accuse', actorId: 0, targetId: 3 },
    players
  );

  assert.equal(base.publicClaims.length, 0, 'the source state must not be mutated');
  assert.equal(after.publicClaims.length, 1);
  closeTo(after.trustMatrix[1][3], 0.488);
  closeTo(after.trustMatrix[2][3], 0.45);

  assert.equal(
    engine.aiVote(after, players[2], after.proposedTeam, players[2].persona),
    false,
    'the cautious seat must reject the accused team'
  );
  assert.equal(
    engine.aiVote(after, players[1], after.proposedTeam, players[1].persona),
    true,
    'the bold seat discounts the same accusation and keeps approving'
  );

  // Same state, different persona reaction is deterministic.
  assert.notEqual(
    engine.aiVote(after, players[1], after.proposedTeam, players[1].persona),
    engine.aiVote(after, players[2], after.proposedTeam, players[2].persona)
  );
});

test('A2 a public accusation changes the next proposal', () => {
  const players = makePlayers();
  const base = makeState();
  const before = engine.aiProposeTeam(base, 2, 2);
  const after = engine.recordPublicClaim(
    base,
    { kind: 'accuse', actorId: 0, targetId: 3 },
    players
  );
  const changed = engine.aiProposeTeam(after, 2, 2);

  assert.deepEqual(before, [2, 3]);
  assert.deepEqual(changed, [2, 4]);
  assert.ok(!changed.includes(3), 'the accused seat must drop out of the proposal');
  assert.notDeepEqual(changed, before);
});

test('A2 a public defense raises public trust', () => {
  const players = makePlayers();
  const base = makeState();
  const after = engine.recordPublicClaim(
    base,
    { kind: 'defend', actorId: 0, targetId: 3 },
    players
  );

  assert.ok(after.trustMatrix[2][3] > base.trustMatrix[2][3]);
  closeTo(after.trustMatrix[2][3], 0.85);
});

test('A2 claim prompt exposes only public names and kind, never private facts', () => {
  const players = makePlayers();
  const state = engine.recordPublicClaim(
    makeState(),
    { kind: 'accuse', actorId: 0, targetId: 3 },
    players
  );
  const snapshot = engine.createPublicSnapshot(state, players);

  assert.equal(Object.isFrozen(snapshot.publicClaims), true);
  assert.equal(Object.isFrozen(snapshot.publicClaims[0]), true);

  const prompt = engine.buildSeatPrompt(engine.createSeatContext(1, state, players, snapshot), 'vote');
  assert.match(prompt, /PUBLIC CLAIMS/);
  assert.match(prompt, /P0 公開指控 P3/);
  assert.doesNotMatch(prompt, /missionCards|trustMatrix|privateFacts/);
  assert.doesNotMatch(prompt, /刺客|Assassin/);
});

test('A2 the mock AI acknowledges the human claim without private knowledge', async () => {
  const players = makePlayers();
  const state = engine.recordPublicClaim(
    makeState(),
    { kind: 'accuse', actorId: 0, targetId: 3 },
    players
  );
  const snapshot = engine.createPublicSnapshot(state, players);
  const manager = new engine.LlmManager({ mode: 'mock', mockDelayMs: 0, sleep: async () => {} });

  const outcome = await manager.requestSeat({
    seatId: 2,
    action: 'vote',
    state,
    players,
    snapshot,
  });

  assert.match(outcome.data.chat, /公開指控/);
  assert.match(outcome.data.chat, /P3/);
  assert.doesNotMatch(outcome.data.chat, /刺客|梅林|邪惡|正義/);
});

test('A2 invalid public claims are rejected', () => {
  const players = makePlayers();
  const state = makeState();
  const code = (expected) => (error) => error?.code === expected;

  assert.throws(
    () => engine.recordPublicClaim(state, { kind: 'accuse', actorId: 99, targetId: 3 }, players),
    code('CLAIM_UNKNOWN')
  );
  assert.throws(
    () => engine.recordPublicClaim(state, { kind: 'accuse', actorId: 0, targetId: 99 }, players),
    code('CLAIM_UNKNOWN')
  );
  assert.throws(
    () => engine.recordPublicClaim(state, { kind: 'defend', actorId: 3, targetId: 3 }, players),
    code('CLAIM_SELF')
  );
  assert.throws(
    () => engine.recordPublicClaim(state, { kind: 'praise', actorId: 0, targetId: 3 }, players),
    code('CLAIM_INVALID')
  );
});
