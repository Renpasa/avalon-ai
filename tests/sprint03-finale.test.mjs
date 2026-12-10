import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let finale;
let room;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  finale = await vite.ssrLoadModule('/src/server/finale.ts');
  room = await vite.ssrLoadModule('/src/server/room.ts');
});

after(async () => {
  await vite?.close();
});

const roleOf = new Map([
  [0, { role: 'merlin', side: 'good' }],
  [1, { role: 'assassin', side: 'evil' }],
  [2, { role: 'loyal_servant', side: 'good' }],
  [3, { role: 'minion', side: 'evil' }],
]);

function setup(seats = [0, 1, 2, 3], positions = {}) {
  const state = finale.createFinale({ matchId: 'match-finale', seats, startAt: 0 });
  return Object.freeze({
    ...state,
    positions: Object.freeze({
      ...state.positions,
      ...positions,
    }),
  });
}

function act(state, seatId, action, extra = {}, now = 0) {
  const identity = roleOf.get(seatId) ?? { role: 'loyal_servant', side: 'good' };
  return finale.applyFinaleAction(
    state,
    { seatId, action, now, ...extra },
    identity.role,
    identity.side
  );
}

test('arena starts 30s on a 7x7 board with public positions and private legal actions', () => {
  const seats = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const state = finale.createFinale({ matchId: 'm12', seats, startAt: 1_000 });
  assert.equal(state.deadline, 31_000);
  assert.equal(state.participants.length, 12);
  assert.equal(new Set(Object.values(state.positions).map((cell) => `${cell.x},${cell.y}`)).size, 12);

  const merlin = finale.finaleViewFor(state, 0, {
    now: 1_000,
    role: 'merlin',
    side: 'good',
  });
  assert.equal(merlin.active, true);
  assert.equal(merlin.remainingMs, 30_000);
  assert.equal(merlin.grid.width, 7);
  assert.equal(merlin.grid.height, 7);
  assert.ok(merlin.seats.every((seat) => !('role' in seat) && !('side' in seat)));
  assert.ok(merlin.self);
  assert.equal(merlin.self.attemptTargets.length, 0);
  assert.ok(merlin.self.legalMoves.length > 0);
  assert.equal(JSON.stringify(merlin).includes('"role"'), false);
  assert.equal(JSON.stringify(merlin).includes('"side"'), false);
  assert.equal(JSON.stringify(merlin).includes('protectedTargets'), false);
  assert.equal(JSON.stringify(merlin).includes('protectors'), false);
  assert.equal(JSON.stringify(merlin).includes('"attemptTarget":'), false);

  const assassin = finale.finaleViewFor(state, 1, {
    now: 1_000,
    role: 'assassin',
    side: 'evil',
  });
  assert.ok(assassin.self);
  assert.ok(Array.isArray(assassin.self.legalMoves));
  assert.equal(JSON.stringify(assassin.self).includes('assassin'), false);

  const spectator = finale.finaleViewFor(state, 99, {
    now: 1_000,
    role: null,
    side: null,
  });
  assert.equal(spectator.self, null);
  assert.equal(spectator.seats.length, 12);
});

test('movement is one orthogonal legal cell; occupied and out-of-range moves fail', () => {
  const state = setup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 4 },
    2: { x: 2, y: 3 },
    3: { x: 4, y: 3 },
  });
  const moved = act(state, 0, 'move', { x: 3, y: 2 });
  assert.deepEqual(moved.positions[0], { x: 3, y: 2 });
  assert.equal(moved.events.at(-1).kind, 'move');
  assert.throws(() => act(moved, 0, 'move', { x: 5, y: 2 }), /one orthogonal/);
  assert.throws(() => act(moved, 0, 'move', { x: -1, y: 2 }), /legal arena cell/);
  assert.throws(() => act(moved, 0, 'move', { x: 3, y: 2 }, 30_000), /expired/);
  const movedAgain = act(moved, 0, 'move', { x: 4, y: 2 });
  assert.throws(() => act(movedAgain, 0, 'move', { x: 4, y: 3 }), /occupied/);
});

