import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
const originalRandom = Math.random;

before(async () => {
  // Pin the role shuffle so the five-seat composition is deterministic
  // (seats 2 and 3 are evil for this fixture).
  Math.random = () => 0.5;
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
});

after(async () => {
  Math.random = originalRandom;
  await vite?.close();
});

let actionCounter = 0;

function nextActionId() {
  actionCounter += 1;
  return `bounded-return-action-${actionCounter}`;
}

function fastStore() {
  return room.createRoomStore({ rateLimitMax: 100_000 });
}

function memberOf(ctx, seatId) {
  return ctx.members.find((member) => member.seatId === seatId);
}

async function snap(ctx, seatId = 0) {
  const member = memberOf(ctx, seatId);
  return ctx.store.getSnapshot(ctx.roomId, member.seatId, member.token);
}

async function actRaw(ctx, seatId, input) {
  const member = memberOf(ctx, seatId);
  return ctx.store.act(ctx.roomId, {
    seat: member.seatId,
    token: member.token,
    actionId: input.actionId ?? nextActionId(),
    type: input.type,
    payload: input.payload ?? {},
    expectedRevision: input.expectedRevision,
  });
}

async function act(ctx, seatId, type, payload, actionId) {
  const current = await snap(ctx, seatId);
  return actRaw(ctx, seatId, {
    type,
    payload,
    actionId,
    expectedRevision: current.revision,
  });
}

async function confirmAll(ctx) {
  for (const member of ctx.members) {
    await act(ctx, member.seatId, 'confirm-role', {});
  }
}

async function createHumanRoom(store, mode = 'expedition') {
  const host = await store.createRoom({ name: 'Bounded0', mode });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < 5; index += 1) {
    const joined = await store.joinRoom(host.joinCode, {
      name: `Bounded${index}`,
    });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const ctx = { store, roomId: host.roomId, members, mode };
  await confirmAll(ctx);
  return ctx;
}

async function requiredTeam(ctx) {
  const view = await snap(ctx, 0);
  const leader = view.public.leaderIndex;
  const required = view.permittedActions.requiredTeamSize;
  const team = Array.from({ length: required }, (_, index) => (leader + index) % 5);
  // Keep one evil seat on the team so the failed fixture exercises the
  // guardian hazard the same way the existing return fixtures do.
  const evilSeats = [];
  for (const member of ctx.members) {
    const memberView = await snap(ctx, member.seatId);
    if (memberView.private.side === 'evil') evilSeats.push(member.seatId);
  }
  if (evilSeats.length > 0 && !team.some((seatId) => evilSeats.includes(seatId))) {
    team[team.length - 1] = evilSeats[0];
  }
  return { leader, required, team };
}

async function startExpedition(ctx, team) {
  const view = await snap(ctx, 0);
  await act(ctx, view.public.leaderIndex, 'propose', { team });
  for (const member of ctx.members) {
    const memberView = await snap(ctx, member.seatId);
    if (memberView.permittedActions.canVote) {
      await act(ctx, member.seatId, 'vote', { approve: true });
    }
  }
  const started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);
  return started;
}

function distance(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function bestMove(exp, target) {
  return [...exp.legalMoves].sort(
    (a, b) => distance(a, target) - distance(b, target) || a.y - b.y || a.x - b.x
  )[0];
}

async function driveParkedFailure(ctx, team, maxSteps = 200) {
  const spots = [
    { x: 2, y: 2 },
    { x: 3, y: 1 },
    { x: 3, y: 3 },
  ];
  for (let step = 0; step < maxSteps; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) return audit;
    let acted = false;
    for (let index = 0; index < team.length; index += 1) {
      const seatId = team[index];
      const view = await snap(ctx, seatId);
      const exp = view.expedition;
      if (!exp || exp.self.down || exp.self.ap <= 0) continue;
      const target = spots[index];
      if (exp.self.x === target.x && exp.self.y === target.y) {
        await act(ctx, seatId, 'expedition', { action: 'wait' });
        acted = true;
        break;
      }
      const move = bestMove(exp, target);
      if (move) {
        await act(ctx, seatId, 'expedition', { action: 'move', x: move.x, y: move.y });
      } else {
        await act(ctx, seatId, 'expedition', { action: 'wait' });
      }
      acted = true;
      break;
    }
    assert.equal(acted, true, 'a conscious expedition seat must still have an action');
  }
  throw new Error('Expedition did not fail within the step budget');
}

