import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'vite';

const ROOT = new URL('..', import.meta.url).pathname;
const MULTIPLAYER_DIR = join(ROOT, 'src/multiplayer');

function sourceFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
    .map((name) => join(dir, name));
}

const multiplayerSource = sourceFiles(MULTIPLAYER_DIR)
  .map((path) => readFileSync(path, 'utf8'))
  .join('\n');
const setupSource = readFileSync(join(ROOT, 'src/components/SetupScreen.tsx'), 'utf8');
const appSource = readFileSync(join(ROOT, 'src/App.tsx'), 'utf8');
const allSource = `${multiplayerSource}\n${setupSource}\n${appSource}`;

const REQUIRED_TESTIDS = [
  'friends-entry',
  'friends-create',
  'friends-join-code',
  'friends-name',
  'friends-join',
  'friends-room-code',
  'friends-ready',
  'friends-start',
  'friends-role',
  'friends-confirm-role',
  'friends-phase',
  'friends-propose',
  'friends-vote-approve',
  'friends-vote-reject',
  'friends-mission-success',
  'friends-mission-fail',
  'friends-lake-target',
  'friends-assassinate',
  'friends-chat-input',
  'friends-chat-send',
  'friends-claim-accuse',
  'friends-claim-defend',
  'friends-replay',
  'friends-waiting',
];

test('every frozen friends data-testid exists in the UI source', () => {
  for (const testId of REQUIRED_TESTIDS) {
    assert.equal(
      allSource.includes(`data-testid="${testId}"`) || allSource.includes(testId),
      true,
      `missing data-testid ${testId}`
    );
  }
  assert.match(allSource, /data-testid=\{`friends-seat-\$\{[^}]+\}`\}/);
  assert.match(appSource, /MultiplayerApp/);
  assert.match(setupSource, /data-testid="friends-entry"/);
});

test('friends UI only talks to the local room server and mock mode', () => {
  assert.match(multiplayerSource, /http:\/\/127\.0\.0\.1:3101/);
  assert.match(multiplayerSource, /VITE_ROOM_SERVER/);
  for (const forbidden of [
    'generativelanguage',
    '@google/generative-ai',
    'GoogleTransport',
    'generateContent',
    'apiKey',
    'API_KEY',
    'https://',
  ]) {
    assert.equal(
      multiplayerSource.includes(forbidden),
      false,
      `friends UI must not reference ${forbidden}`
    );
  }
  assert.equal(/fetch\(\s*['"`]https?:/.test(multiplayerSource), false);
});

test('friends UI keeps the bounded snapshot contract', () => {
  assert.match(multiplayerSource, /avalon\.sprint03\.room/);
  assert.match(multiplayerSource, /setInterval\([\s\S]*?1000/);
  assert.match(multiplayerSource, /expectedRevision/);
  assert.match(multiplayerSource, /confirm-role/);
  assert.match(multiplayerSource, /'vote'/);
  assert.match(multiplayerSource, /'mission'/);
  assert.match(multiplayerSource, /assassinate/);
  assert.match(multiplayerSource, /classic/);
});

test('entry, lobby and finale UI expose seat scale and server-timed arena controls', () => {
  const entrySource = readFileSync(join(MULTIPLAYER_DIR, 'EntryScreen.tsx'), 'utf8');
  const lobbySource = readFileSync(join(MULTIPLAYER_DIR, 'LobbyScreen.tsx'), 'utf8');
  const finaleSource = readFileSync(join(MULTIPLAYER_DIR, 'FinaleScreen.tsx'), 'utf8');
  const routerSource = readFileSync(join(MULTIPLAYER_DIR, 'MultiplayerApp.tsx'), 'utf8');
  const apiSource = readFileSync(join(MULTIPLAYER_DIR, 'api.ts'), 'utf8');

  assert.match(entrySource, /\[5, 7, 10, 12\]\.map/);
  assert.match(entrySource, /data-testid=\{`friends-seats-\$\{count\}`\}/);
  assert.match(entrySource, /createRoom\(name, mode, seats\)/);
  assert.match(lobbySource, /snapshot\.playerCount/);
  assert.match(lobbySource, /snapshot\.variantLabel/);

  for (const testId of [
    'friends-finale',
    'friends-finale-timer',
    'friends-finale-waiting',
    'friends-finale-result',
  ]) {
    assert.ok(finaleSource.includes(testId), `missing ${testId}`);
  }
  assert.match(finaleSource, /friends-finale-cell-\$\{x\}-\$\{y\}/);
  assert.match(finaleSource, /friends-finale-protect-\$\{seatId\}/);
  assert.match(finaleSource, /friends-finale-attempt-\$\{seatId\}/);
  assert.match(finaleSource, /remainingMs/);
  assert.match(finaleSource, /finale-move/);
  assert.match(finaleSource, /finale-protect/);
  assert.match(finaleSource, /finale-attempt/);
  assert.match(routerSource, /snapshot\.finale/);
  assert.match(apiSource, /canFinaleMove/);
  assert.match(apiSource, /canFinaleProtect/);
  assert.match(apiSource, /canFinaleAttempt/);
});

test('stale-revision retry only repeats a still-legal action', async () => {
  const server = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  try {
    const api = await server.ssrLoadModule('/src/multiplayer/api.ts');
    const actions = {
      canPropose: false,
      canVote: false,
      canPlayMission: false,
      canLake: false,
      canAssassinate: false,
      canConfirmRole: false,
      canClaim: false,
      canChat: false,
      canReplay: false,
      canStart: false,
      requiredTeamSize: 2,
      humanSeats: 2,
      waitingFor: [],
    };
    const allowed = [
      ['canConfirmRole', 'confirm-role'],
      ['canPropose', 'propose'],
      ['canVote', 'vote'],
      ['canPlayMission', 'mission'],
      ['canLake', 'lake'],
      ['canAssassinate', 'assassinate'],
      ['canClaim', 'claim'],
      ['canChat', 'chat'],
    ];
    for (const [, type] of allowed) {
      assert.equal(api.isActionPermitted(actions, type), false, `${type} must be blocked`);
    }
    for (const [permission, type] of allowed) {
      assert.equal(
        api.isActionPermitted({ ...actions, [permission]: true }, type),
        true,
        `${type} must be retried when still permitted`
      );
    }
    assert.equal(api.isActionPermitted(actions, 'unknown'), false);
  } finally {
    await server.close();
  }

  const routerSource = readFileSync(join(MULTIPLAYER_DIR, 'MultiplayerApp.tsx'), 'utf8');
  const apiSource = readFileSync(join(MULTIPLAYER_DIR, 'api.ts'), 'utf8');
  assert.match(apiSource, /export function isActionPermitted/);
  assert.match(routerSource, /isActionPermitted\(fresh\.permittedActions, type\)/);
  assert.ok(
    (routerSource.match(/sendAction\(/g) ?? []).length >= 2,
    'a stale action must be retried once with a fresh revision'
  );
});
