import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let expedition;
const originalRandom = Math.random;

before(async () => {
  // Pin the role shuffle so the five-seat composition and mission sizes are
  // reproducible; the scenario never reads wall-clock time.
  Math.random = () => 0.5;
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
});

after(async () => {
  Math.random = originalRandom;
  await vite?.close();
});

let actionCounter = 0;

function nextActionId() {
  actionCounter += 1;
  return `return-transition-${actionCounter}`;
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

async function createHumanRoom(store) {
  const host = await store.createRoom({ name: 'Transition0', mode: 'expedition' });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < 5; index += 1) {
    const joined = await store.joinRoom(host.joinCode, {
      name: `Transition${index}`,
    });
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

async function sidesOf(ctx) {
  const good = [];
  const evil = [];
  for (const member of ctx.members) {
    const view = await snap(ctx, member.seatId);
    (view.private.side === 'evil' ? evil : good).push(member.seatId);
  }
  return { good, evil };
}

async function voteAll(ctx, approve) {
  for (const member of ctx.members) {
    const view = await snap(ctx, member.seatId);
    if (view.permittedActions.canVote) {
      await act(ctx, member.seatId, 'vote', { approve });
    }
  }
}

async function proposeAndVote(ctx, team) {
  const view = await snap(ctx, 0);
  await act(ctx, view.public.leaderIndex, 'propose', { team });
  await voteAll(ctx, true);
}

function distance(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function bestMove(exp, target) {
  return [...exp.legalMoves].sort(
    (a, b) => distance(a, target) - distance(b, target) || a.y - b.y || a.x - b.x
  )[0];
}

async function completeReturns(ctx, team) {
  let view = await snap(ctx, 0);
  for (let step = 0; step < team.length * 2 + 4; step += 1) {
    if (view.public.expeditionResult) return view;
    let acted = false;
    for (const seatId of team) {
      const seatView = await snap(ctx, seatId);
      if (seatView.expedition?.self.canReturn) {
        view = await act(ctx, seatId, 'expedition', { action: 'return' });
        acted = true;
        break;
      }
    }
    if (!acted) return view;
  }
  throw new Error('Return stage did not resolve');
}

async function driveParkedFailure(ctx, team, maxSteps = 200) {
  const spots = [
    { x: 2, y: 2 },
    { x: 3, y: 1 },
    { x: 3, y: 3 },
  ];
  for (let step = 0; step < maxSteps; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) return completeReturns(ctx, team);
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

async function driveObjective(ctx, team, maxSteps = 200) {
  for (let step = 0; step < maxSteps; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) return completeReturns(ctx, team);
    let acted = false;
    for (const seatId of team) {
      const view = await snap(ctx, seatId);
      const exp = view.expedition;
      if (!exp || exp.self.down || exp.self.ap <= 0) continue;
      if (exp.canInteractObjective) {
        await act(ctx, seatId, 'expedition', { action: 'interact' });
        acted = true;
        break;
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
  throw new Error('Expedition did not return within the step budget');
}

async function advanceCouncilToProposal(ctx) {
  for (let step = 0; step < 30; step += 1) {
    const view = await snap(ctx, 0);
    if (view.phase === 'finished') return view;
    const phase = view.public.phase;
    if (phase === 'proposing') return view;
    if (phase === 'lake') {
      const holder = view.public.lakeHolder;
      const target = [0, 1, 2, 3, 4].find(
        (seatId) =>
          seatId !== holder && !(view.public.lakeHistory ?? []).includes(seatId)
      );
      assert.notEqual(target, undefined);
      await act(ctx, holder, 'lake', { targetId: target });
      continue;
    }
    if (phase === 'voting') {
      await voteAll(ctx, true);
      continue;
    }
    if (phase === 'assassination') {
      let assassin = null;
      for (const member of ctx.members) {
        const memberView = await snap(ctx, member.seatId);
        if (memberView.private.role === 'assassin') assassin = member.seatId;
      }
      assert.notEqual(assassin, null);
      const target = [0, 1, 2, 3, 4].find((seatId) => seatId !== assassin);
      await act(ctx, assassin, 'assassinate', { targetId: target });
      continue;
    }
    throw new Error(`Unexpected council phase ${String(phase)}`);
  }
  throw new Error('Council did not return to a proposal');
}

function survivorWaypoint(exp) {
  const self = exp.self;
  if (self.x < 6) {
    if (self.y < 4) return { x: self.x, y: self.y + 1 };
    return { x: self.x + 1, y: self.y };
  }
  return { x: 6, y: 2 };
}

/**
 * Deterministic 3-departed fixture. The first two seats walk into guardian
 * range and wait until down; the third waits far away, then walks a safe
 * route to the objective. The return stage is left unresolved for the caller.
 */
async function driveTwoDownAndObjective(ctx, team, maxSteps = 300) {
  assert.equal(team.length, 3);
  const [first, second, survivor] = [...team].sort((a, b) => a - b);
  const firstTarget = { x: 3, y: 1 };
  const secondTarget = { x: 3, y: 2 };
  for (let step = 0; step < maxSteps; step += 1) {
    const audit = await snap(ctx, 0);
    if (!audit.public.expedition?.active) return audit;
    const views = new Map();
    for (const seatId of [first, second, survivor]) {
      views.set(seatId, (await snap(ctx, seatId)).expedition);
    }
    const firstExp = views.get(first);
    const secondExp = views.get(second);
    const survivorExp = views.get(survivor);
    assert.ok(firstExp && secondExp && survivorExp, 'the team keeps its views');

    let actingSeat = null;
    let actingExp = null;
    let target = null;
    if (!firstExp.self.down) {
      actingSeat = first;
      actingExp = firstExp;
      target = firstTarget;
    } else if (!secondExp.self.down) {
      actingSeat = second;
      actingExp = secondExp;
      target = secondTarget;
    } else if (!survivorExp.self.down) {
      actingSeat = survivor;
      actingExp = survivorExp;
      target = survivorExp.canInteractObjective
        ? survivorExp.objective
        : survivorWaypoint(survivorExp);
    }

    if (actingSeat !== null && actingExp.self.ap > 0) {
      if (actingExp.canInteractObjective) {
        await act(ctx, actingSeat, 'expedition', { action: 'interact' });
        continue;
      }
      if (actingExp.self.x === target.x && actingExp.self.y === target.y) {
        await act(ctx, actingSeat, 'expedition', { action: 'wait' });
        continue;
      }
      const move = bestMove(actingExp, target);
      if (move) {
        await act(ctx, actingSeat, 'expedition', {
          action: 'move',
          x: move.x,
          y: move.y,
        });
      } else {
        await act(ctx, actingSeat, 'expedition', { action: 'wait' });
      }
      continue;
    }

    // Spend the remaining living AP without letting the next sacrifice move
    // early and split the guardian's attention.
    let waited = false;
    for (const [seatId, exp] of views) {
      if (exp && !exp.self.down && exp.self.ap > 0) {
        await act(ctx, seatId, 'expedition', { action: 'wait' });
        waited = true;
        break;
      }
    }
    assert.equal(waited, true, 'a conscious expedition seat must still have an action');
  }
  throw new Error('Three-seat fixture did not reach the return stage');
}

test('pure return stage rejects active, non-team, downed and duplicate actions', () => {
  const base = expedition.createExpedition(
    'return-transition',
    0,
    [0, 1, 2],
    () => 'good'
  );
  assert.equal(expedition.expeditionViewFor(base, 0).returning, false);

  const ended = {
    ...base,
    status: 'fail',
    reason: 'all-down',
    participants: {
      ...base.participants,
      2: { ...base.participants[2], hp: 0, ap: 0 },
    },
  };

  assert.throws(
    () => expedition.applyExpeditionReturn(base, { seatId: 0, actionId: 'early' }),
    (error) => error.code === 'RETURN_NOT_READY'
  );
  assert.throws(
    () => expedition.applyExpeditionReturn(ended, { seatId: 4, actionId: 'outsider' }),
    (error) => error.code === 'ACTOR'
  );
  assert.throws(
    () => expedition.applyExpeditionReturn(ended, { seatId: 2, actionId: 'downed' }),
    (error) => error.code === 'ACTOR'
  );
  assert.throws(
    () => expedition.applyExpeditionReturn(ended, { seatId: 0, actionId: '' }),
    (error) => error.code === 'ACTION_INVALID'
  );

  const livingView = expedition.expeditionViewFor(ended, 0);
  const downedView = expedition.expeditionViewFor(ended, 2);
  assert.equal(livingView.returning, true);
  assert.equal(livingView.self.canAct, false);
  assert.equal(livingView.self.canReturn, true);
  assert.equal(downedView.self.canReturn, false);
  assert.equal(downedView.self.down, true);
  assert.equal(expedition.expeditionViewFor(ended, 4), null);

  const firstReturn = expedition.applyExpeditionReturn(ended, {
    seatId: 0,
    actionId: 'seat-0-return',
  });
  assert.deepEqual(firstReturn.returnedSeatIds, [0]);
  assert.equal(expedition.isExpeditionReturnResolved(firstReturn), false);
  assert.throws(
    () =>
      expedition.applyExpeditionReturn(firstReturn, {
        seatId: 0,
        actionId: 'seat-0-return',
      }),
    (error) => error.code === 'DUPLICATE_ACTION'
  );
  assert.throws(
    () =>
      expedition.applyExpeditionReturn(firstReturn, {
        seatId: 0,
        actionId: 'seat-0-again',
      }),
    (error) => error.code === 'DUPLICATE_ACTION'
  );

  const resolved = expedition.applyExpeditionReturn(firstReturn, {
    seatId: 1,
    actionId: 'seat-1-return',
  });
  assert.equal(expedition.isExpeditionReturnResolved(resolved), true);
  assert.throws(
    () =>
      expedition.applyExpeditionReturn(resolved, {
        seatId: 1,
        actionId: 'seat-1-extra',
      }),
    (error) => error.code === 'RETURN_COMPLETE'
  );

  const outcome = expedition.expeditionOutcome(ended);
  assert.deepEqual(outcome.returnedSeatIds, [0, 1]);
  assert.deepEqual(outcome.absentSeatIds, [2]);
  assert.deepEqual(outcome.injuredSeatIds, [2]);
});

test('deterministic 3-departed / 1-returned fixture resumes council with three eligible seats', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const { good, evil } = await sidesOf(ctx);
  assert.equal(evil.length, 2);

  // Round 0 (2 seats): guardian failure removes the first two seats.
  const team0 = [evil[0], good[0]];
  await proposeAndVote(ctx, team0);
  await driveParkedFailure(ctx, team0);
  let view = await advanceCouncilToProposal(ctx);
  assert.equal(view.public.round, 1);
  assert.equal(view.public.evilWins, 1);
  assert.equal(view.permittedActions.requiredTeamSize, 3);
  assert.deepEqual(
    [...view.public.injuredSeatIds].sort((a, b) => a - b),
    [...team0].sort((a, b) => a - b)
  );

  // Round 1 (3 seats): every eligible seat fails; the next boundary restores
  // eligibility without removing anyone from the council.
  const team1 = [0, 1, 2, 3, 4].filter(
    (seatId) => !view.public.injuredSeatIds.includes(seatId)
  );
  assert.equal(team1.length, 3);
  await proposeAndVote(ctx, team1);
  await driveParkedFailure(ctx, team1);
  view = await advanceCouncilToProposal(ctx);
  assert.equal(view.public.round, 2);
  assert.equal(view.public.evilWins, 2);
  assert.equal(view.permittedActions.requiredTeamSize, 2);

  // Round 2 (2 seats): the only eligible pair succeeds, keeping the match
  // alive at two evil wins and one good win.
  const team2 = [0, 1, 2, 3, 4].filter(
    (seatId) => !view.public.injuredSeatIds.includes(seatId)
  );
  assert.equal(team2.length, 2);
  await proposeAndVote(ctx, team2);
  await driveObjective(ctx, team2);
  view = await advanceCouncilToProposal(ctx);
  assert.equal(view.public.round, 3);
  assert.equal(view.public.goodWins, 1);
  assert.equal(view.public.evilWins, 2);
  assert.equal(view.permittedActions.requiredTeamSize, 3);

  // Round 3 (3 seats): one evil seat opens the guardian ambush. Two seats are
  // deliberately downed; the survivor reaches the objective.
  const available = [0, 1, 2, 3, 4].filter(
    (seatId) => !view.public.injuredSeatIds.includes(seatId)
  );
  const evilAvailable = evil.filter((seatId) => available.includes(seatId));
  const goodAvailable = good.filter((seatId) => available.includes(seatId));
  assert.equal(available.length >= 3, true);
  const team3 = [evilAvailable[0], goodAvailable[0], goodAvailable[1]]
    .sort((a, b) => a - b)
    .slice(0, 3);
  assert.equal(team3.length, 3);
  await proposeAndVote(ctx, team3);
  let started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);
  assert.deepEqual(started.public.expedition.team, team3);

  await assert.rejects(
    act(ctx, team3[0], 'expedition', { action: 'return' }),
    (error) => error.status === 423 && error.code === 'PHASE_LOCKED'
  );

  const pending = await driveTwoDownAndObjective(ctx, team3);
  assert.equal(pending.public.expedition?.active, false);
  assert.equal('expeditionResult' in pending.public, false);
  assert.equal(pending.public.phase, 'mission');

  const sortedTeam = [...team3].sort((a, b) => a - b);
  const downed = [sortedTeam[0], sortedTeam[1]];
  const survivor = sortedTeam[2];

  // Every living participant sees its own return action; downed seats cannot.
  for (const seatId of sortedTeam) {
    const seatView = await snap(ctx, seatId);
    assert.equal(seatView.expedition.returning, true);
    if (downed.includes(seatId)) {
      assert.equal(seatView.expedition.self.down, true);
      assert.equal(seatView.expedition.self.canReturn, false);
    } else {
      assert.equal(seatView.expedition.self.down, false);
      assert.equal(seatView.expedition.self.canReturn, true);
    }
  }

  const nonTeam = [0, 1, 2, 3, 4].find((seatId) => !team3.includes(seatId));
  const nonTeamView = await snap(ctx, nonTeam);
  assert.equal('expedition' in nonTeamView, false);
  assert.equal('expeditionWitness' in nonTeamView.private, false);
  assert.equal(nonTeamView.public.expedition?.active, false);
  assert.equal('expeditionResult' in nonTeamView.public, false);

  // Wrong seat, wrong token, downed seat and stale revision are rejected
  // before the survivor can resolve the stage.
  await assert.rejects(
    act(ctx, nonTeam, 'expedition', { action: 'return' }),
    (error) => error.status === 403 && error.code === 'EXPEDITION_ACTOR'
  );
  await assert.rejects(
    act(ctx, downed[0], 'expedition', { action: 'return' }),
    (error) => error.status === 403 && error.code === 'EXPEDITION_ACTOR'
  );
  await assert.rejects(
    ctx.store.act(ctx.roomId, {
      seat: survivor,
      token: 'not-a-token',
      actionId: nextActionId(),
      type: 'expedition',
      payload: { action: 'return' },
      expectedRevision: (await snap(ctx, survivor)).revision,
    }),
    (error) => error.status === 403
  );

  const pendingRevision = (await snap(ctx, survivor)).revision;
  await act(ctx, nonTeam, 'chat', { text: '遠征隊還沒有全部回來。' });
  await assert.rejects(
    actRaw(ctx, survivor, {
      type: 'expedition',
      payload: { action: 'return' },
      actionId: nextActionId(),
      expectedRevision: pendingRevision,
    }),
    (error) => error.status === 409 && error.code === 'STALE_REVISION'
  );

  // Forged client state is ignored: only the server's returned seat list is
  // published, and only after this final living return.
  const forged = await actRaw(ctx, survivor, {
    type: 'expedition',
    payload: {
      action: 'return',
      returnedSeatIds: [...downed],
      absentSeatIds: [],
      injuredSeatIds: [survivor],
      outcome: 'fail',
      status: 'fail',
    },
    actionId: nextActionId(),
    expectedRevision: (await snap(ctx, survivor)).revision,
  });
  const result = forged.public.expeditionResult;
  assert.ok(result);
  assert.equal(result.outcome, 'success');
  assert.deepEqual([...result.returnedSeatIds], [survivor]);
  assert.deepEqual([...result.absentSeatIds], downed);
  assert.deepEqual([...result.injuredSeatIds], downed);
  assert.deepEqual([...result.returnedNames].length, 1);
  assert.equal('expedition' in forged, false);
  assert.equal('expedition' in forged.public, false);

  // Council resumes at proposing. The two downed seats are injured for one
  // expedition but keep chat, claim and vote agency; the three eligible seats
  // can field a full three-seat team with no restoration deadlock.
  assert.equal(forged.phase, 'playing');
  const council = await advanceCouncilToProposal(ctx);
  assert.equal(council.public.phase, 'proposing');
  assert.equal(council.public.round, 4);
  assert.equal(council.permittedActions.requiredTeamSize, 3);
  assert.deepEqual(
    [...council.public.injuredSeatIds].sort((a, b) => a - b),
    downed
  );
  const eligible = [0, 1, 2, 3, 4].filter(
    (seatId) => !council.public.injuredSeatIds.includes(seatId)
  );
  assert.equal(eligible.length, 3);

  for (const seatId of sortedTeam) {
    const seatView = await snap(ctx, seatId);
    assert.equal(seatView.permittedActions.canChat, true);
    assert.equal(seatView.permittedActions.canClaim, true);
    await act(ctx, seatId, 'chat', { text: `座位 ${seatId} 回到議會。` });
    await act(ctx, seatId, 'claim', {
      kind: 'defend',
      targetId: (seatId + 1) % 5,
    });
  }
  const afterChats = await snap(ctx, 0);
  for (const seatId of sortedTeam) {
    assert.equal(
      afterChats.public.chat.some((message) => message.text.includes(`座位 ${seatId}`)),
      true
    );
    assert.equal(
      afterChats.public.publicClaims.some((claim) => claim.actorId === seatId),
      true
    );
  }

  assert.equal(afterChats.public.leaderIndex !== undefined, true);
  await act(ctx, afterChats.public.leaderIndex, 'propose', { team: eligible });
  const voting = await snap(ctx, 0);
  assert.equal(voting.public.phase, 'voting');
  assert.deepEqual([...voting.public.proposedTeam].sort((a, b) => a - b), eligible);
  for (const seatId of sortedTeam) {
    const seatView = await snap(ctx, seatId);
    assert.equal(seatView.permittedActions.canVote, true);
  }
  await voteAll(ctx, true);
  started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);
  assert.equal(started.public.expedition.team.length, 3);
  assert.deepEqual(
    [...started.public.expedition.team].sort((a, b) => a - b),
    eligible
  );
});

test('classic rooms never expose a return stage', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const { good } = await sidesOf(ctx);
  let view = await snap(ctx, 0);
  assert.equal(view.mode, 'expedition');
  const team = good.slice(0, view.permittedActions.requiredTeamSize);
  await proposeAndVote(ctx, team);
  view = await snap(ctx, 0);
  assert.equal(view.public.expedition?.active, true);
  assert.equal(view.expedition.returning, false);

  const classicStore = fastStore();
  const classicCtx = await (async () => {
    const host = await classicStore.createRoom({ name: 'Classic0', mode: 'classic' });
    const members = [{ seatId: 0, token: host.token }];
    for (let index = 1; index < 5; index += 1) {
      const joined = await classicStore.joinRoom(host.joinCode, {
        name: `Classic${index}`,
      });
      members.push({ seatId: joined.seatId, token: joined.token });
    }
    for (const member of members) {
      await classicStore.setReady(host.roomId, member.seatId, member.token, true);
    }
    await classicStore.startRoom(host.roomId, 0, host.token);
    const ctx = { store: classicStore, roomId: host.roomId, members };
    await confirmAll(ctx);
    return ctx;
  })();
  const classicView = await snap(classicCtx, 0);
  assert.equal(classicView.mode, 'classic');
  assert.equal('expedition' in classicView, false);
  assert.equal('expedition' in classicView.public, false);
  assert.equal('expeditionResult' in classicView.public, false);
  assert.equal('injuredSeatIds' in classicView.public, false);
  assert.equal('canExpedition' in classicView.permittedActions, false);
});

test('AI team seats return through the same server action model', async () => {
  // A fixed random value keeps the human leader at seat 0 so the test can
  // propose an AI-only team; the AI then drives and returns by itself.
  const store = room.createRoomStore({ rateLimitMax: 100_000, random: () => 0.1 });
  const host = await store.createRoom({ name: 'AI0', mode: 'expedition' });
  const guest = await store.joinRoom(host.joinCode, { name: 'AI1' });
  const members = [
    { seatId: 0, token: host.token },
    { seatId: guest.seatId, token: guest.token },
  ];
  for (const member of members) {
    await store.setReady(host.roomId, member.seatId, member.token, true);
  }
  await store.startRoom(host.roomId, 0, host.token);
  const ctx = { store, roomId: host.roomId, members };
  await confirmAll(ctx);

  let view = await snap(ctx, 0);
  assert.equal(view.public.phase, 'proposing');
  assert.equal(view.public.leaderIndex, 0);
  assert.equal(view.permittedActions.requiredTeamSize, 2);
  const aiSeats = view.seats
    .filter((seat) => seat.kind === 'ai')
    .map((seat) => seat.id);
  assert.deepEqual(aiSeats, [2, 3, 4]);

  await act(ctx, 0, 'propose', { team: [2, 3] });
  view = await snap(ctx, 0);
  assert.equal(view.public.phase, 'voting');
  await act(ctx, 0, 'vote', { approve: true });
  await act(ctx, 1, 'vote', { approve: true });

  view = await snap(ctx, 0);
  assert.ok(view.public.expeditionResult, 'the AI team resolves its own return stage');
  assert.deepEqual([...view.public.expeditionResult.team], [2, 3]);
  assert.equal(
    view.public.expeditionResult.returnedSeatIds.length >= 1,
    true,
    'at least one living AI seat completed a return action'
  );
  assert.equal('expedition' in view, false);
});