/**
 * Reach the objective without any return action. Each step records every
 * team seat's own down flag before acting, so the expected public outcome is
 * derived from the server's participant state, not from the test's input.
 */
async function driveObjective(ctx, team, maxSteps = 400) {
  for (let step = 0; step < maxSteps; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) {
      throw new Error('Expedition ended before a seat reached the objective');
    }
    const views = [];
    for (const seatId of team) {
      views.push([seatId, await snap(ctx, seatId)]);
    }
    const downBySeat = new Map(
      views.map(([seatId, view]) => [seatId, Boolean(view.expedition?.self.down)])
    );
    let acted = false;
    for (const [seatId, view] of views) {
      const exp = view.expedition;
      if (!exp || exp.self.down || exp.self.ap <= 0) continue;
      if (exp.canInteractObjective) {
        const terminal = await act(ctx, seatId, 'expedition', { action: 'interact' });
        return { terminal, downBySeat };
      }
      const move = bestMove(exp, exp.objective);
      if (move) {
        await act(ctx, seatId, 'expedition', { action: 'move', x: move.x, y: move.y });
      } else {
        await act(ctx, seatId, 'expedition', { action: 'wait' });
      }
      acted = true;
      break;
    }
    assert.equal(acted, true, 'a conscious expedition seat must still have an action');
  }
  throw new Error('Expedition did not reach the objective within the step budget');
}

async function successExpedition(store) {
  const ctx = await createHumanRoom(store);
  const { team } = await requiredTeam(ctx);
  await startExpedition(ctx, team);
  const { terminal, downBySeat } = await driveObjective(ctx, team);
  return { ctx, team, terminal, downBySeat };
}

async function failedExpedition(store) {
  const ctx = await createHumanRoom(store);
  const { team } = await requiredTeam(ctx);
  await startExpedition(ctx, team);
  const terminal = await driveParkedFailure(ctx, team);
  return { ctx, team, terminal };
}

test('expedition publishes its result without a return acknowledgement', async () => {
  const store = fastStore();
  const { ctx, team, terminal, downBySeat } = await successExpedition(store);

  // No seat sent a return action. The public outcome must still be there.
  const result = terminal.public.expeditionResult;
  assert.ok(result, 'the public expedition result must exist without any return action');
  assert.equal(result.outcome, 'success');
  assert.equal(terminal.phase, 'playing');
  assert.equal(terminal.public.phase, 'proposing');
  assert.equal('expedition' in terminal.public, false);
  assert.equal('expedition' in terminal, false);

  const living = team.filter((seatId) => downBySeat.get(seatId) === false).sort();
  const downed = team.filter((seatId) => downBySeat.get(seatId) === true).sort();
  assert.equal(living.length > 0, true);
  assert.deepEqual([...result.returnedSeatIds].sort(), living);
  assert.deepEqual([...result.absentSeatIds].sort(), downed);
  assert.deepEqual([...result.injuredSeatIds].sort(), downed);
  assert.deepEqual([...result.team].sort(), [...team].sort());
  assert.equal(result.round, 0);
});

test('a disconnect after the result cannot take the result away or stop council', async () => {
  const store = fastStore();
  const { ctx, team, terminal } = await successExpedition(store);
  const result = terminal.public.expeditionResult;
  assert.ok(result, 'the public expedition result must exist without any return action');
  assert.equal(result.returnedSeatIds.length > 0, true);

  const livingReturnedSeat = result.returnedSeatIds[0];
  assert.equal(team.includes(livingReturnedSeat), true);
  await ctx.store.leave(ctx.roomId, livingReturnedSeat, memberOf(ctx, livingReturnedSeat).token);

  const afterLeave = await snap(ctx, 0);
  assert.deepEqual(afterLeave.public.expeditionResult, result);
  assert.equal(afterLeave.phase, 'playing');
  assert.equal(afterLeave.public.phase, 'proposing');
  assert.equal('expedition' in afterLeave.public, false);

  // Council still accepts ordinary play from a connected seat.
  await act(ctx, 0, 'chat', { text: '議會繼續。' });
  const spoken = await snap(ctx, 0);
  assert.equal(
    spoken.public.chat.some((message) => message.text.includes('議會繼續')),
    true
  );
});

