import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const CONFIG = {
  playerCount: 5,
  specialRoles: ['merlin', 'assassin'],
  humanPlayerIndex: 0,
  useLakeOfAvalon: true,
};

function makePlayers() {
  const roles = ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion'];
  return roles.map((role, id) => ({
    id,
    name: `P${id}`,
    role,
    side: role === 'assassin' || role === 'minion' ? 'evil' : 'good',
    isAI: true,
    visibleTo: [],
    visibleLabels: {},
  }));
}

const allVotes = Object.fromEntries([0, 1, 2, 3, 4].map((id) => [id, true]));

async function withEngine(fn) {
  const server = await createServer({
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'error',
  });
  try {
    const gameLoop = await server.ssrLoadModule('/src/engine/gameLoop.ts');
    const lake = await server.ssrLoadModule('/src/engine/lake.ts');
    return await fn({ ...gameLoop, ...lake });
  } finally {
    await server.close();
  }
}

function playGoodMission(state, team, config, players, executeMission, proposeTeam, submitVotes) {
  const proposed = proposeTeam(state, team, players, state.leaderIndex);
  assert.equal(proposed.phase, 'voting');
  const approved = submitVotes(proposed, allVotes, config, players);
  assert.equal(approved.phase, 'mission');
  return executeMission(approved, Object.fromEntries(team.map((id) => [id, 'success'])), config, players);
}

test('third Good success with Lake enabled opens assassination instead of finishing', async () => {
  await withEngine(({ createInitialGameState, proposeTeam, submitVotes, executeMission, inspectPlayer, resolveAssassination }) => {
    const players = makePlayers();
    let state = createInitialGameState(CONFIG, players);

    // R1 and R2: two clean Good missions; the second resolution triggers Lake.
    state = playGoodMission(state, [0, 1], CONFIG, players, executeMission, proposeTeam, submitVotes);
    assert.equal(state.phase, 'proposing');
    assert.equal(state.goodWins, 1);
    state = playGoodMission(state, [0, 1, 2], CONFIG, players, executeMission, proposeTeam, submitVotes);
    assert.equal(state.phase, 'lake');
    assert.equal(state.goodWins, 2);
    assert.equal(state.evilWins, 0);

    // Resolve the required Lake turn without injecting the endgame state.
    assert.notEqual(state.lakeHolder, null);
    const target = state.lakeHolder === 0 ? 1 : 0;
    const inspected = inspectPlayer(state, target, players, state.lakeHolder);
    state = inspected.newState;
    assert.equal(state.phase, 'proposing');

    // R3: third Good success must be non-terminal while an Assassin is alive.
    state = playGoodMission(state, [0, 1], CONFIG, players, executeMission, proposeTeam, submitVotes);
    assert.equal(state.goodWins, 3);
    assert.equal(state.evilWins, 0);
    assert.equal(state.winner, null);
    assert.equal(state.phase, 'assassination');

    const finished = resolveAssassination(state, 0, players, 3);
    assert.equal(finished.phase, 'finished');
    assert.equal(finished.winner, 'evil');
  });
});
