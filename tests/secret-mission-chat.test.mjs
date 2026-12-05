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

function makePlayers(seatOneRole) {
  return ['loyal_servant', 'loyal_servant', 'loyal_servant', 'loyal_servant', 'loyal_servant'].map(
    (role, id) => ({
      id,
      name: `P${id}`,
      role: id === 1 ? seatOneRole : 'loyal_servant',
      side: id === 1 ? (seatOneRole === 'assassin' ? 'evil' : 'good') : 'good',
      isAI: id !== 0,
      visibleTo: [],
      visibleLabels: {},
      persona: engine.personaForSeat(id),
    })
  );
}

function makeTrustMatrix(size = 5) {
  return Array.from({ length: size }, (_, viewerId) =>
    Array.from({ length: size }, (_, targetId) => (viewerId === targetId ? 1 : 0.5))
  );
}

function makeState(overrides = {}) {
  return {
    matchId: 'secret-mission-chat-match',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [1, 2],
    votes: {},
    missionCards: [],
    missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
    phase: 'mission',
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

test('A1 public mission chat never encodes the true secret card', async () => {
  const manager = new engine.LlmManager({ mode: 'mock', mockDelayMs: 0, sleep: async () => {} });
  const state = makeState();
  const goodPlayers = makePlayers('loyal_servant');
  const evilPlayers = makePlayers('assassin');

  const good = await manager.requestSeat({
    seatId: 1,
    action: 'mission',
    state,
    players: goodPlayers,
  });
  const evil = await manager.requestSeat({
    seatId: 1,
    action: 'mission',
    state,
    players: evilPlayers,
  });

  // Counterfactual: only the secret role/side differs, so the private card
  // differs while every public fact and persona stays identical.
  assert.equal(good.data.action.mission, 'success');
  assert.equal(evil.data.action.mission, 'fail');
  assert.equal(
    good.data.chat,
    evil.data.chat,
    'public mission chat must be identical across different secret cards'
  );
  assert.doesNotMatch(good.data.chat, /成功|失敗|success|fail/i);
  assert.doesNotMatch(evil.data.chat, /成功|失敗|success|fail/i);
});

test('A1 a vote prompt for another seat contains no unpublished mission card', () => {
  const players = makePlayers('loyal_servant');
  const state = makeState({
    phase: 'voting',
    proposedTeam: [1, 2],
    // The card exists in the engine but has not been published to the table.
    missionCards: ['fail', 'success'],
    missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
    gameHistory: [],
  });

  const snapshot = engine.createPublicSnapshot(state, players);
  assert.equal('missionCards' in snapshot, false, 'the public view must omit mission cards');

  const prompt = engine.buildSeatPrompt(engine.createSeatContext(0, state, players, snapshot), 'vote');
  assert.doesNotMatch(prompt, /missionCards/);
  // The mission results line must still be pending, not the unpublished cards.
  assert.doesNotMatch(prompt, /Mission Results:.*(?:success|fail)/);
  assert.doesNotMatch(prompt, /\["?fail"?,\s*"?success"?\]/);
});
