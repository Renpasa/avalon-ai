import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let http;
let LlmManager;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  http = await vite.ssrLoadModule('/src/server/http.ts');
  ({ LlmManager } = await vite.ssrLoadModule('/src/engine/LlmManager.ts'));
});

after(async () => {
  await vite?.close();
});

let actionSequence = 0;

function nextActionId() {
  actionSequence += 1;
  return `action-${actionSequence}`;
}

async function snap(ctx, seatId = 0) {
  return ctx.store.getSnapshot(ctx.roomId, seatId, ctx.members[seatId].token);
}

async function act(ctx, seatId, type, payload, actionId = nextActionId(), extra = {}) {
  const current = await snap(ctx, seatId);
  return ctx.store.act(ctx.roomId, {
    seat: seatId,
    token: ctx.members[seatId].token,
    actionId,
    type,
    payload,
    expectedRevision: current.revision,
    ...extra,
  });
}

async function createHumanRoom(store, prefix = 'S') {
  const host = await store.createRoom({ name: `${prefix}0` });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < 5; index += 1) {
    const joined = await store.joinRoom(host.joinCode, { name: `${prefix}${index}` });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const ctx = { store, roomId: host.roomId, members };
  await confirmAll(ctx);
  return ctx;
}

async function confirmAll(ctx) {
  for (const member of ctx.members) {
    await act(ctx, member.seatId, 'confirm-role', {});
  }
}

async function createMixedRoom(store) {
  const host = await store.createRoom({ name: 'Human-A' });
  const joined = await store.joinRoom(host.joinCode, { name: 'Human-B' });
  const members = [
    { seatId: 0, token: host.token },
    { seatId: 1, token: joined.token },
  ];
  await store.setReady(host.roomId, 0, host.token, true);
  await store.setReady(host.roomId, 1, joined.token, true);
  await store.startRoom(host.roomId, 0, host.token);
  const ctx = { store, roomId: host.roomId, members };
  await confirmAll(ctx);
  return ctx;
}

async function roleInventory(ctx) {
  const inventory = new Map();
  for (const member of ctx.members) {
    const view = await snap(ctx, member.seatId);
    inventory.set(member.seatId, {
      role: view.private.role,
      side: view.private.side,
    });
  }
  return inventory;
}

async function driveToFinished(ctx, maxSteps = 400) {
  const humanSeats = new Set(ctx.members.map((member) => member.seatId));
  for (let step = 0; step < maxSteps; step += 1) {
    const view = await snap(ctx, 0);
    if (view.phase === 'finished') return view;
    const gamePhase = view.public.phase;
    const publicState = view.public;

    if (gamePhase === 'proposing') {
      const leader = publicState.leaderIndex;
      assert.ok(humanSeats.has(leader), 'an AI leader should already have proposed');
      const leaderView = await snap(ctx, leader);
      assert.equal(leaderView.permittedActions.canPropose, true);
      const required = leaderView.permittedActions.requiredTeamSize;
      const team = Array.from({ length: required }, (_, index) => index);
      await act(ctx, leader, 'propose', { team });
      continue;
    }

    if (gamePhase === 'voting') {
      for (const member of ctx.members) {
        const memberView = await snap(ctx, member.seatId);
        if (memberView.permittedActions.canVote) {
          await act(ctx, member.seatId, 'vote', { approve: true });
        }
      }
      continue;
    }

    if (gamePhase === 'mission') {
      for (const seatId of publicState.proposedTeam) {
        if (!humanSeats.has(seatId)) continue;
        const memberView = await snap(ctx, seatId);
        if (!memberView.permittedActions.canPlayMission) continue;
        const card = memberView.private.side === 'good' ? 'success' : 'fail';
        await act(ctx, seatId, 'mission', { card });
      }
      continue;
    }

    if (gamePhase === 'lake') {
      const holder = publicState.lakeHolder;
      assert.ok(humanSeats.has(holder), 'an AI Lake holder should already have acted');
      const target = [0, 1, 2, 3, 4].find(
        (seatId) => seatId !== holder && !publicState.lakeHistory.includes(seatId)
      );
      await act(ctx, holder, 'lake', { targetId: target });
      continue;
    }

    if (gamePhase === 'assassination') {
      const inventory = await roleInventory(ctx);
      const assassin = [...inventory.entries()].find(([, value]) => value.role === 'assassin');
      assert.ok(assassin, 'an AI Assassin should already have acted');
      const target = ctx.members.find((member) => member.seatId !== assassin[0]).seatId;
      await act(ctx, assassin[0], 'assassinate', { targetId: target });
      continue;
    }

    throw new Error(`Unexpected game phase ${String(gamePhase)}`);
  }
  throw new Error('Match did not finish within the step budget');
}

