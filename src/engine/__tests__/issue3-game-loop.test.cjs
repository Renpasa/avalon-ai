const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

// Compile the actual repository engine into an isolated CommonJS directory.
// Run from any directory: pnpm exec node --test src/engine/__tests__/issue3-game-loop.test.cjs
const root = resolve(__dirname, '../../..');
const build = mkdtempSync(join(tmpdir(), 'avalon-issue3-'));
after(() => rmSync(build, { recursive: true, force: true }));
try {
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'),
    '--module', 'commonjs', '--target', 'ES2022', '--strict',
    '--skipLibCheck', '--outDir', build, '--rootDir', join(root, 'src'),
    join(root, 'src/engine/gameLoop.ts'),
  ], { cwd: root, stdio: 'inherit' });
} catch (error) {
  rmSync(build, { recursive: true, force: true });
  throw error; // A compiler/setup error is NOT behavioral RED.
}
const { createInitialGameState, proposeTeam, submitVotes, executeMission,
  resolveAssassination } = require(join(build, 'engine/gameLoop.js'));

function fixture(hasAssassin = true) {
  const roles = ['merlin', 'loyal_servant', 'loyal_servant',
    hasAssassin ? 'assassin' : 'minion', 'minion'];
  const players = roles.map((role, id) => ({ id, role,
    name: id === 3 ? 'You' : `AI-${id}`, side: id < 3 ? 'good' : 'evil',
    isAI: id !== 3, visibleTo: [], visibleLabels: {} }));
  const config = { playerCount: 5, specialRoles: hasAssassin ? ['merlin', 'assassin'] : ['merlin'],
    humanPlayerIndex: 3, useLakeOfAvalon: false };
  return { players, config, state: createInitialGameState(config, players) };
}
const allVotes = value => Object.fromEntries([0, 1, 2, 3, 4].map(id => [id, value]));
const sizes = [2, 3, 2, 3, 3]; // Five-player rules, independent of production constants.
function mission(f, success) {
  const { state, config, players } = f;
  assert.equal(state.phase, 'proposing');
  const size = sizes[state.round];
  const team = success ? [0, 1, 2].slice(0, size) : [3, 0, 1].slice(0, size);
  const submissions = Object.fromEntries(
    team.map(id => [id, !success && id === 3 ? 'fail' : 'success'])
  );
  const proposed = proposeTeam(state, team, players, state.leaderIndex);
  assert.equal(proposed.phase, 'voting');
  const approved = submitVotes(proposed, allVotes(true), config, players);
  assert.equal(approved.phase, 'mission');
  f.state = executeMission(approved, submissions, config, players);
  return f.state;
}
function threeSuccesses(f) {
  for (let i = 1; i <= 3; i++) {
    mission(f, true);
    assert.equal(f.state.goodWins, i);
    assert.equal(f.state.evilWins, 0);
    assert.deepEqual(f.state.missionResults.slice(0, i), Array(i).fill('success'));
    if (i < 3) {
      assert.equal(f.state.phase, 'proposing');
      assert.equal(f.state.winner, null);
    }
  }
  return f.state;
}
function assertAssassination(state) {
  assert.deepEqual({ phase: state.phase, winner: state.winner },
    { phase: 'assassination', winner: null },
    'third Good success must open assassination without a winner');
}

test('AC1: three successful missions with Assassin and Merlin do not end the game', () => {
  assertAssassination(threeSuccesses(fixture()));
});
for (const [target, winner, label] of [[0, 'evil', 'Merlin'], [1, 'good', 'non-Merlin']]) {
  test(`AC2: actual third-success path then ${label} target awards ${winner}`, () => {
    const f = fixture();
    const pending = threeSuccesses(f);
    // Assert this prerequisite even for the miss: a premature Good win is NOT a pass.
    assertAssassination(pending);
    const final = resolveAssassination(pending, target, f.players, 3);
    assert.equal(final.phase, 'finished');
    assert.equal(final.winner, winner);
    assert.equal(final.goodWins, 3);
    assert.equal(final.evilWins, 0);
  });
}
test('AC3: without Assassin, three successful missions finish with Good', () => {
  const final = threeSuccesses(fixture(false));
  assert.equal(final.phase, 'finished');
  assert.equal(final.winner, 'good');
});
test('AC3: three failed missions finish with Evil even with Assassin', () => {
  const f = fixture();
  for (let i = 1; i <= 3; i++) {
    mission(f, false);
    assert.equal(f.state.evilWins, i);
    assert.equal(f.state.goodWins, 0);
    assert.deepEqual(f.state.missionResults.slice(0, i), Array(i).fill('fail'));
    if (i < 3) {
      assert.equal(f.state.phase, 'proposing');
      assert.equal(f.state.winner, null);
    }
  }
  assert.equal(f.state.phase, 'finished');
  assert.equal(f.state.winner, 'evil');
});
test('AC3: fifth consecutive rejected proposal finishes with Evil, not earlier', () => {
  const f = fixture();
  for (let i = 1; i <= 5; i++) {
    const proposed = proposeTeam(f.state, [0, 1], f.players, f.state.leaderIndex);
    assert.equal(proposed.phase, 'voting');
    f.state = submitVotes(proposed, allVotes(false), f.config, f.players);
    assert.equal(f.state.rejectCount, i);
    if (i < 5) {
      assert.equal(f.state.phase, 'proposing');
      assert.equal(f.state.winner, null);
    }
  }
  assert.equal(f.state.phase, 'finished');
  assert.equal(f.state.winner, 'evil');
});