test('protection needs an adjacent good seat and one shield per seat', () => {
  const state = setup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 4 },
    2: { x: 2, y: 3 },
    3: { x: 4, y: 3 },
  });
  const protectedState = act(state, 2, 'protect', { targetId: 0 });
  assert.deepEqual(protectedState.protectedTargets, [0]);
  assert.deepEqual(protectedState.protectors, [2]);

  const view = finale.finaleViewFor(protectedState, 0, {
    now: 0,
    role: 'merlin',
    side: 'good',
  });
  assert.equal(view.self.protected, true);
  assert.equal(view.self.hasProtected, false);
  assert.deepEqual(
    finale.finaleViewFor(protectedState, 2, {
      now: 0,
      role: 'loyal_servant',
      side: 'good',
    }).self.hasProtected,
    true
  );
  const publicSeats = JSON.stringify(view.seats);
  assert.equal(publicSeats.includes('protected'), false);
  assert.throws(() => act(protectedState, 2, 'protect', { targetId: 1 }), /already raised/);
  assert.throws(() => act(state, 2, 'protect', { targetId: 2 }), /cannot protect itself/);
  assert.throws(() => act(state, 2, 'protect', { targetId: 1 }), /adjacent/);
  assert.throws(() => act(state, 1, 'protect', { targetId: 0 }), /cannot protect/);
});

test('same seat and suspect paths differ by protection; hit Merlin is evil', () => {
  const base = setup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 4 },
    2: { x: 2, y: 3 },
    3: { x: 4, y: 4 },
  });
  const directAttempt = act(base, 1, 'attempt', { targetId: 0 });
  assert.equal(directAttempt.status, 'active');
  assert.equal(directAttempt.attemptUsed, true);
  const hit = finale.resolveFinaleAttempt(directAttempt, 'merlin', 0);
  assert.equal(hit.status, 'evil');
  assert.equal(hit.endReason, 'finale_hit');

  const protectedBase = act(base, 2, 'protect', { targetId: 0 });
  const protectedAttempt = act(protectedBase, 1, 'attempt', { targetId: 0 });
  assert.equal(protectedAttempt.status, 'good');
  assert.equal(protectedAttempt.endReason, 'finale_protected');
  assert.equal(protectedAttempt.attemptUsed, true);
});

test('wrong target and consumed attempt resolve good without a second attempt', () => {
  const base = setup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 4 },
    2: { x: 2, y: 4 },
    3: { x: 4, y: 4 },
  });
  const attempted = act(base, 1, 'attempt', { targetId: 2 });
  assert.equal(attempted.status, 'active');
  assert.throws(() => act(attempted, 1, 'attempt', { targetId: 0 }), /already used/);
  const wrong = finale.resolveFinaleAttempt(attempted, 'loyal_servant', 0);
  assert.equal(wrong.status, 'good');
  assert.equal(wrong.endReason, 'finale_wrong_target');
  assert.throws(() => act(wrong, 1, 'attempt', { targetId: 0 }), /not active/);
});

test('attempts require adjacency and the Assassin role; range/self/target are rejected', () => {
  const base = setup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 5 },
    2: { x: 2, y: 3 },
    3: { x: 4, y: 4 },
  });
  assert.throws(() => act(base, 1, 'attempt', { targetId: 0 }), /adjacent/);
  assert.throws(() => act(base, 1, 'attempt', { targetId: 1 }), /target itself/);
  assert.throws(() => act(base, 0, 'attempt', { targetId: 3 }), /cannot attempt|already used/);
  const adjacent = setup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 4 },
    2: { x: 2, y: 3 },
    3: { x: 4, y: 4 },
  });
  assert.throws(() => act(adjacent, 1, 'attempt', { targetId: 8 }), /not in the finale/);
  assert.throws(() => act(adjacent, 1, 'attempt', {}), /target is required/);
});

test('expiry is exact: 29,999ms active, 30,000ms good with zero remaining', () => {
  const state = setup([0, 1, 2, 3]);
  const before = finale.expireFinale(state, 29_999);
  assert.equal(before.status, 'active');
  const atDeadline = finale.expireFinale(state, 30_000);
  assert.equal(atDeadline.status, 'good');
  assert.equal(atDeadline.endReason, 'finale_expired');
  const view = finale.finaleViewFor(atDeadline, 0, {
    now: 30_000,
    role: 'merlin',
    side: 'good',
  });
  assert.equal(view.active, false);
  assert.equal(view.remainingMs, 0);
  assert.deepEqual(view.result, { winner: 'good', reason: 'finale_expired' });
  assert.equal(JSON.stringify(view).includes('merlin'), false);
});