function fastStore(options = {}) {
  return room.createRoomStore({ rateLimitMax: 100_000, ...options });
}

test('public snapshot has no role, side, vote, card or private fact', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);

  let view = await snap(ctx);
  assert.equal(view.phase, 'playing');
  let serialized = JSON.stringify(view.public);
  for (const hidden of ['role', 'side', 'privateFacts', 'trustMatrix', 'visibleLabels']) {
    assert.equal(serialized.includes(hidden), false, `public view leaked ${hidden}`);
  }

  const leader = view.public.leaderIndex;
  await act(ctx, leader, 'propose', { team: [0, 1] });
  view = await snap(ctx);
  assert.equal(view.public.phase, 'voting');
  serialized = JSON.stringify(view.public);
  assert.equal(serialized.includes('"votes"'), false);
  assert.equal(serialized.includes('"cards"'), false);
  assert.equal(serialized.includes('"missionCards"'), false);
  assert.equal(view.public.pending.ballots, 5);
});

test("two seats receive different private views; neither can see the other's role", async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);

  const first = await snap(ctx, 0);
  const second = await snap(ctx, 1);

  assert.equal(first.private.seatId, 0);
  assert.equal(second.private.seatId, 1);
  assert.equal(first.private.name, 'S0');
  assert.equal(second.private.name, 'S1');
  assert.ok(first.private.role);
  assert.ok(second.private.role);
  assert.equal(first.private.allRoles, undefined);
  assert.equal(second.private.allRoles, undefined);

  const firstKeys = Object.keys(first.private);
  for (const otherView of ['allRoles', 'roles', 'players']) {
    assert.equal(firstKeys.includes(otherView), false);
    assert.equal(Object.keys(second.private).includes(otherView), false);
  }
  assert.notDeepEqual(
    { seatId: first.private.seatId, name: first.private.name },
    { seatId: second.private.seatId, name: second.private.name }
  );
});

test('forged token, wrong seat, stale revision and duplicate actionId fail safely', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);

  await assert.rejects(
    store.act(ctx.roomId, {
      seat: 0,
      token: 'forged-token',
      actionId: nextActionId(),
      type: 'claim',
      payload: { kind: 'accuse', targetId: 1 },
    }),
    (error) => error.status === 403
  );
  await assert.rejects(
    store.act(ctx.roomId, {
      seat: 0,
      token: ctx.members[0].token,
      actionId: nextActionId(),
      type: 'claim',
      payload: { kind: 'accuse', targetId: 1 },
    }),
    (error) => error.status === 409 && error.code === 'STALE_REVISION'
  );
  await assert.rejects(
    store.act(ctx.roomId, {
      seat: 1,
      token: ctx.members[0].token,
      actionId: nextActionId(),
      type: 'claim',
      payload: { kind: 'accuse', targetId: 2 },
    }),
    (error) => error.status === 403
  );

  const before = await snap(ctx);
  await act(ctx, 0, 'claim', { kind: 'accuse', targetId: 1 });
  await assert.rejects(
    store.act(ctx.roomId, {
      seat: 1,
      token: ctx.members[1].token,
      actionId: nextActionId(),
      type: 'claim',
      payload: { kind: 'defend', targetId: 2 },
      expectedRevision: before.revision,
    }),
    (error) => error.status === 409 && error.code === 'STALE_REVISION'
  );

  const actionId = nextActionId();
  const first = await act(ctx, 0, 'claim', { kind: 'accuse', targetId: 1 }, actionId);
  const retried = await act(ctx, 0, 'claim', { kind: 'accuse', targetId: 1 }, actionId);
  assert.equal(retried.revision, first.revision);
  assert.equal(retried.public.publicClaims.length, 2);
  assert.equal((await snap(ctx)).public.publicClaims.length, 2);

  await assert.rejects(
    store.act(ctx.roomId, {
      seat: 1,
      token: ctx.members[1].token,
      actionId,
      type: 'claim',
      payload: { kind: 'defend', targetId: 2 },
    }),
    (error) => error.status === 409 && error.code === 'ACTION_ID_CONFLICT'
  );
});

