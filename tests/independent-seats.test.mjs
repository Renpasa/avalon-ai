import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const CONFIG = {
  playerCount: 5,
  specialRoles: ['merlin', 'assassin'],
  humanPlayerIndex: 0,
  useLakeOfAvalon: true,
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
    ...(await server.ssrLoadModule('/src/engine/lake.ts')),
    ...(await server.ssrLoadModule('/src/engine/ai.ts')),
    ...(await server.ssrLoadModule('/src/engine/llm.ts')),
    ...(await server.ssrLoadModule('/src/engine/context.ts')),
    ...(await server.ssrLoadModule('/src/engine/setup.ts')),
    ...(await server.ssrLoadModule('/src/engine/persona.ts')),
    ...(await server.ssrLoadModule('/src/engine/LlmManager.ts')),
    ...(await server.ssrLoadModule('/src/engine/transport.ts')),
  };
});

after(async () => {
  await server?.close();
});

function makePlayers(roles = ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion']) {
  const players = roles.map((role, id) => ({
    id,
    name: `P${id}`,
    role,
    side: role === 'merlin' || role === 'loyal_servant' || role === 'percival' ? 'good' : 'evil',
    isAI: id !== 0,
    visibleTo: [],
    visibleLabels: {},
    persona: engine.personaForSeat(id),
  }));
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

test('A1 public snapshot is frozen and contains no hidden fields', () => {
  const players = makePlayers();
  const state = makeState({ proposedTeam: [0, 1], phase: 'voting' });
  const snapshot = engine.createPublicSnapshot(state, players);

  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.players), true);
  assert.equal(Object.isFrozen(snapshot.players[0]), true);
  assert.equal(Object.isFrozen(snapshot.proposedTeam), true);

  const serialized = JSON.stringify(snapshot);
  for (const hidden of ['role', 'side', 'visibleLabels', 'visibleTo', 'trustMatrix', 'privateFacts', 'missionCards']) {
    assert.equal(serialized.includes(hidden), false, `public snapshot leaked ${hidden}`);
  }
  assert.equal('votes' in snapshot, false, 'unannounced votes must not be in the snapshot');
  assert.equal('role' in snapshot.players[3], false);
  assert.throws(() => {
    snapshot.round = 9;
  }, TypeError);
});

test('A1 seat context exposes only the seat role, legal vision, own trust row and own facts', () => {
  const players = makePlayers();
  const state = makeState({ trustMatrix: engine.initializeTrustMatrix(players) });
  const snapshot = engine.createPublicSnapshot(state, players);

  const loyal = engine.createSeatContext(1, state, players, snapshot);
  assert.equal(loyal.role, 'loyal_servant');
  assert.deepEqual(loyal.visible, []);
  assert.equal(loyal.privateFacts.length, 0);
  assert.equal(loyal.public, snapshot);
  assert.equal(JSON.stringify(loyal).includes('assassin'), false, 'loyal context must not contain another role');
  assert.equal(JSON.stringify(loyal).includes('merlin'), false);

  const assassin = engine.createSeatContext(3, state, players, snapshot);
  assert.equal(assassin.role, 'assassin');
  assert.deepEqual(assassin.visible.map((seen) => seen.id), [4]);
  assert.equal(assassin.visible[0].label, '同伴 (Ally)');
  assert.equal(assassin.trust.find((entry) => entry.id === 4).score, 1.0);
  assert.equal(assassin.trust.find((entry) => entry.id === 1).score, 0.0);
});