test('scripted AI uses only its legal view and differentiates defence/evasion', () => {
  const base = setup([0, 1, 2, 3], {
    0: { x: 3, y: 3 },
    1: { x: 3, y: 4 },
    2: { x: 2, y: 3 },
    3: { x: 4, y: 4 },
  });
  const assassinView = finale.finaleViewFor(base, 1, {
    now: 0,
    role: 'assassin',
    side: 'evil',
  });
  const assassinDecision = finale.chooseFinaleAiAction({
    view: assassinView,
    role: 'assassin',
    side: 'evil',
    persona: { id: 'ember', name: '餘燼', speech: '', boldness: 0.9, caution: 0.2 },
  });
  assert.deepEqual(assassinDecision, { action: 'attempt', targetId: 0 });

  const protectorView = finale.finaleViewFor(base, 2, {
    now: 0,
    role: 'loyal_servant',
    side: 'good',
  });
  const protectorDecision = finale.chooseFinaleAiAction({
    view: protectorView,
    role: 'loyal_servant',
    side: 'good',
    persona: { id: 'bulwark', name: '鐵壁', speech: '', boldness: 0.2, caution: 0.9 },
  });
  assert.deepEqual(protectorDecision, { action: 'protect', targetId: 0 });

  const merlinView = finale.finaleViewFor(base, 0, {
    now: 0,
    role: 'merlin',
    side: 'good',
  });
  const evade = finale.chooseFinaleAiAction({
    view: merlinView,
    role: 'merlin',
    side: 'good',
    persona: { id: 'veil', name: '帷幕', speech: '', boldness: 0.5, caution: 0.6 },
  });
  assert.equal(evade.action, 'move');
  assert.equal(JSON.stringify(assassinView).includes('"role"'), false);
});

function fastStore(options = {}) {
  return room.createRoomStore({
    rateLimitMax: 1_000_000,
    rateLimitWindowMs: 0,
    random: () => 0,
    ...options,
  });
}

async function fullHumanExperimental(store, clock, name = 'F') {
  const seats = 7;
  const host = await store.createRoom({
    name: `${name}0`,
    mode: 'expedition',
    seats,
  });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < seats; index += 1) {
    const joined = await store.joinRoom(host.joinCode, { name: `${name}${index}` });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const tokenOf = new Map(members.map((member) => [member.seatId, member.token]));
  const snap = (seatId) => store.getSnapshot(host.roomId, seatId, tokenOf.get(seatId));
  const act = async (seatId, type, payload = {}) => {
    const current = await snap(seatId);
    return store.act(host.roomId, {
      seat: seatId,
      token: tokenOf.get(seatId),
      actionId: `finale-room-${clock()}-${seatId}-${type}-${current.revision}`,
      type,
      payload,
      expectedRevision: current.revision,
    });
  };
  const ctx = { store, roomId: host.roomId, members, snap, act, seats };
  for (const member of members) {
    if ((await snap(member.seatId)).permittedActions.canConfirmRole) {
      await act(member.seatId, 'confirm-role');
    }
  }
  const roles = new Map();
  for (const member of members) {
    const view = await snap(member.seatId);
    roles.set(member.seatId, { role: view.private.role, side: view.private.side });
  }
  ctx.roles = roles;
  return ctx;
}