test('non-leader propose, non-team mission card, good fail card and wrong-phase actions are rejected', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const inventory = await roleInventory(ctx);
  const goodSeat = [...inventory.entries()].find(([, value]) => value.side === 'good')[0];
  const evilSeat = [...inventory.entries()].find(([, value]) => value.side === 'evil')[0];

  const view = await snap(ctx);
  const leader = view.public.leaderIndex;
  const other = ctx.members.find((member) => member.seatId !== leader).seatId;

  await assert.rejects(
    act(ctx, other, 'propose', { team: [0, 1] }),
    (error) => error.status === 403 || error.status === 423
  );
  await assert.rejects(
    act(ctx, goodSeat, 'mission', { card: 'success' }),
    (error) => error.status === 423
  );

  const team = [goodSeat, evilSeat].slice(0, view.permittedActions.requiredTeamSize);
  await act(ctx, leader, 'propose', { team });
  await assert.rejects(
    act(ctx, leader, 'propose', { team }),
    (error) => error.status === 423
  );

  for (const member of ctx.members) {
    await act(ctx, member.seatId, 'vote', { approve: true });
  }

  const outside = ctx.members.find((member) => !team.includes(member.seatId)).seatId;
  await assert.rejects(
    act(ctx, outside, 'mission', { card: 'success' }),
    (error) => error.status === 403 || error.status === 423
  );
  await assert.rejects(
    act(ctx, goodSeat, 'mission', { card: 'fail' }),
    (error) => error.status === 400
  );

  await act(ctx, goodSeat, 'mission', { card: 'success' });
  await act(ctx, evilSeat, 'mission', { card: 'fail' });
  const resolved = await snap(ctx);
  assert.equal(resolved.public.missionResults[0], 'fail');
});

test('votes and cards stay hidden until every required submission arrives', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const view = await snap(ctx);
  const leader = view.public.leaderIndex;

  await act(ctx, leader, 'propose', { team: [0, 1] });
  await act(ctx, 0, 'vote', { approve: true });
  await act(ctx, 1, 'vote', { approve: true });
  await act(ctx, 2, 'vote', { approve: true });
  await act(ctx, 3, 'vote', { approve: true });

  let pending = await snap(ctx);
  assert.equal(pending.public.phase, 'voting');
  assert.equal(pending.public.pending.ballots, 1);
  let serialized = JSON.stringify(pending.public);
  assert.equal(serialized.includes('"submissions"'), false);
  assert.equal(serialized.includes('"votes"'), false);
  assert.equal(pending.public.history.some((event) => event.type === 'vote'), false);

  await act(ctx, 4, 'vote', { approve: true });
  pending = await snap(ctx);
  assert.equal(pending.public.phase, 'mission');
  assert.equal(pending.public.history.at(-1).type, 'vote');

  await act(ctx, 0, 'mission', { card: 'success' });
  const partial = await snap(ctx);
  assert.equal(partial.public.pending.missions, 1);
  serialized = JSON.stringify(partial.public);
  assert.equal(serialized.includes('"missionCards"'), false);
  assert.equal(partial.public.missionResults[0], 'pending');

  await act(ctx, 1, 'mission', { card: 'success' });
  const done = await snap(ctx);
  assert.equal(done.public.pending.missions, 0);
  assert.notEqual(done.public.missionResults[0], 'pending');
});

test('reconnect returns the same seat; another room token is rejected', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);

  const first = await snap(ctx, 0);
  const again = await snap(ctx, 0);
  assert.equal(again.private.seatId, first.private.seatId);
  assert.equal(again.private.role, first.private.role);

  const otherRoom = await createHumanRoom(store, 'T');
  await assert.rejects(
    store.getSnapshot(ctx.roomId, 0, otherRoom.members[0].token),
    (error) => error.status === 403
  );

  await store.leave(ctx.roomId, 0, ctx.members[0].token);
  const reconnected = await store.getSnapshot(ctx.roomId, 0, ctx.members[0].token);
  assert.equal(reconnected.private.seatId, 0);
  assert.equal(reconnected.seats.find((seat) => seat.id === 0).connected, true);
  assert.equal(reconnected.private.role, first.private.role);
});

