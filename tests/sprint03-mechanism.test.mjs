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
    ...(await server.ssrLoadModule('/src/engine/setup.ts')),
  };
});

after(async () => {
  await server?.close();
});

const ROLES = ['merlin', 'loyal_servant', 'loyal_servant', 'assassin', 'minion'];

function makePlayers() {
  const players = ROLES.map((role, id) => ({
    id,
    name: `P${id}`,
    role,
    side: role === 'merlin' || role === 'loyal_servant' ? 'good' : 'evil',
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

function makeTrustMatrix() {
  return Array.from({ length: 5 }, (_, viewerId) =>
    Array.from({ length: 5 }, (_, targetId) => (viewerId === targetId ? 1 : 0.5))
  );
}

function makeState(overrides = {}) {
  return {
    matchId: 'sprint03-mechanism-match',
    round: 0,
    leaderIndex: 0,
    rejectCount: 0,
    proposedTeam: [2, 3],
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

test('repeated accusations approach but never reach zero; a defense raises trust', () => {
  const players = makePlayers();
  let matrix = makeTrustMatrix();

  for (let index = 0; index < 200; index += 1) {
    matrix = engine.applyPublicClaimToTrustMatrix(
      matrix,
      { actorId: 0, targetId: 3, kind: 'accuse' },
      players
    );
  }

  const settled = matrix[2][3];
  assert.ok(settled > 0, 'repeated public talk must never create exact zero certainty');
  assert.equal(settled, 0.01);
  assert.ok(matrix[4][3] > 0);

  const defended = engine.applyPublicClaimToTrustMatrix(
    matrix,
    { actorId: 1, targetId: 3, kind: 'defend' },
    players
  );
  assert.ok(defended[2][3] > settled, 'a later defense must restore belief');
  assert.ok(defended[4][3] > matrix[4][3]);
});

test('repeated defenses approach but never reach one; an accusation lowers trust', () => {
  const players = makePlayers();
  let matrix = makeTrustMatrix();

  for (let index = 0; index < 200; index += 1) {
    matrix = engine.applyPublicClaimToTrustMatrix(
      matrix,
      { actorId: 0, targetId: 3, kind: 'defend' },
      players
    );
  }

  const settled = matrix[2][3];
  assert.ok(settled < 1, 'repeated public talk must never create exact one certainty');
  assert.equal(settled, 0.99);

  const accused = engine.applyPublicClaimToTrustMatrix(
    matrix,
    { actorId: 1, targetId: 3, kind: 'accuse' },
    players
  );
  assert.ok(accused[2][3] < settled, 'a later accusation must reduce belief');
});

test('legal knowledge at zero or one stays locked', () => {
  const players = makePlayers();
  const matrix = makeTrustMatrix();
  matrix[1][3] = 0; // Merlin saw evil, or a Lake fact confirmed the side.
  matrix[2][3] = 1; // Evil ally vision, or a positive Lake fact.

  const accused = engine.applyPublicClaimToTrustMatrix(
    matrix,
    { actorId: 0, targetId: 3, kind: 'accuse' },
    players
  );
  assert.equal(accused[1][3], 0);
  assert.equal(accused[2][3], 1);

  const defended = engine.applyPublicClaimToTrustMatrix(
    matrix,
    { actorId: 0, targetId: 3, kind: 'defend' },
    players
  );
  assert.equal(defended[1][3], 0);
  assert.equal(defended[2][3], 1);

  const lakeFacts = {
    4: [{ kind: 'lake', targetId: 3, allegiance: 'good', round: 0 }],
  };
  const withLake = engine.applyPublicClaimToTrustMatrix(
    matrix,
    { actorId: 0, targetId: 3, kind: 'accuse' },
    players,
    lakeFacts
  );
  assert.equal(withLake[4][3], 0.5, 'a confirmed Lake fact also locks ordinary belief');
});

test('public acknowledgement is wording-identical for locked and ordinary trust', async () => {
  const players = makePlayers();
  const claimed = engine.recordPublicClaim(
    makeState({ phase: 'voting', proposedTeam: [4] }),
    { kind: 'accuse', actorId: 0, targetId: 3 },
    players
  );

  const withRow = (targetScore) => ({
    ...claimed,
    trustMatrix: claimed.trustMatrix.map((row, viewerId) =>
      viewerId === 2
        ? row.map((score, targetId) => (targetId === 3 ? targetScore : score))
        : [...row]
    ),
  });

  const run = async (state) => {
    const manager = new engine.LlmManager({
      mode: 'mock',
      mockDelayMs: 0,
      sleep: async () => {},
    });
    const outcome = await manager.requestSeat({
      seatId: 2,
      action: 'vote',
      state,
      players,
      snapshot: engine.createPublicSnapshot(state, players),
    });
    return outcome.data.chat;
  };

  const ordinary = await run(withRow(0.5));
  const locked = await run(withRow(1));

  assert.match(ordinary, /公開指控/);
  assert.match(ordinary, /P3/);
  assert.equal(ordinary, locked, 'the reply must not reveal private certainty');
  assert.doesNotMatch(ordinary, /確定判斷|確定|湖中|得知/);
});

test('claim update cannot create a private-certainty oracle in public output', () => {
  const players = makePlayers();
  const base = makeState({ phase: 'playing', publicClaims: [] });

  const locked = engine.applyPublicClaimToTrustMatrix(
    base.trustMatrix.map((row, viewerId) =>
      viewerId === 2 ? row.map((score, targetId) => (targetId === 3 ? 1 : score)) : [...row]
    ),
    { actorId: 0, targetId: 3, kind: 'accuse' },
    players
  );
  const ordinary = engine.applyPublicClaimToTrustMatrix(
    base.trustMatrix,
    { actorId: 0, targetId: 3, kind: 'accuse' },
    players
  );

  assert.equal(locked[2][3], 1, 'legal certainty stays locked');
  assert.ok(ordinary[2][3] < 0.5, 'ordinary belief moves');

  const lockedView = engine.createPublicSnapshot({ ...base, trustMatrix: locked }, players);
  const ordinaryView = engine.createPublicSnapshot({ ...base, trustMatrix: ordinary }, players);
  assert.deepEqual(lockedView, ordinaryView, 'hidden trust differences are not public');

  const serialized = JSON.stringify(lockedView);
  for (const hidden of ['trustMatrix', 'privateFacts', 'visibleLabels', 'role', 'side']) {
    assert.equal(serialized.includes(hidden), false, `public output leaked ${hidden}`);
  }
});