function distance(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function moveToward(source, destination) {
  const self = source.self;
  const moves = source.legalMoves ?? self.legalMoves ?? [];
  return [...moves].sort(
    (a, b) =>
      distance(a, destination) - distance(b, destination) ||
      a.y - b.y ||
      a.x - b.x
  )[0];
}

async function completeExpeditionReturns(ctx, team) {
  let view = await ctx.snap(0);
  for (let step = 0; step < team.length * 2 + 4; step += 1) {
    if (view.public.expeditionResult) return view;
    let acted = false;
    for (const seatId of team) {
      const seatView = await ctx.snap(seatId);
      if (seatView.expedition?.self.canReturn) {
        view = await ctx.act(seatId, 'expedition', { action: 'return' });
        acted = true;
        break;
      }
    }
    if (!acted) return view;
  }
  throw new Error('Return stage did not resolve');
}

async function driveExpedition(ctx) {
  for (let step = 0; step < 300; step += 1) {
    const audit = await ctx.snap(0);
    if (!audit.public.expedition?.active) {
      return completeExpeditionReturns(ctx, audit.public.expedition.team);
    }
    let moved = false;
    for (const seatId of audit.public.expedition.team) {
      const view = await ctx.snap(seatId);
      const exp = view.expedition;
      if (!exp || exp.self.down || exp.self.ap <= 0) continue;
      if (exp.canInteractObjective) {
        await ctx.act(seatId, 'expedition', { action: 'interact' });
        moved = true;
        break;
      }
      const target = exp.objective;
      const move = moveToward(exp, target);
      if (move) {
        await ctx.act(seatId, 'expedition', { action: 'move', x: move.x, y: move.y });
      } else {
        await ctx.act(seatId, 'expedition', { action: 'wait' });
      }
      moved = true;
      break;
    }
    if (!moved) {
      const team = audit.public.expedition.team;
      for (const seatId of team) {
        const view = await ctx.snap(seatId);
        if (view.expedition?.self.ap && view.expedition.self.ap > 0) {
          await ctx.act(seatId, 'expedition', { action: 'wait' });
          moved = true;
          break;
        }
      }
      if (!moved) throw new Error('Expedition deadlocked');
    }
  }
  throw new Error('Expedition did not return');
}

async function driveToFinale(ctx) {
  for (let step = 0; step < 500; step += 1) {
    const view = await ctx.snap(0);
    if (view.finale) return view;
    const phase = view.public.phase;
    const good = [...ctx.roles.entries()]
      .filter(([, entry]) => entry.side === 'good')
      .map(([seatId]) => seatId);
    if (phase === 'proposing') {
      const leader = view.public.leaderIndex;
      const required = view.permittedActions.requiredTeamSize;
      const team = good.slice(0, required);
      await ctx.act(leader, 'propose', { team });
      continue;
    }
    if (phase === 'voting') {
      for (const member of ctx.members) {
        if ((await ctx.snap(member.seatId)).permittedActions.canVote) {
          await ctx.act(member.seatId, 'vote', { approve: true });
        }
      }
      continue;
    }
    if (phase === 'mission') {
      await driveExpedition(ctx);
      continue;
    }
    if (phase === 'lake') {
      const holder = view.public.lakeHolder;
      const target = ctx.members
        .map((member) => member.seatId)
        .find(
          (seatId) =>
            seatId !== holder && !(view.public.lakeHistory ?? []).includes(seatId)
        );
      await ctx.act(holder, 'lake', { targetId: target });
      continue;
    }
    if (phase === 'assassination') {
      // Experimental rooms create the finale synchronously after the third win.
      const next = await ctx.snap(0);
      if (next.finale) return next;
      throw new Error('Experimental room fell back to classic assassination');
    }
    if (phase === 'finished') throw new Error('Match ended before the finale');
    throw new Error(`Unexpected phase ${String(phase)}`);
  }
  throw new Error('Finale did not start');
}

async function positionSeat(ctx, seatId, destination) {
  for (let step = 0; step < 30; step += 1) {
    const view = await ctx.snap(seatId);
    const self = view.finale?.self;
    if (!self) throw new Error('Seat is not in the finale');
    if (self.x === destination.x && self.y === destination.y) return view;
    const move = moveToward(view.finale, destination);
    if (!move) throw new Error('No legal move toward the finale cell');
    await ctx.act(seatId, 'finale-move', { x: move.x, y: move.y });
  }
  throw new Error('Seat did not reach the finale cell');
}

test('room integration: third good expedition opens the server finale; expiry is good', async () => {
  let clock = 0;
  const store = fastStore({ now: () => clock });
  const ctx = await fullHumanExperimental(store, () => clock, 'Exp');
  const view = await driveToFinale(ctx);
  assert.equal(view.phase, 'playing');
  assert.equal(view.public.phase, 'finale');
  assert.equal(view.public.finaleStatus, 'active');
  assert.equal(view.finale.active, true);
  assert.equal(view.finale.remainingMs, 30_000);
  assert.equal(view.finale.seats.length, 7);
  const serialized = JSON.stringify(view.public);
  for (const hidden of ['"role"', '"side"', 'protectedTargets', 'attemptTarget']) {
    assert.equal(serialized.includes(hidden), false, `public finale leaked ${hidden}`);
  }
  assert.equal(JSON.stringify(view.finale.seats).includes('role'), false);

  const beforeReconnect = await ctx.snap(0);
  await ctx.store.leave(ctx.roomId, 0, ctx.members[0].token);
  const reconnected = await ctx.snap(0);
  assert.equal(reconnected.private.seatId, 0);
  assert.equal(reconnected.finale.active, true);
  assert.deepEqual(
    reconnected.finale.seats.find((seat) => seat.seatId === 0),
    beforeReconnect.finale.seats.find((seat) => seat.seatId === 0)
  );

  clock = 29_999;
  let late = await ctx.snap(0);
  assert.equal(late.finale.active, true);
  assert.equal(late.finale.remainingMs, 1);

  clock = 30_000;
  late = await ctx.snap(0);
  assert.equal(late.phase, 'finished');
  assert.equal(late.public.phase, 'finished');
  assert.equal(late.public.winner, 'good');
  assert.equal(late.public.endReason, 'finale_expired');
  assert.equal(late.finale.active, false);
  assert.equal(late.finale.remainingMs, 0);
  assert.deepEqual(late.finale.result, { winner: 'good', reason: 'finale_expired' });
  assert.ok(Array.isArray(late.private.allRoles));
  assert.equal(late.private.allRoles.length, 7);

  await assert.rejects(
    ctx.act(
      [...ctx.roles.entries()].find(([, entry]) => entry.role === 'assassin')[0],
      'finale-attempt',
      { targetId: 0 }
    ),
    (error) => error.status === 423 || error.status === 409
  );
});

test('room integration: adjacent Merlin is hit or saved by protection under virtual clock', async () => {
  let clock = 0;
  const store = fastStore({ now: () => clock });
  const ctx = await fullHumanExperimental(store, () => clock, 'Hit');
  const opened = await driveToFinale(ctx);
  assert.equal(opened.finale.active, true);
  const merlin = [...ctx.roles.entries()].find(([, entry]) => entry.role === 'merlin')[0];
  const assassin = [...ctx.roles.entries()].find(([, entry]) => entry.role === 'assassin')[0];
  const free = (view) => {
    const occupied = new Set(view.finale.seats.map((seat) => `${seat.x},${seat.y}`));
    const own = view.finale.seats.find((seat) => seat.seatId === merlin);
    const candidates = [
      { x: own.x + 1, y: own.y },
      { x: own.x - 1, y: own.y },
      { x: own.x, y: own.y + 1 },
      { x: own.x, y: own.y - 1 },
    ].filter(
      (cell) =>
        cell.x >= 0 &&
        cell.y >= 0 &&
        cell.x < 7 &&
        cell.y < 7 &&
        !occupied.has(`${cell.x},${cell.y}`)
    );
    return candidates[0];
  };
  let view = await ctx.snap(0);
  const cell = free(view);
  assert.ok(cell, 'Merlin needs an adjacent free cell');
  await positionSeat(ctx, assassin, cell);
  view = await ctx.snap(assassin);
  assert.ok(view.finale.self.attemptTargets.includes(merlin));
  const finished = await ctx.act(assassin, 'finale-attempt', { targetId: merlin });
  assert.equal(finished.phase, 'finished');
  assert.equal(finished.public.winner, 'evil');
  assert.equal(finished.public.endReason, 'finale_hit');
  assert.equal(finished.finale.active, false);
  assert.equal(finished.finale.attemptMade, true);
  await assert.rejects(
    ctx.act(assassin, 'finale-attempt', { targetId: merlin }),
    (error) => error.status === 409 || error.status === 423
  );
});

test('room integration: protection saves the same adjacent attempt', async () => {
  let clock = 0;
  const store = fastStore({ now: () => clock });
  const ctx = await fullHumanExperimental(store, () => clock, 'Shield');
  await driveToFinale(ctx);
  const merlin = [...ctx.roles.entries()].find(([, entry]) => entry.role === 'merlin')[0];
  const assassin = [...ctx.roles.entries()].find(([, entry]) => entry.role === 'assassin')[0];
  const protector = [...ctx.roles.entries()].find(
    ([seatId, entry]) => entry.side === 'good' && seatId !== merlin && seatId !== assassin
  )[0];
  const view = await ctx.snap(0);
  const own = view.finale.seats.find((seat) => seat.seatId === merlin);
  const occupied = new Set(view.finale.seats.map((seat) => `${seat.x},${seat.y}`));
  const candidates = [
    { x: own.x + 1, y: own.y },
    { x: own.x - 1, y: own.y },
    { x: own.x, y: own.y + 1 },
    { x: own.x, y: own.y - 1 },
  ].filter(
    (cell) =>
      cell.x >= 0 &&
      cell.y >= 0 &&
      cell.x < 7 &&
      cell.y < 7 &&
      !occupied.has(`${cell.x},${cell.y}`)
  );
  assert.ok(candidates.length >= 2, 'Merlin needs two free adjacent cells');
  await positionSeat(ctx, assassin, candidates[0]);
  await positionSeat(ctx, protector, candidates[1]);
  await ctx.act(protector, 'finale-protect', { targetId: merlin });
  const protectedView = await ctx.snap(merlin);
  assert.equal(protectedView.finale.self.protected, true);
  assert.equal(JSON.stringify(protectedView.public).includes('protectedTargets'), false);
  const result = await ctx.act(assassin, 'finale-attempt', { targetId: merlin });
  assert.equal(result.phase, 'finished');
  assert.equal(result.public.winner, 'good');
  assert.equal(result.public.endReason, 'finale_protected');
  assert.equal(result.finale.attemptMade, true);
});

test('room integration: stale revision and duplicate finale action ids are rejected', async () => {
  let clock = 0;
  const store = fastStore({ now: () => clock });
  const ctx = await fullHumanExperimental(store, () => clock, 'Stale');
  const opened = await driveToFinale(ctx);
  assert.equal(opened.finale.active, true);
  const assassin = [...ctx.roles.entries()].find(([, entry]) => entry.role === 'assassin')[0];
  const view = await ctx.snap(assassin);
  const stale = view.revision - 1;
  await assert.rejects(
    store.act(ctx.roomId, {
      seat: assassin,
      token: ctx.members.find((member) => member.seatId === assassin).token,
      actionId: 'stale-finale-action',
      type: 'finale-move',
      payload: { x: 0, y: 0 },
      expectedRevision: stale,
    }),
    (error) => error.status === 409 && error.code === 'STALE_REVISION'
  );

  const legal = view.finale.self.legalMoves[0];
  assert.ok(legal, 'the Assassin has a legal arena move');
  const token = ctx.members.find((member) => member.seatId === assassin).token;
  const actionId = 'duplicate-finale-action';
  await store.act(ctx.roomId, {
    seat: assassin,
    token,
    actionId,
    type: 'finale-move',
    payload: { x: legal.x, y: legal.y },
    expectedRevision: view.revision,
  });
  await assert.rejects(
    store.act(ctx.roomId, {
      seat: assassin,
      token,
      actionId,
      type: 'finale-move',
      payload: { x: legal.x, y: legal.y },
      expectedRevision: view.revision,
    }),
    (error) => error.status === 409 && error.code === 'FINALE_DUPLICATE'
  );
});

test('room integration: a server time step after a snapshot makes its revision stale', async () => {
  let clock = 0;
  const store = fastStore({ now: () => clock });
  const ctx = await fullHumanExperimental(store, () => clock, 'StaleAI');
  await driveToFinale(ctx);
  const assassin = [...ctx.roles.entries()].find(
    ([, entry]) => entry.role === 'assassin'
  )[0];
  const member = ctx.members.find((entry) => entry.seatId === assassin);
  const view = await ctx.snap(assassin);
  const legal = view.finale.self.legalMoves[0];
  assert.ok(member);
  assert.ok(legal);

  // The snapshot is sampled before the authoritative clock step. The server
  // must not apply this command to the resulting state.
  clock = 30_000;
  await assert.rejects(
    store.act(ctx.roomId, {
      seat: assassin,
      token: member.token,
      actionId: 'stale-after-ai-step',
      type: 'finale-move',
      payload: { x: legal.x, y: legal.y },
      expectedRevision: view.revision,
    }),
    (error) => error.status === 409 && error.code === 'STALE_REVISION'
  );
});
