import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let expedition;
const originalRandom = Math.random;

before(async () => {
  // Pin the role shuffle so the evil-present injury fixtures below are
  // deterministic (seats 2 and 3 are evil for this five-seat composition).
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
  return `return-action-${actionCounter}`;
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
  const host = await store.createRoom({ name: 'Return0', mode });
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < 5; index += 1) {
    const joined = await store.joinRoom(host.joinCode, {
      name: `Return${index}`,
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
  // Guardian/injury fixtures need an evil-present approved team. Read only
  // each seat's own private side and put one evil seat on the team.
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

async function driveObjective(ctx, team, maxSteps = 400) {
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

async function failedExpedition(store) {
  const ctx = await createHumanRoom(store);
  const { team } = await requiredTeam(ctx);
  await startExpedition(ctx, team);
  const returned = await driveParkedFailure(ctx, team);
  assert.equal(returned.public.expeditionResult?.outcome, 'fail');
  return { ctx, team, returned };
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

async function startRoundExpedition(ctx, outcome) {
  const view = await snap(ctx, 0);
  assert.equal(view.public.phase, 'proposing');
  const required = view.permittedActions.requiredTeamSize;
  const injured = view.public.injuredSeatIds ?? [];
  const eligible = [0, 1, 2, 3, 4].filter((seatId) => !injured.includes(seatId));
  assert.equal(eligible.length >= required, true);
  const team = eligible.slice(0, required);
  if (outcome === 'fail') {
    // A guardian hazard (and therefore injuries) only exists when the approved
    // team contains at least one evil seat.
    const evilSeats = [];
    for (const member of ctx.members) {
      const memberView = await snap(ctx, member.seatId);
      if (memberView.private.side === 'evil') evilSeats.push(member.seatId);
    }
    const eligibleEvil = evilSeats.filter((seatId) => team.includes(seatId));
    if (eligibleEvil.length === 0) {
      const replacement = evilSeats.find((seatId) => eligible.includes(seatId));
      if (replacement !== undefined) team[team.length - 1] = replacement;
    }
  }
  await act(ctx, view.public.leaderIndex, 'propose', { team });
  await voteAll(ctx, true);
  const started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);
  return outcome === 'success'
    ? driveObjective(ctx, team)
    : driveParkedFailure(ctx, team);
}

async function voteAll(ctx, approve) {
  for (const member of ctx.members) {
    const view = await snap(ctx, member.seatId);
    if (view.permittedActions.canVote) {
      await act(ctx, member.seatId, 'vote', { approve });
    }
  }
}

test('return publishes success/fail and injuries but not private attacker identity', async () => {
  const store = fastStore();
  const { team, returned } = await failedExpedition(store);
  const result = returned.public.expeditionResult;

  assert.equal(result.outcome, 'fail');
  assert.equal(result.turnCount > 0 && result.turnCount <= 20, true);
  assert.deepEqual(
    [...result.injuredSeatIds].sort((a, b) => a - b),
    [...team].sort((a, b) => a - b)
  );
  assert.equal(result.injuredNames.length, team.length);
  assert.match(result.note, /not public proof|私人遭遇事件不是公開證據/);
  assert.deepEqual(Object.keys(result).sort(), [
    'absentNames',
    'absentSeatIds',
    'injuredNames',
    'injuredSeatIds',
    'note',
    'outcome',
    'returnedNames',
    'returnedSeatIds',
    'round',
    'team',
    'turnCount',
  ]);
  assert.equal('expedition' in returned, false);
  assert.equal('expedition' in returned.public, false);
  assert.notEqual(returned.public.phase, 'mission');
  assert.equal(returned.public.missionResults[0], 'fail');
  assert.equal(returned.public.evilWins, 1);

  for (const key of ['events', 'attackerId', 'betrayer', 'whoAttacked']) {
    assert.equal(key in result, false, `public return must not expose ${key}`);
    assert.equal(JSON.stringify(returned.public).includes(`"${key}"`), false);
  }
});

test('injured seat can still vote, chat and claim', async () => {
  const store = fastStore();
  const { ctx, team, returned } = await failedExpedition(store);
  assert.equal(returned.public.injuredSeatIds.length > 0, true);
  const injured = returned.public.injuredSeatIds[0];

  let injuredView = await snap(ctx, injured);
  assert.equal(injuredView.permittedActions.canChat, true);
  assert.equal(injuredView.permittedActions.canClaim, true);
  await act(ctx, injured, 'chat', { text: '我受傷了，但仍在議會。' });
  await act(ctx, injured, 'claim', { kind: 'defend', targetId: (injured + 1) % 5 });

  injuredView = await snap(ctx, injured);
  assert.equal(
    injuredView.public.chat.some((message) => message.text.includes('我受傷了')),
    true
  );
  assert.equal(
    injuredView.public.publicClaims.some((claim) => claim.actorId === injured),
    true
  );

  const eligible = [0, 1, 2, 3, 4].filter(
    (seatId) => !injuredView.public.injuredSeatIds.includes(seatId)
  );
  const leader = injuredView.public.leaderIndex;
  assert.equal(injuredView.public.phase, 'proposing');
  assert.equal(injuredView.public.expeditionResult.outcome, 'fail');
  await act(ctx, leader, 'propose', { team: eligible });

  injuredView = await snap(ctx, injured);
  assert.equal(injuredView.public.phase, 'voting');
  assert.equal(injuredView.permittedActions.canVote, true);
  await act(ctx, injured, 'vote', { approve: true });
  injuredView = await snap(ctx, injured);
  assert.equal(injuredView.permittedActions.canVote, false, 'the injured vote was accepted');
});

test('injured seat is excluded from the next expedition but keeps council agency', async () => {
  const store = fastStore();
  const { ctx, team, returned } = await failedExpedition(store);
  const injuredSeats = returned.public.injuredSeatIds;
  const injured = injuredSeats[0];
  const eligible = [0, 1, 2, 3, 4].filter((seatId) => !injuredSeats.includes(seatId));
  const leaderView = await snap(ctx, 0);
  const leader = leaderView.public.leaderIndex;
  const required = leaderView.permittedActions.requiredTeamSize;
  assert.equal(eligible.length, required);

  await assert.rejects(
    act(ctx, leader, 'propose', {
      team: [injured, ...eligible.slice(0, required - 1)],
    }),
    (error) => error.status === 409 && error.code === 'TEAM_INJURED'
  );

  await act(ctx, leader, 'propose', { team: eligible });
  await voteAll(ctx, true);

  const started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);
  assert.equal(
    started.public.expedition.team.some((seatId) => injuredSeats.includes(seatId)),
    false
  );
  assert.deepEqual(
    [...started.public.injuredSeatIds].sort((a, b) => a - b),
    [...injuredSeats].sort((a, b) => a - b),
    'the injury badge remains while the seat misses this expedition'
  );

  const injuredView = await snap(ctx, injured);
  assert.equal('expedition' in injuredView, false);
  assert.equal(injuredView.permittedActions.canExpedition, false);
  assert.equal(injuredView.permittedActions.canChat, true);
  assert.equal(injuredView.permittedActions.canClaim, true);
  assert.equal('injuredSeatIds' in injuredView.public, true);

  const nextReturn = await driveObjective(ctx, eligible);
  assert.equal(nextReturn.public.expeditionResult.outcome !== undefined, true);
  for (const seatId of injuredSeats) {
    assert.equal(
      nextReturn.public.injuredSeatIds.includes(seatId),
      false,
      'a council-only injury expires after missing one expedition'
    );
  }
});

test('3-out/1-return restores eligibility and starts the next expedition', () => {
  const restored = expedition.restoreInjuriesAtBoundary([0, 1, 2], [0, 1, 2, 3, 4], 3);
  assert.deepEqual(restored.restoredSeats, [0]);
  assert.deepEqual(restored.injuredSeats, [1, 2]);
  assert.deepEqual(restored.eligibleSeats, [0, 3, 4]);
  assert.equal(restored.eligibleSeats.length, 3);

  const next = expedition.createExpedition('three-out-return', 4, restored.eligibleSeats, () => 'good');
  assert.equal(next.status, 'active');
  assert.equal(next.turn, 1);
  assert.deepEqual(next.team, [0, 3, 4]);
  assert.equal(
    new Set(
      next.team.map(
        (seatId) => `${next.participants[seatId].x},${next.participants[seatId].y}`
      )
    ).size,
    3
  );
  assert.deepEqual(
    [...restored.injuredSeats, ...restored.eligibleSeats].sort((a, b) => a - b),
    [0, 1, 2, 3, 4],
    'the two remaining injured seats keep council membership'
  );
});

test('live 3-out/1-return restores one seat and starts round five legally', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store);
  const outcomes = ['success', 'fail', 'success', 'fail'];
  let lastReturned = null;
  for (const outcome of outcomes) {
    const proposal = await advanceCouncilToProposal(ctx);
    assert.equal(proposal.public.phase, 'proposing');
    lastReturned = await startRoundExpedition(ctx, outcome);
    assert.equal(lastReturned.public.expeditionResult.outcome, outcome);
  }

  const roundFive = await advanceCouncilToProposal(ctx);
  assert.equal(roundFive.phase, 'playing');
  assert.equal(roundFive.public.phase, 'proposing');
  assert.equal(roundFive.public.round, 4);
  const roundThreeInjuries = [...lastReturned.public.expeditionResult.injuredSeatIds].sort(
    (a, b) => a - b
  );
  assert.equal(roundThreeInjuries.length, 3);
  assert.equal(roundFive.public.injuredSeatIds.length, 2);
  const restored = roundThreeInjuries.filter(
    (seatId) => !roundFive.public.injuredSeatIds.includes(seatId)
  );
  assert.deepEqual(restored, [roundThreeInjuries[0]], 'the lowest idle injury returns');

  const required = roundFive.permittedActions.requiredTeamSize;
  const eligible = [0, 1, 2, 3, 4].filter(
    (seatId) => !roundFive.public.injuredSeatIds.includes(seatId)
  );
  assert.equal(required, 3);
  assert.equal(eligible.length, required);
  await act(ctx, roundFive.public.leaderIndex, 'propose', { team: eligible });
  await voteAll(ctx, true);
  const started = await snap(ctx, 0);
  assert.equal(started.public.expedition?.active, true);
  assert.equal(
    started.public.expedition.team.some((seatId) =>
      roundFive.public.injuredSeatIds.includes(seatId)
    ),
    false
  );
  assert.equal(started.public.expedition.team.length, 3);
});

test('classic room has no injury or return state', async () => {
  const store = fastStore();
  const ctx = await createHumanRoom(store, 'classic');
  let view = await snap(ctx);
  assert.equal(view.mode, 'classic');
  assert.equal('expedition' in view, false);
  assert.equal('injuredSeatIds' in view.public, false);
  assert.equal('expeditionResult' in view.public, false);
  assert.equal('expedition' in view.public, false);
  assert.equal('canExpedition' in view.permittedActions, false);

  const { leader, team } = await requiredTeam(ctx);
  await act(ctx, leader, 'propose', { team });
  await voteAll(ctx, true);
  view = await snap(ctx, team[0]);
  assert.equal(view.public.phase, 'mission');
  assert.equal('injuredSeatIds' in view.public, false);
  assert.equal('expeditionResult' in view.public, false);
  assert.equal('expedition' in view.public, false);
  assert.equal('canExpedition' in view.permittedActions, false);
  await act(ctx, team[0], 'mission', { card: 'success' });
  await act(ctx, team[1], 'mission', { card: 'success' });
  view = await snap(ctx, team[0]);
  assert.equal(view.public.missionResults[0], 'success');
  assert.equal('expeditionResult' in view.public, false);
  assert.equal('injuredSeatIds' in view.public, false);
});

test('finished room remains finished and replay clears injuries', async () => {
  const store = fastStore();
  const { ctx, team, returned } = await failedExpedition(store);
  assert.equal(returned.public.injuredSeatIds.length > 0, true);

  const injuredSeats = returned.public.injuredSeatIds;
  const eligible = [0, 1, 2, 3, 4].filter((seatId) => !injuredSeats.includes(seatId));
  const required = (await snap(ctx, 0)).permittedActions.requiredTeamSize;
  assert.equal(eligible.length, required);

  for (let rejection = 0; rejection < 5; rejection += 1) {
    const view = await snap(ctx, 0);
    assert.equal(view.public.phase, 'proposing');
    await act(ctx, view.public.leaderIndex, 'propose', { team: eligible });
    await voteAll(ctx, false);
  }

  let finished = await snap(ctx, 0);
  assert.equal(finished.phase, 'finished');
  assert.equal(finished.public.phase, 'finished');
  assert.equal(finished.public.winner, 'evil');
  assert.equal(finished.public.expeditionResult.outcome, 'fail');
  assert.equal(finished.public.injuredSeatIds.length > 0, true);
  assert.equal(finished.permittedActions.canReplay, true);

  const stillFinished = await ctx.store.getSnapshot(ctx.roomId, 0, memberOf(ctx, 0).token);
  assert.equal(stillFinished.phase, 'finished');
  assert.equal(stillFinished.matchId, finished.matchId);
  let witnessSeat = null;
  for (const seatId of team) {
    const seatView = await snap(ctx, seatId);
    if (Array.isArray(seatView.private.expeditionWitness)) witnessSeat = seatId;
  }
  assert.notEqual(witnessSeat, null, 'a returning seat carries its own witness summary');

  const replayed = await ctx.store.replay(ctx.roomId, 0, memberOf(ctx, 0).token);
  assert.equal(replayed.phase, 'reveal');
  assert.equal(replayed.mode, 'expedition');
  assert.notEqual(replayed.matchId, finished.matchId);
  assert.deepEqual(replayed.public.injuredSeatIds, []);
  assert.equal('expeditionResult' in replayed.public, false);
  assert.equal('expedition' in replayed.public, false);
  const replayedWitness = await snap(ctx, witnessSeat);
  assert.equal(
    'expeditionWitness' in replayedWitness.private,
    false,
    'replay must not retain the prior match private witness summary'
  );
  assert.equal('expedition' in replayed, false);
});