test('two human seats confirm back-to-back with one pre-confirm revision without double-advance', async () => {
  const store = fastStore();
  const host = await store.createRoom({ name: 'Reveal-Host' });
  const guest = await store.joinRoom(host.joinCode, { name: 'Reveal-Guest' });
  await store.setReady(host.roomId, 0, host.token, true);
  await store.setReady(host.roomId, guest.seatId, guest.token, true);

  const started = await store.startRoom(host.roomId, 0, host.token);
  assert.equal(started.phase, 'reveal');
  const preConfirmRevision = started.revision;

  const first = await store.act(host.roomId, {
    seat: 0,
    token: host.token,
    actionId: 'reveal-confirm-host',
    type: 'confirm-role',
    payload: {},
    expectedRevision: preConfirmRevision,
  });
  assert.equal(first.phase, 'reveal');
  assert.equal(first.public.history.length, 0, 'AI must not act before everyone confirms');

  const second = await store.act(host.roomId, {
    seat: guest.seatId,
    token: guest.token,
    actionId: 'reveal-confirm-guest',
    type: 'confirm-role',
    payload: {},
    expectedRevision: preConfirmRevision,
  });
  assert.equal(second.phase, 'playing');
  assert.equal(
    second.seats.filter((seat) => seat.kind === 'human').every((seat) => seat.confirmed),
    true
  );
  assert.ok(
    second.public.history.filter((event) => event.type === 'propose').length <= 1,
    'confirmation must advance AI at most once'
  );
});

test('replay creates a new match id and clears private state', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const reusedActionId = 'reused-across-replay';
  await act(ctx, 0, 'claim', { kind: 'accuse', targetId: 1 }, reusedActionId);

  const finished = await driveToFinished(ctx);
  assert.equal(finished.phase, 'finished');
  assert.ok(finished.matchId);
  assert.ok(Array.isArray(finished.private.allRoles));
  assert.equal(finished.private.allRoles.length, 5);
  const oldMatchId = finished.matchId;
  const tokens = ctx.members.map((member) => member.token);

  const replay = await store.replay(ctx.roomId, 0, ctx.members[0].token);
  assert.equal(replay.phase, 'reveal');
  assert.notEqual(replay.matchId, oldMatchId);
  assert.equal(replay.public.publicClaims.length, 0);
  assert.equal(replay.private.privateFacts.length, 0);
  assert.equal(replay.private.allRoles, undefined);
  assert.equal(replay.seats.every((seat) => seat.confirmed === (seat.kind === 'ai')), true);

  await confirmAll(ctx);
  const freshAction = await act(
    ctx,
    0,
    'claim',
    { kind: 'defend', targetId: 2 },
    reusedActionId
  );
  assert.equal(freshAction.phase, 'playing');
  assert.equal(freshAction.public.publicClaims.length, 1);
  assert.equal(freshAction.public.publicClaims[0].kind, 'defend');
  assert.notEqual(freshAction.matchId, oldMatchId);

  const reconnected = await store.getSnapshot(ctx.roomId, 1, ctx.members[1].token);
  assert.equal(reconnected.private.seatId, 1);
  assert.deepEqual(
    ctx.members.map((member) => member.token),
    tokens
  );
});

test('assassination waiting state never reveals the Assassin to other seats', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const inventory = await roleInventory(ctx);
  const goodSeats = [...inventory.entries()]
    .filter(([, value]) => value.side === 'good')
    .map(([seatId]) => seatId);
  const assassinSeat = [...inventory.entries()].find(
    ([, value]) => value.role === 'assassin'
  )[0];

  for (let step = 0; step < 40; step += 1) {
    const view = await snap(ctx);
    const gamePhase = view.public.phase;
    if (gamePhase === 'assassination') break;
    if (gamePhase === 'proposing') {
      const leader = view.public.leaderIndex;
      const required = view.permittedActions.requiredTeamSize;
      await act(ctx, leader, 'propose', { team: goodSeats.slice(0, required) });
      continue;
    }
    if (gamePhase === 'voting') {
      for (const member of ctx.members) {
        await act(ctx, member.seatId, 'vote', { approve: true });
      }
      continue;
    }
    if (gamePhase === 'mission') {
      for (const seatId of view.public.proposedTeam) {
        await act(ctx, seatId, 'mission', { card: 'success' });
      }
      continue;
    }
    if (gamePhase === 'lake') {
      const holder = view.public.lakeHolder;
      const target = [0, 1, 2, 3, 4].find(
        (seatId) => seatId !== holder && !view.public.lakeHistory.includes(seatId)
      );
      await act(ctx, holder, 'lake', { targetId: target });
      continue;
    }
    throw new Error(`Unexpected phase ${String(gamePhase)}`);
  }

  assert.equal((await snap(ctx)).public.phase, 'assassination');
  const seatNames = ctx.members.map((member) => `S${member.seatId}`);
  for (const seatId of goodSeats.filter((id) => id !== assassinSeat)) {
    const view = await snap(ctx, seatId);
    assert.deepEqual(view.permittedActions.waitingFor, []);
    assert.equal(JSON.stringify(view.public).includes('"role"'), false);
    assert.notEqual(view.private.role, 'assassin');
    assert.equal(JSON.stringify(view.private).includes('"role":"assassin"'), false);
    for (const name of seatNames) {
      assert.equal(view.permittedActions.waitingFor.includes(name), false);
    }
  }
});