test('A1 spy transport captures one authorized payload per seat', async () => {
  const spy = new engine.SpyTransport(() =>
    JSON.stringify({ thoughts: 'spy', chat: null, action: { vote: true } })
  );
  const manager = new engine.LlmManager({
    transport: spy,
    mode: 'live',
    liveCooldownMs: 0,
  });
  const players = makePlayers();
  const state = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const snapshot = engine.createPublicSnapshot(state, players);

  const loyal = await manager.requestSeat({ seatId: 1, action: 'vote', state, players, snapshot });
  const assassin = await manager.requestSeat({ seatId: 3, action: 'vote', state, players, snapshot });

  assert.equal(spy.requests.length, 2);
  assert.deepEqual(spy.requests.map((request) => request.seatId), [1, 3]);
  assert.equal(spy.requests.every((request) => request.route === 'live'), true);
  assert.equal(spy.requests.every((request) => request.model === 'spy:deterministic'), true);
  assert.equal(loyal.receipt.transport, 'spy');
  assert.notEqual(spy.requests[0].prompt, spy.requests[1].prompt);
  assert.match(spy.requests[1].prompt, /YOUR ROLE: 刺客/);
  assert.doesNotMatch(spy.requests[0].prompt, /刺客/);
  assert.doesNotMatch(spy.requests[0].prompt, /梅林 \(Merlin\)/);
  assert.equal(assassin.data.action.vote, true);
});

test('A1 negative control: another seat hidden role/memory cannot change this seat payload or decision', async () => {
  const spy = new engine.SpyTransport(() =>
    JSON.stringify({ thoughts: 'spy', chat: null, action: { vote: true } })
  );
  const manager = new engine.LlmManager({
    transport: spy,
    mode: 'live',
    liveCooldownMs: 0,
  });

  const players = makePlayers();
  const state = makeState({ phase: 'voting', proposedTeam: [0, 1] });
  const snapshot = engine.createPublicSnapshot(state, players);

  await manager.requestSeat({ seatId: 1, action: 'vote', state, players, snapshot });
  const originalPrompt = spy.requests[0].prompt;
  const originalDecision = engine.aiVote(state, players[1], state.proposedTeam, players[1].persona);
  const originalContext = engine.createSeatContext(1, state, players, snapshot);

  // Mutate another seat's hidden role and that other seat's private memory.
  spy.reset();
  const mutatedPlayers = players.map((player) => ({ ...player }));
  mutatedPlayers[4].role = 'assassin';
  mutatedPlayers[4].side = 'evil';
  for (const player of mutatedPlayers) {
    const visibility = engine.calculateVisibility(player, mutatedPlayers);
    player.visibleTo = visibility.canSee;
    player.visibleLabels = visibility.labels;
  }
  const mutatedState = makeState({
    phase: 'voting',
    proposedTeam: [0, 1],
    trustMatrix: engine.initializeTrustMatrix(mutatedPlayers),
    privateFacts: {
      4: [{ kind: 'lake', targetId: 0, allegiance: 'evil', round: 2 }],
    },
  });
  const mutatedSnapshot = engine.createPublicSnapshot(mutatedState, mutatedPlayers);

  await manager.requestSeat({
    seatId: 1,
    action: 'vote',
    state: mutatedState,
    players: mutatedPlayers,
    snapshot: mutatedSnapshot,
  });
  const mutatedPrompt = spy.requests[0].prompt;
  const mutatedDecision = engine.aiVote(
    mutatedState,
    mutatedPlayers[1],
    mutatedState.proposedTeam,
    mutatedPlayers[1].persona
  );
  const mutatedContext = engine.createSeatContext(1, mutatedState, mutatedPlayers, mutatedSnapshot);

  assert.equal(mutatedPrompt, originalPrompt, 'provider-bound payload must be invariant');
  assert.equal(mutatedDecision, originalDecision, 'decision inputs must be invariant');
  assert.deepEqual(mutatedContext, originalContext);
});

test('A1/A2 no batch path exists and every request is single-seat', () => {
  assert.equal(engine.buildBatchPrompt, undefined);
  assert.equal(engine.LlmManager.prototype.enqueueBatch, undefined);
  assert.equal(engine.BatchLLMResponse, undefined);
});

