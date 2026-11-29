import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const CONFIG = {
  playerCount: 5,
  specialRoles: [],
  humanPlayerIndex: 0,
  useLakeOfAvalon: true,
};

// 5 players: 0=good, 1=evil (target), 2=good lake holder, 3=good, 4=good.
function makePlayers() {
  const roles = ['loyal_servant', 'assassin', 'loyal_servant', 'loyal_servant', 'loyal_servant'];
  return roles.map((role, id) => ({
    id,
    name: `P${id}`,
    role,
    side: role === 'assassin' ? 'evil' : 'good',
    isAI: true,
    visibleTo: [],
    visibleLabels: {},
  }));
}

// Neutral matrix: 0.5 for others, 1.0 for self. This makes the private
// lake knowledge the only thing that can move the holder's target score.
function makeTrustMatrix(size = 5) {
  return Array.from({ length: size }, (_, viewerId) =>
    Array.from({ length: size }, (_, targetId) => (viewerId === targetId ? 1 : 0.5))
  );
}

function makeState(overrides = {}) {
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
    trustMatrix: makeTrustMatrix(),
    chatHistory: [],
    ...overrides,
  };
}

async function withModules(fn) {
  const server = await createServer({
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'error',
  });
  try {
    const lake = await server.ssrLoadModule('/src/engine/lake.ts');
    const ai = await server.ssrLoadModule('/src/engine/ai.ts');
    const llm = await server.ssrLoadModule('/src/engine/llm.ts');
    return await fn({ ...lake, ...ai, ...llm });
  } finally {
    await server.close();
  }
}

test('1. good holder inspecting evil target records private trust only in its own row; lake event stays public', async () => {
  await withModules(({ inspectPlayer }) => {
    const state = makeState();
    const players = makePlayers();
    const rowsBefore = structuredClone(state.trustMatrix);

    const result = inspectPlayer(state, 1, players, 2);

    // Private knowledge lands in the holder's row only.
    assert.equal(
      result.newState.trustMatrix[2][1],
      0,
      'holder trust for verified-evil target must be 0'
    );

    // No other entry in the holder's row changed.
    for (let targetId = 0; targetId < players.length; targetId++) {
      if (targetId === 1) continue;
      assert.equal(
        result.newState.trustMatrix[2][targetId],
        rowsBefore[2][targetId],
        `holder trust for player ${targetId} must be unchanged`
      );
    }

    // Every other viewer's row is unchanged.
    for (let viewerId = 0; viewerId < players.length; viewerId++) {
      if (viewerId === 2) continue;
      assert.deepEqual(
        result.newState.trustMatrix[viewerId],
        rowsBefore[viewerId],
        `viewer ${viewerId} must not inherit the holder's private knowledge`
      );
    }

    // Public history receives only the lake action facts.
    const event = result.newState.gameHistory[result.newState.gameHistory.length - 1];
    assert.deepEqual(event, { type: 'lake', round: 2, holderId: 2, targetId: 1 });
    assert.equal('allegiance' in event, false, 'public lake event must not expose allegiance');
  });
});

test('2. holder uses private knowledge in a later AI proposal and prompt, without leaking to other players', async () => {
  await withModules(({ inspectPlayer, aiProposeTeam, buildSinglePrompt }) => {
    const state = makeState();
    const players = makePlayers();

    const result = inspectPlayer(state, 1, players, 2);
    const updated = result.newState;

    // Holder (2) is now the leader and must propose 3 players.
    const proposal = aiProposeTeam(updated, 2, 3);
    assert.equal(
      proposal.includes(1),
      false,
      `verified-evil target 1 must not be proposed, got [${proposal.join(', ')}]`
    );
    assert.equal(
      proposal.includes(3),
      true,
      `a same-side candidate (3) must be proposed, got [${proposal.join(', ')}]`
    );

    // Only the holder's prompt shows the updated private score.
    const holderPrompt = buildSinglePrompt(players[2], updated, 'propose', players, CONFIG);
    assert.match(holderPrompt, /P1: 0\.00/);

    const otherPrompt = buildSinglePrompt(players[0], updated, 'propose', players, CONFIG);
    assert.match(otherPrompt, /P1: 0\.50/);
    assert.doesNotMatch(otherPrompt, /P1: 0\.00/);
  });
});

test('3. invalid lake controls throw and leave the original state byte-for-byte unchanged', async () => {
  await withModules(({ inspectPlayer }) => {
    const players = makePlayers();

    const cases = [
      {
        label: 'self target',
        state: makeState({ lakeHolder: 2 }),
        targetId: 2,
        actorId: 2,
        error: /Invalid lake target/,
      },
      {
        label: 'previously inspected target',
        state: makeState({ lakeHolder: 2, lakeHistory: [3] }),
        targetId: 3,
        actorId: 2,
        error: /Invalid lake target/,
      },
      {
        label: 'non-lake phase',
        state: makeState({ phase: 'proposing' }),
        targetId: 1,
        actorId: 2,
        error: /Not in lake phase/,
      },
      {
        label: 'disabled lake (no holder)',
        state: makeState({ lakeHolder: null }),
        targetId: 1,
        actorId: 2,
        error: /Not the lake holder/,
      },
    ];

    for (const { label, state, targetId, actorId, error } of cases) {
      const before = structuredClone(state);
      assert.throws(() => inspectPlayer(state, targetId, players, actorId), error, label);
      assert.deepEqual(state, before, `${label} must not mutate state`);
    }
  });
});

test('4. legal inspection preserves allegiance result, lake transfer and public event', async () => {
  await withModules(({ inspectPlayer }) => {
    const state = makeState();
    const players = makePlayers();

    const result = inspectPlayer(state, 0, players, 2);

    assert.equal(result.allegiance, 'good');
    assert.equal(result.newState.lakeHolder, 0);
    assert.deepEqual(result.newState.lakeHistory, [0]);
    assert.equal(result.newState.phase, 'proposing');
    assert.deepEqual(result.newState.gameHistory, [
      { type: 'lake', round: 2, holderId: 2, targetId: 0 },
    ]);
  });
});