test('full classic match reaches a winner and a second replay stays isolated', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);

  const firstFinish = await driveToFinished(ctx);
  assert.equal(firstFinish.phase, 'finished');
  assert.ok(firstFinish.public.winner === 'good' || firstFinish.public.winner === 'evil');
  const firstMatch = firstFinish.matchId;

  const firstReplay = await store.replay(ctx.roomId, 0, ctx.members[0].token);
  assert.notEqual(firstReplay.matchId, firstMatch);
  assert.equal(firstReplay.public.winner, null);
  await confirmAll(ctx);

  const secondFinish = await driveToFinished(ctx);
  assert.notEqual(secondFinish.matchId, firstMatch);
  assert.equal(secondFinish.matchId, firstReplay.matchId);

  const secondReplay = await store.replay(ctx.roomId, 0, ctx.members[0].token);
  assert.notEqual(secondReplay.matchId, firstMatch);
  assert.notEqual(secondReplay.matchId, firstReplay.matchId);
  assert.notEqual(secondReplay.matchId, secondFinish.matchId);
  assert.equal(secondReplay.public.history.length, 0);
  assert.equal(secondReplay.public.winner, null);
  assert.equal(secondReplay.private.allRoles, undefined);
  assert.equal(secondReplay.seats.length, 5);
});

test('AI actions use mock transport and never a provider', async () => {
  const providerCalls = [];
  const llm = new LlmManager({
    mode: 'mock',
    mockDelayMs: 0,
    transport: {
      name: 'provider-spy',
      generate: async () => {
        providerCalls.push(1);
        throw new Error('A provider must never be called');
      },
    },
  });
  const store = fastStore({ llm });
  const ctx = await createMixedRoom(store);

  const realFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('Network access is forbidden in mock mode');
  };
  try {
    const finished = await driveToFinished(ctx);
    assert.equal(finished.phase, 'finished');
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(providerCalls.length, 0);
  assert.equal(llm.mode, 'mock');
  assert.ok(llm.lastReceipt);
  assert.equal(llm.lastReceipt.mode, 'mock');
});

test('concurrent duplicate votes/cards are rejected exactly once', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const view = await snap(ctx);
  const leader = view.public.leaderIndex;
  await act(ctx, leader, 'propose', { team: [0, 1] });

  const voteResults = await Promise.allSettled([
    act(ctx, 0, 'vote', { approve: true }, nextActionId()),
    act(ctx, 0, 'vote', { approve: false }, nextActionId()),
  ]);
  assert.equal(voteResults.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(voteResults.filter((result) => result.status === 'rejected').length, 1);
  const rejected = voteResults.find((result) => result.status === 'rejected');
  assert.equal(rejected.reason.status, 409);

  const repeatedId = nextActionId();
  const duplicates = await Promise.all([
    act(ctx, 2, 'vote', { approve: true }, repeatedId),
    act(ctx, 2, 'vote', { approve: true }, repeatedId),
  ]);
  assert.equal(duplicates[0].revision, duplicates[1].revision);

  let pending = await snap(ctx);
  assert.equal(pending.public.pending.ballots, 3);

  for (const seatId of [1, 3, 4]) {
    await act(ctx, seatId, 'vote', { approve: true });
  }
  pending = await snap(ctx);
  assert.equal(pending.public.phase, 'mission');

  const cardResults = await Promise.allSettled([
    act(ctx, 0, 'mission', { card: 'success' }, nextActionId()),
    act(ctx, 0, 'mission', { card: 'success' }, nextActionId()),
  ]);
  assert.equal(cardResults.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(cardResults.filter((result) => result.status === 'rejected').length, 1);

  const missionId = nextActionId();
  const cardDuplicates = await Promise.all([
    act(ctx, 1, 'mission', { card: 'success' }, missionId),
    act(ctx, 1, 'mission', { card: 'success' }, missionId),
  ]);
  assert.equal(cardDuplicates[0].revision, cardDuplicates[1].revision);

  const done = await snap(ctx);
  assert.equal(done.public.pending.missions, 0);
  assert.notEqual(done.public.missionResults[0], 'pending');
});