test('A2 confirmed Lake fact persists across later mission trust updates and stays with the holder', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'lake', round: 2, lakeHolder: 2 });

  const inspected = engine.inspectPlayer(state, 3, players, 2);
  assert.equal(inspected.allegiance, 'evil');
  assert.equal(inspected.newState.trustMatrix[2][3], 0);

  const updatedMatrix = engine.applyActionToTrustMatrix(
    inspected.newState.trustMatrix,
    { type: 'mission', round: 2, team: [0, 3], fails: 0, successes: 2 },
    players,
    inspected.newState.privateFacts
  );

  assert.equal(updatedMatrix[2][3], 0, 'holder confirmed fact must survive a later mission');
  assert.equal(updatedMatrix[0][3] > 0.5, true, 'other viewers still update from public outcomes');

  const holderContext = engine.createSeatContext(
    2,
    { ...inspected.newState, trustMatrix: updatedMatrix },
    players
  );
  const otherContext = engine.createSeatContext(
    0,
    { ...inspected.newState, trustMatrix: updatedMatrix },
    players
  );

  assert.equal(holderContext.privateFacts.length, 1);
  assert.equal(otherContext.privateFacts.length, 0);
  assert.equal(holderContext.memory.some((line) => line.includes('僅你得知')), true);
  assert.equal(otherContext.memory.some((line) => line.includes('僅你得知')), false);
});

test('A2 new match resets all private memory', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'lake', round: 2, lakeHolder: 2 });
  const inspected = engine.inspectPlayer(state, 3, players, 2).newState;
  assert.equal(inspected.privateFacts[2].length, 1);

  const fresh = engine.createInitialGameState(CONFIG, players);
  assert.deepEqual(fresh.privateFacts, {});
  assert.equal(fresh.privateFacts?.[2], undefined);
  assert.equal(engine.createSeatContext(2, fresh, players).privateFacts.length, 0);
});

test('A2 personas change deterministic decisions and seat memory evolves across turns', () => {
  const players = makePlayers();
  const matrix = makeTrustMatrix();
  matrix[1][0] = 0.55;
  matrix[1][2] = 0.55;
  const state = makeState({
    phase: 'mission',
    proposedTeam: [0, 2],
    round: 0,
    trustMatrix: matrix,
  });

  const cautious = engine.PERSONAS.find((persona) => persona.caution >= 0.9);
  const bold = engine.PERSONAS.find((persona) => persona.caution <= 0.2);

  // Average trust 0.55 sits between the two persona thresholds.
  assert.equal(engine.aiVote(state, players[1], [0, 2], cautious), false);
  assert.equal(engine.aiVote(state, players[1], [0, 2], bold), true);
  assert.equal(engine.aiVote(state, players[1], [0, 2], cautious), false, 'deterministic');
  assert.equal(engine.aiVote(state, players[1], [0, 2], bold), true, 'deterministic');

  const assassinTargetBold = engine.aiAssassinate(state, players[3], players, bold);
  const assassinTargetCautious = engine.aiAssassinate(state, players[3], players, cautious);
  assert.notEqual(assassinTargetBold, assassinTargetCautious);
  assert.notEqual(assassinTargetBold, 4, 'must not target a legally known ally');

  const earlyState = makeState({ phase: 'proposing', round: 0, proposedTeam: [3] });
  assert.equal(engine.aiPlayCard(earlyState, players[3], cautious), 'success');
  assert.equal(engine.aiPlayCard(earlyState, players[3], bold), 'fail');
  assert.equal(engine.aiPlayCard({ ...earlyState, evilWins: 2 }, players[3], cautious), 'fail');
  assert.equal(engine.aiPlayCard({ ...earlyState, evilWins: 0 }, players[1], cautious), 'success');

  const before = engine.createSeatContext(1, state, players);
  const after = engine.createSeatContext(
    1,
    {
      ...state,
      gameHistory: [
        { type: 'propose', round: 0, leaderId: 0, team: [0, 2] },
        { type: 'vote', round: 0, proposedTeam: [0, 2], votes: { 0: true, 1: true, 2: true, 3: false, 4: false } },
      ],
    },
    players
  );
  assert.ok(after.memory.length > before.memory.length);
  assert.ok(after.memory.length <= 6, 'memory must stay compact');
});

test('A2 fallback assassination never derives from another seat hidden role', () => {
  const players = makePlayers();
  const state = makeState({ phase: 'assassination' });
  const persona = engine.PERSONAS[0];

  const first = engine.aiAssassinate(state, players[3], players, persona);

  const mutated = players.map((player) => ({ ...player }));
  mutated[1].role = 'merlin';
  mutated[1].side = 'good';
  const second = engine.aiAssassinate(state, mutated[3], mutated, persona);

  assert.equal(first, second);
  assert.equal(first < 0 || first === 4, false);
});