test('a late or forged return command cannot rewrite the published result', async () => {
  const store = fastStore();
  const { ctx, terminal } = await successExpedition(store);
  const result = terminal.public.expeditionResult;
  assert.ok(result, 'the public expedition result must exist without any return action');
  const revision = terminal.revision;

  await assert.rejects(
    actRaw(ctx, 0, {
      type: 'expedition',
      payload: {
        action: 'return',
        returnedSeatIds: [0, 1, 2, 3, 4],
        outcome: 'fail',
      },
      expectedRevision: revision,
    }),
    (error) => error.status === 423 && error.code === 'PHASE_LOCKED'
  );

  const afterForgery = await snap(ctx, 0);
  assert.deepEqual(afterForgery.public.expeditionResult, result);
  assert.equal(afterForgery.public.phase, 'proposing');
  assert.equal(afterForgery.revision, revision);
});

test('non-team seats see the public result without private expedition state', async () => {
  const store = fastStore();
  const { ctx, team, terminal } = await successExpedition(store);
  const result = terminal.public.expeditionResult;
  assert.ok(result, 'the public expedition result must exist without any return action');
  const outsider = [0, 1, 2, 3, 4].find((seatId) => !team.includes(seatId));
  assert.notEqual(outsider, undefined);

  const outsiderView = await snap(ctx, outsider);
  assert.equal('expedition' in outsiderView, false);
  assert.equal('expeditionWitness' in outsiderView.private, false);
  assert.deepEqual(outsiderView.public.expeditionResult, result);
  assert.equal(outsiderView.permittedActions.canExpedition, false);
});

test('downed seats are absent in the public result and keep council agency', async () => {
  const store = fastStore();
  const { ctx, team, terminal } = await failedExpedition(store);
  const result = terminal.public.expeditionResult;
  assert.ok(result, 'the public expedition result must exist without any return action');
  assert.equal(result.outcome, 'fail');
  assert.deepEqual([...result.returnedSeatIds], []);
  assert.deepEqual([...result.absentSeatIds].sort(), [...team].sort());
  assert.deepEqual([...result.injuredSeatIds].sort(), [...team].sort());
  assert.equal(terminal.public.phase, 'proposing');

  const injured = result.injuredSeatIds[0];
  assert.notEqual(injured, undefined);
  let injuredView = await snap(ctx, injured);
  assert.equal('expedition' in injuredView, false);
  assert.equal(injuredView.permittedActions.canChat, true);
  assert.equal(injuredView.permittedActions.canClaim, true);
  await act(ctx, injured, 'chat', { text: '我臥倒了，但仍在議會。' });
  await act(ctx, injured, 'claim', { kind: 'defend', targetId: (injured + 1) % 5 });

  injuredView = await snap(ctx, injured);
  assert.equal(
    injuredView.public.chat.some((message) => message.text.includes('我臥倒了')),
    true
  );
  assert.equal(
    injuredView.public.publicClaims.some((claim) => claim.actorId === injured),
    true
  );

  const eligible = [0, 1, 2, 3, 4].filter(
    (seatId) => !injuredView.public.injuredSeatIds.includes(seatId)
  );
  const required = injuredView.permittedActions.requiredTeamSize;
  assert.equal(eligible.length, required);
  await act(ctx, injuredView.public.leaderIndex, 'propose', { team: eligible });

  injuredView = await snap(ctx, injured);
  assert.equal(injuredView.public.phase, 'voting');
  assert.equal(injuredView.permittedActions.canVote, true);
  await act(ctx, injured, 'vote', { approve: true });
  injuredView = await snap(ctx, injured);
  assert.equal(injuredView.permittedActions.canVote, false, 'the injured vote was accepted');
});
