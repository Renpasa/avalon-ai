import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

function makePlayers() {
  const roles = ['merlin', 'assassin', 'loyal_servant', 'loyal_servant', 'loyal_servant'];
  return roles.map((role, id) => ({
    id,
    name: `P${id}`,
    role,
    side: role === 'assassin' ? 'evil' : 'good',
    isAI: false,
    visibleTo: [],
    visibleLabels: {},
  }));
}

function makeState() {
  return {
    round: 2,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [],
    votes: {},
    missionCards: [],
    missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
    phase: 'lake',
    goodWins: 0,
    evilWins: 0,
    lakeHolder: 2,
    lakeHistory: [],
    winner: null,
    gameHistory: [],
    trustMatrix: [],
    chatHistory: [],
  };
}

test('non-holder cannot inspect (throws Not the lake holder and no state change)', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
  const { inspectPlayer } = await server.ssrLoadModule('/src/engine/lake.ts');
  await server.close();

  const state = makeState();
  const players = makePlayers();
  const before = structuredClone(state);

  assert.throws(() => inspectPlayer(state, 3, players, 1), /Not the lake holder/);
  assert.deepEqual(state, before);
  assert.equal(state.lakeHolder, 2);
  assert.deepEqual(state.lakeHistory, []);
  assert.equal(state.phase, 'lake');
});

test('holder can inspect and transfers lake', async () => {
  const server = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'error' });
  const { inspectPlayer } = await server.ssrLoadModule('/src/engine/lake.ts');
  await server.close();

  const state = makeState();
  const players = makePlayers();

  const result = inspectPlayer(state, 3, players, 2);
  assert.equal(result.allegiance, 'good');
  assert.equal(result.newState.lakeHolder, 3);
  assert.ok(result.newState.lakeHistory.includes(3));
  assert.equal(result.newState.phase, 'proposing');
});
