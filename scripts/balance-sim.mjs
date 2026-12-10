#!/usr/bin/env node
/**
 * Avalon R0 balance study harness.
 *
 * The harness drives the real room store with five human seats. Policies only
 * ever receive their own RoomSnapshot; roles are read separately by the
 * evaluator for reporting and policy assignment. No network and no live LLM.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const R0_EXPEDITION_RULES = Object.freeze({
  playerHp: 3,
  ap: 3,
  attackCooldown: 1,
  guardianHp: 3,
  guardianRange: 2,
  maxTurns: 20,
});

export const MIXES = Object.freeze({
  all_cooperative: {
    label: 'All cooperative',
    policyFor: () => 'cooperative',
  },
  all_cautious: {
    label: 'All cautious',
    policyFor: () => 'cautious',
  },
  all_random: {
    label: 'All random-legal',
    policyFor: () => 'random_legal',
  },
  mixed_covert: {
    label: 'Mixed covert evil',
    policyFor: ({ side }) => (side === 'evil' ? 'evil_covert' : 'cooperative'),
  },
  mixed_early: {
    label: 'Mixed early evil',
    policyFor: ({ side }) => (side === 'evil' ? 'evil_early' : 'cooperative'),
  },
  role_targeted: {
    label: 'Role-targeted evil',
    policyFor: ({ side, role }) =>
      side === 'evil'
        ? role === 'assassin'
          ? 'evil_covert'
          : 'evil_early'
        : role === 'merlin'
          ? 'cautious'
          : 'cooperative',
  },
});

export const MIX_NAMES = Object.freeze(Object.keys(MIXES));
export const MODES = Object.freeze(['classic', 'expedition']);

export const TUNING_CANDIDATES = Object.freeze([
  { id: 'r0', label: 'R0 baseline', rules: {}, lake: true },
  { id: 'guardian_hp_2', label: 'Guardian HP 2', rules: { guardianHp: 2 }, lake: true },
  { id: 'guardian_hp_4', label: 'Guardian HP 4', rules: { guardianHp: 4 }, lake: true },
  { id: 'guardian_range_1', label: 'Guardian range 1', rules: { guardianRange: 1 }, lake: true },
  { id: 'player_hp_2', label: 'Player HP 2', rules: { playerHp: 2 }, lake: true },
  { id: 'player_hp_4', label: 'Player HP 4', rules: { playerHp: 4 }, lake: true },
  { id: 'ap_2', label: 'AP 2', rules: { ap: 2 }, lake: true },
  { id: 'ap_4', label: 'AP 4', rules: { ap: 4 }, lake: true },
  { id: 'cooldown_0', label: 'Cooldown 0', rules: { attackCooldown: 0 }, lake: true },
  { id: 'cooldown_2', label: 'Cooldown 2', rules: { attackCooldown: 2 }, lake: true },
  { id: 'max_turns_15', label: 'Max turns 15', rules: { maxTurns: 15 }, lake: true },
  { id: 'max_turns_25', label: 'Max turns 25', rules: { maxTurns: 25 }, lake: true },
  { id: 'lake_off', label: 'Lake off (control)', rules: {}, lake: false },
]);

const TUNING_MIXES = Object.freeze(['all_cooperative', 'mixed_covert', 'mixed_early']);

// ── Deterministic randomness ─────────────────────────────

function fnv1a(text) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function hashSeed(...parts) {
  return fnv1a(parts.join(':'));
}

export function mulberry32(seed) {
  let state = seed >>> 0;
  return function next() {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function seedRange(start, count) {
  return Array.from({ length: count }, (_, index) => start + index);
}

// ── Statistics ──────────────────────────────────────────

export function wilsonInterval(successes, total) {
  if (total <= 0) return { lower: 0, upper: 1, p: 0, n: 0 };
  const p = successes / total;
  const z = 1.959963984540054;
  const denominator = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denominator;
  const half =
    (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denominator;
  return {
    lower: Math.max(0, centre - half),
    upper: Math.min(1, centre + half),
    p,
    n: total,
  };
}

function mean(values) {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function binomialCoefficient(n, k) {
  if (k < 0 || k > n) return 0;
  let result = 1;
  for (let index = 1; index <= k; index += 1) {
    result = (result * (n - k + index)) / index;
  }
  return result;
}

function mcnemarExact(onlyA, onlyB) {
  const discordant = onlyA + onlyB;
  if (discordant === 0) return 1;
  const tail = Math.min(onlyA, onlyB);
  let mass = 0;
  for (let index = 0; index <= tail; index += 1) {
    mass += binomialCoefficient(discordant, index);
  }
  return Math.min(1, (2 * mass) / 2 ** discordant);
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/**
 * Paired effect: a is the candidate, b is the reference. Each entry is a
 * 0/1 good-win indicator for the same frozen seed and mix.
 */
export function pairedEffect(pairs, resamples = 10000) {
  const n = pairs.length;
  if (n === 0) {
    return {
      n: 0,
      diff: 0,
      meanA: 0,
      meanB: 0,
      ci: { lower: 0, upper: 0 },
      discordant: { onlyA: 0, onlyB: 0 },
      pValue: 1,
    };
  }
  const a = pairs.map((pair) => pair.a);
  const b = pairs.map((pair) => pair.b);
  const meanA = mean(a);
  const meanB = mean(b);
  const onlyA = pairs.filter((pair) => pair.a === 1 && pair.b === 0).length;
  const onlyB = pairs.filter((pair) => pair.a === 0 && pair.b === 1).length;
  const random = mulberry32(hashSeed('bootstrap', n, resamples));
  const diffs = [];
  for (let round = 0; round < resamples; round += 1) {
    let sumA = 0;
    let sumB = 0;
    for (let index = 0; index < n; index += 1) {
      const pick = Math.floor(random() * n);
      sumA += a[pick];
      sumB += b[pick];
    }
    diffs.push((sumA - sumB) / n);
  }
  diffs.sort((left, right) => left - right);
  return {
    n,
    diff: meanA - meanB,
    meanA,
    meanB,
    ci: { lower: percentile(diffs, 0.025), upper: percentile(diffs, 0.975) },
    discordant: { onlyA, onlyB },
    pValue: mcnemarExact(onlyA, onlyB),
  };
}

export function aggregateRows(rows) {
  const statusCounts = {
    valid_win_good: 0,
    valid_win_evil: 0,
    invalid_action: 0,
    stuck: 0,
    timeout: 0,
  };
  for (const row of rows) statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1;
  const valid = rows.filter((row) => row.status.startsWith('valid_win_'));
  const goodWins = valid.filter((row) => row.status === 'valid_win_good').length;
  const evilWins = valid.filter((row) => row.status === 'valid_win_evil').length;
  const expeditions = rows.flatMap((row) => row.expeditions ?? []);
  const expeditionSuccesses = expeditions.filter((entry) => entry.outcome === 'success').length;
  const injuredTotal = expeditions.reduce((sum, entry) => sum + entry.injuredSeatIds.length, 0);
  const firstStrikes = rows.map((row) => row.firstStrike).filter(Boolean);
  return {
    matches: rows.length,
    statusCounts,
    validMatches: valid.length,
    validRate: rows.length === 0 ? 0 : valid.length / rows.length,
    goodWins,
    evilWins,
    goodWinRate: wilsonInterval(goodWins, valid.length),
    evilWinRate: wilsonInterval(evilWins, valid.length),
    meanSteps: mean(rows.map((row) => row.steps)),
    meanRounds: mean(rows.map((row) => row.rounds)),
    totalRejectVotes: rows.reduce((sum, row) => sum + row.rejectVotes, 0),
    claims: rows.reduce((sum, row) => sum + row.claims, 0),
    lakeInspections: rows.reduce((sum, row) => sum + row.lakeInspections, 0),
    expedition: {
      count: expeditions.length,
      successes: expeditionSuccesses,
      fails: expeditions.length - expeditionSuccesses,
      successRate: wilsonInterval(expeditionSuccesses, expeditions.length),
      injuredTotal,
      threeDepartedOneReturning: expeditions.filter((entry) => entry.threeDepartedOneReturning)
        .length,
      restorationEvents: rows.reduce((sum, row) => sum + row.restorationEvents.length, 0),
      timeoutFails: rows.reduce(
        (sum, row) =>
          sum + (row.expeditionTimeoutFails ?? 0),
        0
      ),
    },
    firstStrike: {
      count: firstStrikes.length,
      goodFirst: firstStrikes.filter((entry) => entry.side === 'good').length,
      evilFirst: firstStrikes.filter((entry) => entry.side === 'evil').length,
    },
  };
}

function groupAggregates(rows) {
  const groups = {};
  for (const row of rows) {
    const key = `${row.mix}|${row.mode}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(row);
  }
  return Object.fromEntries(
    Object.entries(groups)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, groupRows]) => [key, aggregateRows(groupRows)])
  );
}

// ── Policy helpers ──────────────────────────────────────

function historyOf(snapshot) {
  return snapshot.public?.history ?? [];
}

function missionEvents(snapshot) {
  return historyOf(snapshot).filter((event) => event.type === 'mission');
}

function voteEvents(snapshot) {
  return historyOf(snapshot).filter((event) => event.type === 'vote');
}

function suspicionScores(snapshot) {
  const scores = new Map();
  for (const event of missionEvents(snapshot)) {
    if (event.fails > 0) {
      for (const seatId of event.team) {
        scores.set(seatId, (scores.get(seatId) ?? 0) + event.fails);
      }
    }
  }
  return scores;
}

function trustedSeats(snapshot) {
  const trusted = new Set();
  for (const event of missionEvents(snapshot)) {
    if (event.fails === 0) {
      for (const seatId of event.team) trusted.add(seatId);
    }
  }
  return trusted;
}

function allSeatIds(snapshot) {
  return snapshot.seats.map((seat) => seat.id).sort((left, right) => left - right);
}

function policyRng(seed, seatId) {
  return mulberry32(hashSeed('policy', seed, seatId));
}

function evilStyle(policyName) {
  if (policyName === 'evil_early' || policyName === 'cooperative') return 'early';
  if (policyName === 'random_legal') return 'random';
  return 'covert';
}

function shuffle(values, random) {
  const copy = [...values];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const pick = Math.floor(random() * (index + 1));
    [copy[index], copy[pick]] = [copy[pick], copy[index]];
  }
  return copy;
}

function observeSnapshot(snapshot, context) {
  const { memory } = context;
  for (const visible of snapshot.private?.visible ?? []) {
    if (visible.label?.includes('邪惡')) memory.knownEvil.add(visible.id);
    if (visible.label?.includes('同伴')) memory.allies.add(visible.id);
  }
  const view = snapshot.expedition;
  if (!view) return;
  if (snapshot.private.side !== 'good') return;
  const others = view.team.filter((seatId) => seatId !== snapshot.private.seatId);
  if (!view.ambush) {
    for (const seatId of others) memory.knownGood.add(seatId);
  } else if (others.length === 1) {
    memory.knownEvil.add(others[0]);
  }
}

function rankGoodTeam(snapshot, context, required, policyName) {
  const self = snapshot.private.seatId;
  const injured = new Set(snapshot.public.injuredSeatIds ?? []);
  const eliminated = new Set(snapshot.public.eliminatedSeats ?? []);
  const seats = allSeatIds(snapshot).filter(
    (seatId) => !injured.has(seatId) && !eliminated.has(seatId)
  );
  const suspicion = suspicionScores(snapshot);
  const trusted = trustedSeats(snapshot);
  const safe = seats.filter((seatId) => !context.memory.knownEvil.has(seatId));
  const score = (seatId) => {
    if (seatId === self) return -1000;
    if (context.memory.knownGood.has(seatId)) return -700;
    if (trusted.has(seatId) && !suspicion.has(seatId)) return -400;
    return (suspicion.get(seatId) ?? 0) * 10 + seatId;
  };
  let ranked = [...safe].sort((left, right) => score(left) - score(right));
  if (policyName === 'cautious') {
    const clean = ranked.filter((seatId) => !suspicion.has(seatId));
    if (clean.length >= required) ranked = clean;
  }
  const team = ranked.slice(0, required);
  if (team.length < required) {
    for (const seatId of seats) {
      if (team.length >= required) break;
      if (!team.includes(seatId)) team.push(seatId);
    }
  }
  return team.slice(0, required);
}

function rankEvilTeam(snapshot, context, required, policyName) {
  const self = snapshot.private.seatId;
  const injured = new Set(snapshot.public.injuredSeatIds ?? []);
  const eliminated = new Set(snapshot.public.eliminatedSeats ?? []);
  const seats = allSeatIds(snapshot).filter(
    (seatId) => !injured.has(seatId) && !eliminated.has(seatId)
  );
  const style = evilStyle(policyName);
  if (style === 'random') {
    return shuffle(seats, context.rng).slice(0, required);
  }
  const suspicion = suspicionScores(snapshot);
  const trusted = trustedSeats(snapshot);
  const score = (seatId) => {
    if (seatId === self) return -1000;
    const ally = context.memory.allies.has(seatId);
    if (style === 'early') {
      if (ally) return -700;
      return (suspicion.get(seatId) ?? 0) * 10 + seatId;
    }
    if (ally) return 500;
    if (trusted.has(seatId)) return -300;
    return (suspicion.get(seatId) ?? 0) * 10 + seatId;
  };
  const team = [...seats].sort((left, right) => score(left) - score(right)).slice(0, required);
  if (!injured.has(self) && !team.includes(self)) team[team.length - 1] = self;
  return team;
}

function chooseTeam(snapshot, context, policyName) {
  const required = snapshot.permittedActions.requiredTeamSize ?? 2;
  if (snapshot.private.side === 'good') {
    return rankGoodTeam(snapshot, context, required, policyName);
  }
  return rankEvilTeam(snapshot, context, required, policyName);
}

function chooseVote(snapshot, context, policyName) {
  const team = snapshot.public.proposedTeam ?? [];
  const self = snapshot.private.seatId;
  const rejectCount = snapshot.public.rejectCount ?? 0;
  const suspicion = suspicionScores(snapshot);
  const style = evilStyle(policyName);
  if (policyName === 'random_legal') {
    if (rejectCount >= 3) return true;
    return context.rng() < 0.5;
  }
  if (rejectCount >= 3) return true;
  if (snapshot.private.side === 'good') {
    if (team.some((seatId) => context.memory.knownEvil.has(seatId))) return false;
    if (team.includes(self)) return true;
    const suspicionTotal = team.reduce((sum, seatId) => sum + (suspicion.get(seatId) ?? 0), 0);
    if (policyName === 'cautious') return suspicionTotal === 0;
    return suspicionTotal < 2;
  }
  if (team.includes(self) || team.some((seatId) => context.memory.allies.has(seatId))) {
    return true;
  }
  if (style === 'covert') return true;
  return false;
}

function chooseMissionCard(snapshot, context, policyName) {
  if (snapshot.private.side === 'good') return 'success';
  if (policyName === 'random_legal') return context.rng() < 0.5 ? 'fail' : 'success';
  const round = snapshot.public.round ?? 0;
  const goodWins = snapshot.public.goodWins ?? 0;
  const evilWins = snapshot.public.evilWins ?? 0;
  if (policyName === 'cooperative') {
    // Cooperative evil still sabotages, but only once betrayal can matter.
    if (goodWins >= 2 || evilWins >= 2 || round >= 1) return 'fail';
    return 'success';
  }
  if (evilStyle(policyName) === 'early') return 'fail';
  if (goodWins >= 2 || evilWins >= 2) return 'fail';
  if (round >= 2) return 'fail';
  return context.rng() < 0.1 ? 'fail' : 'success';
}

function manhattan(left, right) {
  return Math.abs(left.x - right.x) + Math.abs(left.y - right.y);
}

function bestStep(view) {
  const objective = view.objective;
  return [...view.legalMoves].sort(
    (left, right) =>
      manhattan(left, objective) - manhattan(right, objective) ||
      right.x - left.x ||
      left.y - right.y
  )[0];
}

function chooseExpeditionAction(snapshot, context, policyName) {
  const view = snapshot.expedition;
  if (!view) return { type: 'expedition', payload: { action: 'wait' } };
  if (view.returning) return { type: 'expedition', payload: { action: 'return' } };
  const side = snapshot.private.side;
  const style = evilStyle(policyName);
  const turn = view.turn ?? 1;
  if (view.canInteractObjective) {
    if (side !== 'evil') return { type: 'expedition', payload: { action: 'interact' } };
    if (style === 'random') {
      return {
        type: 'expedition',
        payload: context.rng() < 0.5 ? { action: 'interact' } : { action: 'interact', sabotage: true },
      };
    }
    if (style === 'early') {
      return { type: 'expedition', payload: { action: 'interact', sabotage: true } };
    }
    const late = turn >= 10 || (snapshot.public.goodWins ?? 0) >= 2 || (snapshot.public.evilWins ?? 0) >= 2;
    return {
      type: 'expedition',
      payload: late
        ? { action: 'interact', sabotage: true }
        : { action: 'interact' },
    };
  }
  const attackable = view.attackableTeammateIds ?? [];
  const canStrike = (view.self?.cooldown ?? 0) === 0;
  if (canStrike && attackable.length > 0) {
    if (side === 'good') {
      return { type: 'expedition', payload: { action: 'attack', target: attackable[0] } };
    }
    if (style === 'early' && policyName !== 'cooperative') {
      return { type: 'expedition', payload: { action: 'attack', target: attackable[0] } };
    }
    if (style === 'random') {
      if (context.rng() < 0.5) {
        return { type: 'expedition', payload: { action: 'attack', target: attackable[0] } };
      }
    } else if (policyName === 'cooperative' ? turn >= 10 : turn >= 12) {
      return { type: 'expedition', payload: { action: 'attack', target: attackable[0] } };
    }
  }
  if (view.canAttackGuardian) {
    return { type: 'expedition', payload: { action: 'attack', target: 'guardian' } };
  }
  if ((view.legalMoves ?? []).length > 0) {
    if (style === 'random' && context.rng() < 0.25) {
      const moves = view.legalMoves;
      const pick = moves[Math.floor(context.rng() * moves.length)];
      return { type: 'expedition', payload: { action: 'move', x: pick.x, y: pick.y } };
    }
    const step = bestStep(view);
    if (step) return { type: 'expedition', payload: { action: 'move', x: step.x, y: step.y } };
  }
  return { type: 'expedition', payload: { action: 'wait' } };
}

function chooseLakeTarget(snapshot, context, policyName) {
  const self = snapshot.private.seatId;
  const history = snapshot.public.lakeHistory ?? [];
  const eliminated = new Set(snapshot.public.eliminatedSeats ?? []);
  const candidates = allSeatIds(snapshot).filter(
    (seatId) => seatId !== self && !history.includes(seatId) && !eliminated.has(seatId)
  );
  if (candidates.length === 0) return null;
  if (policyName === 'random_legal') {
    return candidates[Math.floor(context.rng() * candidates.length)];
  }
  const suspicion = suspicionScores(snapshot);
  if (snapshot.private.side === 'good') {
    return [...candidates].sort(
      (left, right) =>
        (suspicion.get(right) ?? 0) - (suspicion.get(left) ?? 0) || left - right
    )[0];
  }
  const nonAllies = candidates.filter((seatId) => !context.memory.allies.has(seatId));
  const pool = nonAllies.length > 0 ? nonAllies : candidates;
  return pool[Math.floor(context.rng() * pool.length)];
}

export function chooseAssassinationTarget(snapshot, context, policyName) {
  const self = snapshot.private.seatId;
  const eliminated = new Set(snapshot.public.eliminatedSeats ?? []);
  const legalNonAllies = allSeatIds(snapshot).filter(
    (seatId) =>
      seatId !== self && !eliminated.has(seatId) && !context.memory.allies.has(seatId)
  );
  const legalFallback = allSeatIds(snapshot).filter(
    (seatId) => seatId !== self && !eliminated.has(seatId)
  );
  const pool = legalNonAllies.length > 0 ? legalNonAllies : legalFallback;
  if (pool.length === 0) return null;
  if (policyName === 'random_legal') {
    return pool[Math.floor(context.rng() * pool.length)];
  }
  const suspicion = new Map();
  for (const event of missionEvents(snapshot)) {
    if (event.fails > 0) {
      for (const seatId of event.team) {
        suspicion.set(seatId, (suspicion.get(seatId) ?? 0) + event.fails);
      }
    }
  }
  for (const event of voteEvents(snapshot)) {
    const team = event.proposedTeam ?? [];
    const allied = team.some((seatId) => context.memory.allies.has(seatId));
    if (!allied) continue;
    for (const [seatKey, approve] of Object.entries(event.votes ?? {})) {
      const seatId = Number(seatKey);
      if (approve === false) suspicion.set(seatId, (suspicion.get(seatId) ?? 0) + 2);
    }
  }
  for (const claim of snapshot.public.publicClaims ?? []) {
    if (claim.kind === 'accuse' && context.memory.allies.has(claim.targetId)) {
      suspicion.set(claim.actorId, (suspicion.get(claim.actorId) ?? 0) + 1);
    }
  }
  // Seeded tie-break: two equally suspicious seats must not be ordered by id.
  const tie = new Map(pool.map((seatId) => [seatId, context.rng()]));
  return [...pool].sort(
    (left, right) =>
      (suspicion.get(right) ?? 0) - (suspicion.get(left) ?? 0) ||
      (tie.get(left) ?? 0) - (tie.get(right) ?? 0)
  )[0];
}

function maybeClaim(snapshot, context, policyName) {
  const permitted = snapshot.permittedActions;
  if (!permitted.canClaim) return null;
  const round = snapshot.public.round ?? 0;
  if (context.memory.lastClaimRound === round) return null;
  const failed = (snapshot.public.missionResults ?? []).some((result) => result === 'fail');
  if (!failed && context.rng() > 0.02) return null;
  if (failed && context.rng() > 0.4) return null;

  const self = snapshot.private.seatId;
  const claims = snapshot.public.publicClaims ?? [];
  const eliminated = new Set(snapshot.public.eliminatedSeats ?? []);
  if (snapshot.private.side === 'evil') {
    const accusedAlly = claims.find(
      (claim) => claim.kind === 'accuse' && context.memory.allies.has(claim.targetId)
    );
    if (accusedAlly) {
      context.memory.lastClaimRound = round;
      return { type: 'claim', payload: { kind: 'defend', targetId: accusedAlly.targetId } };
    }
    const targets = allSeatIds(snapshot).filter(
      (seatId) =>
        seatId !== self && !context.memory.allies.has(seatId) && !eliminated.has(seatId)
    );
    if (targets.length === 0) return null;
    context.memory.lastClaimRound = round;
    return {
      type: 'claim',
      payload: {
        kind: 'accuse',
        targetId: targets[Math.floor(context.rng() * targets.length)],
      },
    };
  }
  const suspicion = suspicionScores(snapshot);
  const targets = allSeatIds(snapshot).filter(
    (seatId) =>
      seatId !== self &&
      !eliminated.has(seatId) &&
      !context.memory.knownGood.has(seatId) &&
      !context.memory.knownEvil.has(seatId)
  );
  if (targets.length === 0) return null;
  // Bounded bluff: every good seat sometimes accuses a low-evidence seat, so
  // Merlin's private knowledge is not a deterministic accusation tell.
  const bluff = context.rng() < 0.2;
  const pool = bluff
    ? targets
    : targets.filter((seatId) => !context.memory.knownGood.has(seatId));
  const candidates = pool.length > 0 ? pool : targets;
  const tie = new Map(candidates.map((seatId) => [seatId, context.rng()]));
  const target = [...candidates].sort(
    (left, right) =>
      (suspicion.get(right) ?? 0) - (suspicion.get(left) ?? 0) ||
      (tie.get(left) ?? 0) - (tie.get(right) ?? 0)
  )[0];
  context.memory.lastClaimRound = round;
  return { type: 'claim', payload: { kind: 'accuse', targetId: target } };
}

function decide(policyName, snapshot, context) {
  observeSnapshot(snapshot, context);
  const permitted = snapshot.permittedActions;
  if (snapshot.finale?.active) {
    return chooseFinaleDecision(snapshot, context);
  }
  if (permitted.canConfirmRole) return { type: 'confirm-role', payload: {} };
  const claim = maybeClaim(snapshot, context, policyName);
  if (claim) return claim;
  if (permitted.canPropose) {
    return { type: 'propose', payload: { team: chooseTeam(snapshot, context, policyName) } };
  }
  if (permitted.canVote) {
    return { type: 'vote', payload: { approve: chooseVote(snapshot, context, policyName) } };
  }
  if (permitted.canPlayMission) {
    return {
      type: 'mission',
      payload: { card: chooseMissionCard(snapshot, context, policyName) },
    };
  }
  if (permitted.canExpedition) {
    return chooseExpeditionAction(snapshot, context, policyName);
  }
  if (permitted.canLake) {
    const targetId = chooseLakeTarget(snapshot, context, policyName);
    if (targetId === null) return null;
    return { type: 'lake', payload: { targetId } };
  }
  if (permitted.canAssassinate) {
    const targetId = chooseAssassinationTarget(snapshot, context, policyName);
    if (targetId === null) return null;
    return { type: 'assassinate', payload: { targetId } };
  }
  return null;
}

/**
 * Bounded policy for the interactive finale. It reads only the seat's own
 * public arena view and private role, never the evaluator role map.
 */
function chooseFinaleDecision(snapshot, context) {
  const view = snapshot.finale;
  const self = view?.self;
  if (!view?.active || !self) return null;
  const pick = (values) => values[Math.floor(context.rng() * values.length)];

  if (self.attemptTargets.length > 0 && snapshot.private.role === 'assassin') {
    return { type: 'finale-attempt', payload: { targetId: pick(self.attemptTargets) } };
  }
  if (self.protectTargets.length > 0 && !self.hasProtected && context.rng() < 0.75) {
    return { type: 'finale-protect', payload: { targetId: pick(self.protectTargets) } };
  }
  if (self.legalMoves.length > 0) {
    const others = view.seats.filter((seat) => seat.seatId !== self.seatId);
    const destination = self.legalMoves
      .map((cell) => ({
        cell,
        distance: Math.min(
          ...others.map(
            (seat) => Math.abs(seat.x - cell.x) + Math.abs(seat.y - cell.y)
          )
        ),
      }))
      .sort(
        (left, right) =>
          left.distance - right.distance ||
          left.cell.y - right.cell.y ||
          left.cell.x - right.cell.x
      )[0]?.cell;
    if (destination) {
      return { type: 'finale-move', payload: { x: destination.x, y: destination.y } };
    }
  }
  if (self.protectTargets.length > 0 && !self.hasProtected) {
    return { type: 'finale-protect', payload: { targetId: pick(self.protectTargets) } };
  }
  return null;
}

// ── Match runner ────────────────────────────────────────

function publicSnapshotKey(publicView) {
  return JSON.stringify(compactPublic(publicView));
}

function compactPublic(publicView) {
  const history = publicView.history ?? [];
  return {
    round: publicView.round,
    leaderIndex: publicView.leaderIndex,
    rejectCount: publicView.rejectCount,
    goodWins: publicView.goodWins,
    evilWins: publicView.evilWins,
    phase: publicView.phase,
    proposedTeam: publicView.proposedTeam ?? [],
    lakeHolder: publicView.lakeHolder,
    lakeHistory: publicView.lakeHistory ?? [],
    missionResults: publicView.missionResults ?? [],
    winner: publicView.winner,
    eliminatedSeats: publicView.eliminatedSeats ?? [],
    endReason: publicView.endReason ?? null,
    historyTail: history.slice(-4),
    historyLength: history.length,
    publicClaims: (publicView.publicClaims ?? []).slice(-4),
    pending: publicView.pending,
    injuredSeatIds: publicView.injuredSeatIds ?? [],
    expedition: publicView.expedition,
    expeditionResult: publicView.expeditionResult,
  };
}

function actionKey(decision) {
  if (decision.type === 'expedition') {
    return `expedition_${decision.payload?.action ?? 'unknown'}`;
  }
  return decision.type;
}

function compositionOf(team, rolesBySeat) {
  const sides = team.map((seatId) => rolesBySeat.get(seatId)?.side ?? 'unknown');
  if (sides.every((side) => side === 'good')) return 'all_good';
  if (sides.every((side) => side === 'evil')) return 'all_evil';
  return 'mixed';
}

export async function simulateMatch(engine, spec) {
  const { room } = engine;
  const {
    seed,
    mix,
    mode = 'expedition',
    rules = {},
    lake = true,
    playerCount = 5,
    experimental = false,
    roleComposition,
    casualtyRegime = 'temporary',
    victoryRule = 'classic',
    maxSteps = 5000,
    captureReplay = false,
    observer = null,
    clockStepMs = 1000,
    clockStartMs = 0,
    now: injectedNow,
  } = spec;
  const mixDefinition = MIXES[mix];
  if (!mixDefinition) throw new Error(`Unknown mix: ${mix}`);
  if (!MODES.includes(mode)) throw new Error(`Unknown mode: ${mode}`);

  const research =
    playerCount !== 5 ||
    roleComposition !== undefined ||
    casualtyRegime !== 'temporary' ||
    victoryRule !== 'classic';
  const variantConfig = research
    ? {
        playerCount,
        ...(roleComposition ? { roleComposition } : {}),
        casualtyRegime,
        victoryRule,
      }
    : undefined;

  const gameRandom = mulberry32(hashSeed('avalon-balance-game', seed));
  let virtualNow = clockStartMs;
  const now = injectedNow ?? (() => virtualNow);
  const advanceClock = () => {
    if (!injectedNow) virtualNow += clockStepMs;
  };
  const store = room.createRoomStore({
    now,
    roomTtlMs: 10 ** 12,
    maxRooms: 1,
    maxSeats: playerCount,
    rateLimitMax: 1_000_000,
    rateLimitWindowMs: 0,
    random: gameRandom,
    expeditionRules: rules,
    useLakeOfAvalon: lake,
    ...(variantConfig ? { variant: variantConfig } : {}),
  });

  const host = await store.createRoom({
    name: 'Sim0',
    mode,
    ...(experimental ? { seats: playerCount } : {}),
  });
  const roomId = host.roomId;
  const joinCode = host.joinCode;
  const members = [{ seatId: 0, token: host.token }];
  for (let index = 1; index < playerCount; index += 1) {
    const joined = await store.joinRoom(joinCode, { name: `Sim${index}` });
    members.push({ seatId: joined.seatId, token: joined.token });
  }
  const tokens = new Map(members.map((member) => [member.seatId, member.token]));
  let actorCursor = 0;
  const orderedMembers = () => {
    if (members.length === 0) return [];
    const offset = actorCursor % members.length;
    return [...members.slice(offset), ...members.slice(0, offset)];
  };
  const orderedSeats = (seatIds) => {
    if (seatIds.length === 0) return [];
    const offset = actorCursor % seatIds.length;
    return [...seatIds.slice(offset), ...seatIds.slice(0, offset)];
  };
  const advanceActorCursor = (seatId) => {
    const index = members.findIndex((member) => member.seatId === seatId);
    if (index >= 0) actorCursor = (index + 1) % members.length;
  };
  for (const member of members) {
    await store.setReady(roomId, member.seatId, member.token, true);
  }
  await store.startRoom(roomId, 0, host.token);

  const snapshotOf = (seatId) => store.getSnapshot(roomId, seatId, tokens.get(seatId));

  const roles = [];
  for (const member of members) {
    const snapshot = await snapshotOf(member.seatId);
    roles.push({
      seatId: member.seatId,
      role: snapshot.private.role,
      side: snapshot.private.side,
    });
  }
  const rolesBySeat = new Map(roles.map((entry) => [entry.seatId, entry]));
  const policies = roles.map((entry) => ({
    seatId: entry.seatId,
    side: entry.side,
    role: entry.role,
    policy: mixDefinition.policyFor(entry),
  }));
  const policyBySeat = new Map(policies.map((entry) => [entry.seatId, entry.policy]));
  const contexts = new Map(
    policies.map((entry) => [
      entry.seatId,
      {
        rng: policyRng(seed, entry.seatId),
        memory: {
          knownEvil: new Set(),
          knownGood: new Set(),
          allies: new Set(),
          lastClaimRound: -1,
        },
      },
    ])
  );

  let actionSequence = 0;
  const nextActionId = () => `sim-${seed}-${mode}-${mix}-${actionSequence++}`;

  for (const member of members) {
    await store.act(roomId, {
      seat: member.seatId,
      token: member.token,
      actionId: nextActionId(),
      type: 'confirm-role',
      payload: {},
    });
  }

  const opening = await snapshotOf(0);
  const initialLeader = opening.public.leaderIndex;
  const initialLeaderSide = rolesBySeat.get(initialLeader)?.side ?? null;

  const actionsBySeat = {};
  for (const member of members) actionsBySeat[member.seatId] = { total: 0 };
  const frames = [];
  let lastFrameKey = '';
  let latestPublic = opening.public;
  const claimRecords = new Map();
  const eliminatedAtStep = new Map();
  const eliminatedAtRound = new Map();
  const activeByRound = new Map();
  const spectatorActions = {};
  const expeditions = [];
  const seenExpeditionRounds = new Set();
  const allTimeInjured = new Set();
  const restorationEvents = [];
  const observedEventCounts = new Map();
  let firstStrike = null;
  let assassination = null;
  let expeditionTimeoutFails = 0;
  let invalidReason = null;
  let stuckReason = null;
  let timedOut = false;
  let step = 0;
  let staleRetries = 0;
  let finalSnapshot = null;

  const captureFrame = () => {
    if (!captureReplay) return;
    const key = publicSnapshotKey(latestPublic);
    if (key === lastFrameKey) return;
    lastFrameKey = key;
    if (frames.length >= 400) return;
    frames.push({ step, public: compactPublic(latestPublic) });
  };

  const captureExpeditionView = (snapshot) => {
    const view = snapshot.expedition;
    if (!view) return;
    const round = snapshot.public.round ?? 0;
    const events = view.events ?? [];
    const previous = observedEventCounts.get(round) ?? 0;
    if (events.length <= previous) return;
    for (let index = previous; index < events.length; index += 1) {
      const event = events[index];
      if (
        firstStrike === null &&
        event.kind === 'attack' &&
        event.seatId !== undefined &&
        event.target !== undefined
      ) {
        firstStrike = {
          round,
          turn: event.turn,
          seatId: event.seatId,
          side: rolesBySeat.get(event.seatId)?.side ?? null,
          target: event.target,
        };
      }
    }
    observedEventCounts.set(round, events.length);
  };

  const capturePublicProgress = () => {
    for (const claim of latestPublic.publicClaims ?? []) {
      if (!claimRecords.has(claim.id)) claimRecords.set(claim.id, { ...claim });
    }
    const eliminated = latestPublic.eliminatedSeats ?? [];
    for (const seatId of eliminated) {
      if (!eliminatedAtStep.has(seatId)) {
        eliminatedAtStep.set(seatId, step);
        eliminatedAtRound.set(seatId, latestPublic.round ?? 0);
      }
    }
    const round = latestPublic.round ?? 0;
    if (!activeByRound.has(round)) {
      activeByRound.set(
        round,
        allSeatIds(latestPublic).filter((seatId) => !eliminated.includes(seatId))
      );
    }
    const result = latestPublic.expeditionResult;
    if (!result || seenExpeditionRounds.has(result.round)) return;
    seenExpeditionRounds.add(result.round);
    const team = [...(result.team ?? [])];
    const injured = [...(result.injuredSeatIds ?? [])];
    const restored = team.filter((seatId) => allTimeInjured.has(seatId));
    if (restored.length > 0) {
      restorationEvents.push({ round: result.round, seatIds: restored });
    }
    const departed = team.length;
    const returnedSeatIds = [
      ...(result.returnedSeatIds ?? team.filter((seatId) => !injured.includes(seatId))),
    ];
    const absentSeatIds = [...(result.absentSeatIds ?? injured)];
    expeditions.push({
      round: result.round,
      team,
      outcome: result.outcome,
      turnCount: result.turnCount,
      injuredSeatIds: injured,
      returnedSeatIds,
      absentSeatIds,
      departed,
      returned: returnedSeatIds.length,
      threeDepartedOneReturning: departed === 3 && returnedSeatIds.length === 1,
    });
    if (
      result.outcome === 'fail' &&
      result.turnCount >= (rules.maxTurns ?? R0_EXPEDITION_RULES.maxTurns) &&
      injured.length === 0
    ) {
      expeditionTimeoutFails += 1;
    }
    for (const seatId of injured) allTimeInjured.add(seatId);
  };

  captureFrame();
  capturePublicProgress();

  const findActor = async () => {
    const base = await snapshotOf(0);
    if (base.phase === 'finished') return { finished: true, snapshot: base };
    if (base.phase === 'reveal') {
      for (const member of orderedMembers()) {
        const snapshot = await snapshotOf(member.seatId);
        if (snapshot.permittedActions.canConfirmRole) {
          return { seatId: member.seatId, snapshot };
        }
      }
      return { reason: 'reveal-without-confirmable-seat', snapshot: base };
    }
    if (base.finale?.active) {
      for (const member of orderedMembers()) {
        const snapshot = await snapshotOf(member.seatId);
        if (
          snapshot.permittedActions.canFinaleMove ||
          snapshot.permittedActions.canFinaleProtect ||
          snapshot.permittedActions.canFinaleAttempt
        ) {
          return { seatId: member.seatId, snapshot };
        }
      }
      return { reason: 'finale-without-actor', snapshot: base };
    }
    const phase = base.public.phase;
    if (phase === 'proposing') {
      const leader = base.public.leaderIndex;
      const snapshot = await snapshotOf(leader);
      if (snapshot.permittedActions.canPropose) return { seatId: leader, snapshot };
      return { reason: 'proposing-without-leader-action', snapshot: base };
    }
    if (phase === 'voting') {
      for (const member of orderedMembers()) {
        const snapshot = await snapshotOf(member.seatId);
        if (snapshot.permittedActions.canVote) return { seatId: member.seatId, snapshot };
      }
      return { reason: 'voting-without-voter', snapshot: base };
    }
    if (phase === 'mission') {
      const team = base.public.expedition?.team ?? base.public.proposedTeam ?? [];
      for (const seatId of orderedSeats(team)) {
        const snapshot = await snapshotOf(seatId);
        if (snapshot.permittedActions.canExpedition || snapshot.permittedActions.canPlayMission) {
          return { seatId, snapshot };
        }
      }
      for (const member of orderedMembers()) {
        const snapshot = await snapshotOf(member.seatId);
        if (snapshot.permittedActions.canExpedition || snapshot.permittedActions.canPlayMission) {
          return { seatId: member.seatId, snapshot };
        }
      }
      return { reason: 'mission-without-actor', snapshot: base };
    }
    if (phase === 'lake') {
      const holder = base.public.lakeHolder;
      if (holder !== null && holder !== undefined) {
        const snapshot = await snapshotOf(holder);
        if (snapshot.permittedActions.canLake) return { seatId: holder, snapshot };
      }
      return { reason: 'lake-without-holder', snapshot: base };
    }
    if (phase === 'assassination') {
      for (const member of orderedMembers()) {
        const snapshot = await snapshotOf(member.seatId);
        if (snapshot.permittedActions.canAssassinate) {
          return { seatId: member.seatId, snapshot };
        }
      }
      return { reason: 'assassination-without-assassin', snapshot: base };
    }
    if (phase === 'finished') {
      return { finished: true, snapshot: base };
    }
    return { reason: `unhandled-phase:${String(phase)}`, snapshot: base };
  };

  let clockExpiries = 0;
  const actorOpportunities = Object.fromEntries(members.map((member) => [member.seatId, 0]));
  const finaleActionsBySeat = Object.fromEntries(members.map((member) => [member.seatId, 0]));

  while (true) {
    if (step >= maxSteps) {
      timedOut = true;
      break;
    }
    // A real server settles the deadline before the next action. The room store
    // exposes that path through executeAction, so use a non-policy note only to
    // trigger settlement after the virtual clock reaches the deadline.
    const due = await snapshotOf(0);
    if (due.finale?.active && due.finale.remainingMs <= 0) {
      try {
        await store.act(roomId, {
          seat: 0,
          token: tokens.get(0),
          actionId: nextActionId(),
          type: 'note',
          payload: { text: 'virtual clock deadline settlement' },
        });
      } catch {
        // The settlement may finish the match; the final snapshot is authoritative.
      }
      clockExpiries += 1;
      finalSnapshot = await snapshotOf(0);
      break;
    }
    let found;
    try {
      found = await findActor();
    } catch (error) {
      invalidReason = `snapshot:${error?.code ?? error?.message ?? 'unknown'}`;
      break;
    }
    if (found.finished) {
      finalSnapshot = found.snapshot;
      break;
    }
    if (!found.snapshot) {
      stuckReason = found.reason ?? 'no-actor';
      break;
    }
    const { seatId, snapshot } = found;
    actorOpportunities[seatId] = (actorOpportunities[seatId] ?? 0) + 1;
    if (snapshot.finale?.active) {
      finaleActionsBySeat[seatId] = (finaleActionsBySeat[seatId] ?? 0) + 1;
    }
    advanceActorCursor(seatId);
    if ((snapshot.public.eliminatedSeats ?? []).includes(seatId)) {
      spectatorActions[seatId] = (spectatorActions[seatId] ?? 0) + 1;
    }
    if (observer?.onPolicyInput) observer.onPolicyInput({ seatId, snapshot });
    captureExpeditionView(snapshot);

    const policyName = policyBySeat.get(seatId);
    const context = contexts.get(seatId);
    let decision;
    if (snapshot.expedition?.returning) {
      // The return transition is mechanical; it must not consume a policy
      // decision or shift the seeded policy stream.
      decision = { type: 'expedition', payload: { action: 'return' } };
    } else {
      try {
        decision = decide(policyName, snapshot, context);
      } catch (error) {
        invalidReason = `policy:${error?.message ?? 'unknown'}`;
        break;
      }
    }
    if (!decision) {
      stuckReason = `policy-null:${policyName}:seat-${seatId}:${snapshot.public.phase}`;
      break;
    }

    try {
      const result = await store.act(roomId, {
        seat: seatId,
        token: tokens.get(seatId),
        actionId: nextActionId(),
        type: decision.type,
        payload: decision.payload ?? {},
        expectedRevision: snapshot.revision,
      });
      staleRetries = 0;
      step += 1;
      advanceClock();
      const key = actionKey(decision);
      actionsBySeat[seatId].total = (actionsBySeat[seatId].total ?? 0) + 1;
      actionsBySeat[seatId][decision.type] = (actionsBySeat[seatId][decision.type] ?? 0) + 1;
      actionsBySeat[seatId][key] = (actionsBySeat[seatId][key] ?? 0) + 1;
      if (decision.type === 'assassinate') {
        const targetId = decision.payload?.targetId;
        const targetRole = rolesBySeat.get(targetId)?.role ?? null;
        assassination = {
          actor: seatId,
          target: targetId,
          targetRole,
          hit: targetRole === 'merlin',
        };
      }
      latestPublic = result.public;
      capturePublicProgress();
      captureFrame();
    } catch (error) {
      if (error?.code === 'STALE_REVISION' && staleRetries < 8) {
        staleRetries += 1;
        continue;
      }
      invalidReason = `action:${error?.code ?? error?.message ?? 'unknown'}`;
      break;
    }
  }

  if (!finalSnapshot) {
    try {
      finalSnapshot = await snapshotOf(0);
    } catch (error) {
      finalSnapshot = { phase: 'unknown', public: latestPublic };
      if (!invalidReason) invalidReason = `final-snapshot:${error?.message ?? 'unknown'}`;
    }
  }
  latestPublic = finalSnapshot.public ?? latestPublic;
  if (finalSnapshot.finale?.result?.reason === 'finale_expired') {
    clockExpiries = Math.max(1, clockExpiries);
  }

  const winner = latestPublic.winner ?? null;
  let status;
  if (invalidReason) status = 'invalid_action';
  else if (timedOut) status = 'timeout';
  else if (stuckReason) status = 'stuck';
  else if (finalSnapshot.phase === 'finished' && (winner === 'good' || winner === 'evil')) {
    status = `valid_win_${winner}`;
  } else status = 'stuck';

  const history = latestPublic.history ?? [];
  const missions = history
    .filter((event) => event.type === 'mission')
    .map((event) => ({
      round: event.round,
      team: [...event.team],
      fails: event.fails,
      successes: event.successes,
      outcome: event.fails === 0 ? 'success' : 'fail',
      composition: compositionOf(event.team, rolesBySeat),
    }));
  const totalRejectVotes = history
    .filter((event) => event.type === 'vote')
    .reduce(
      (sum, event) =>
        sum + Object.values(event.votes ?? {}).filter((approve) => approve === false).length,
      0
    );
  let cumulativeGood = 0;
  const goodWinsAfterMission = missions.map((mission) => {
    if (mission.outcome === 'success') cumulativeGood += 1;
    return cumulativeGood;
  });
  const claims = [...claimRecords.values()];
  const claimRecordsForRow = claims.map(({ round, actorId, kind, targetId, text }) => ({
    round,
    actorId,
    kind,
    targetId,
    text,
  }));
  const claimStats = {
    total: claims.length,
    accusations: claims.filter((claim) => claim.kind === 'accuse').length,
    defenses: claims.filter((claim) => claim.kind === 'defend').length,
    correctAccusations: claims.filter(
      (claim) =>
        claim.kind === 'accuse' && rolesBySeat.get(claim.targetId)?.side === 'evil'
    ).length,
    falseAccusations: claims.filter(
      (claim) =>
        claim.kind === 'accuse' && rolesBySeat.get(claim.targetId)?.side === 'good'
    ).length,
    accusationsByEvilActor: claims.filter(
      (claim) =>
        claim.kind === 'accuse' && rolesBySeat.get(claim.actorId)?.side === 'evil'
    ).length,
    accusationsByGoodActor: claims.filter(
      (claim) =>
        claim.kind === 'accuse' && rolesBySeat.get(claim.actorId)?.side === 'good'
    ).length,
  };
  const eliminatedSeats = [...eliminatedAtStep.keys()].sort((a, b) => a - b);
  const finalRound = latestPublic.round ?? 0;
  const spectatorSteps = eliminatedSeats.reduce(
    (sum, seatId) => sum + Math.max(0, step - (eliminatedAtStep.get(seatId) ?? step)),
    0
  );
  const spectatedRounds = eliminatedSeats.reduce(
    (sum, seatId) => sum + Math.max(0, finalRound - (eliminatedAtRound.get(seatId) ?? finalRound)),
    0
  );

  return {
    seed,
    mix,
    mode,
    rules: { ...R0_EXPEDITION_RULES, ...rules },
    lake,
    playerCount,
    roleComposition: roleComposition ?? null,
    casualtyRegime,
    victoryRule,
    status,
    winner,
    valid: status.startsWith('valid_win_'),
    steps: step,
    rejectVotes: totalRejectVotes,
    rounds: missions.length,
    roles,
    policies: policies.map(({ seatId, side, role, policy }) => ({ seatId, side, role, policy })),
    initialLeader,
    initialLeaderSide,
    final: {
      phase: finalSnapshot.phase,
      round: latestPublic.round ?? 0,
      rejectCount: latestPublic.rejectCount ?? 0,
      goodWins: latestPublic.goodWins ?? 0,
      evilWins: latestPublic.evilWins ?? 0,
      missionResults: [...(latestPublic.missionResults ?? [])],
      eliminatedSeats: [...(latestPublic.eliminatedSeats ?? [])],
      endReason: latestPublic.endReason ?? null,
    },
    missions,
    goodWinsAfterMission,
    goodWinsAtThirdMission: goodWinsAfterMission[2] ?? 0,
    reachedThreeGood: goodWinsAfterMission.some((wins) => wins >= 3),
    expeditions,
    threeDepartedOneReturning: expeditions.some((entry) => entry.threeDepartedOneReturning),
    expeditionTimeoutFails,
    restorationEvents,
    firstStrike,
    assassination,
    finale: finalSnapshot.finale
      ? {
          status: finalSnapshot.finale.status,
          result: finalSnapshot.finale.result ?? null,
          participants: [...finalSnapshot.finale.seats.map((seat) => seat.seatId)],
          obstacles: [...finalSnapshot.finale.obstacles],
          attemptUsed: finalSnapshot.finale.attemptMade,
        }
      : null,
    claims: claims.length,
    claimRecords: claimRecordsForRow,
    claimStats,
    eliminatedSeats,
    eliminatedAtStep: Object.fromEntries(eliminatedAtStep),
    eliminatedAtRound: Object.fromEntries(eliminatedAtRound),
    spectatorSteps,
    spectatedRounds,
    spectatorActions,
    activeByRound: Object.fromEntries(
      [...activeByRound.entries()].sort(([left], [right]) => left - right)
    ),
    lakeInspections: history.filter((event) => event.type === 'lake').length,
    actionsBySeat,
    actorOpportunities,
    finaleActionsBySeat,
    clock: {
      source: injectedNow ? 'injected' : 'virtual',
      startMs: clockStartMs,
      stepMs: clockStepMs,
      endMs: injectedNow ? now() : virtualNow,
      expiries: clockExpiries,
    },
    waits: historiesWaitCount(actionsBySeat),
    classicControl: mode === 'classic',
    invalidReason,
    stuckReason,
    replay: captureReplay
      ? {
          frames,
          publicPlayers: (opening.public.players ?? []).map(({ id, name, isAI }) => ({
            id,
            name,
            isAI,
          })),
          publicSeats: (opening.public.seats ?? []).map(({ id, name, kind }) => ({
            id,
            name,
            kind,
          })),
        }
      : undefined,
  };
}

function historiesWaitCount(actionsBySeat) {
  let waits = 0;
  for (const entry of Object.values(actionsBySeat)) {
    waits += entry.expedition_wait ?? 0;
  }
  return waits;
}

export async function runBatch(engine, specs, options = {}) {
  const rows = [];
  const total = specs.length;
  const started = Date.now();
  for (let index = 0; index < specs.length; index += 1) {
    rows.push(await simulateMatch(engine, { ...options, ...specs[index] }));
    if (options.onProgress && (index + 1) % options.onProgress === 0) {
      process.stderr.write(`  ${index + 1}/${total}\n`);
    }
  }
  return { rows, runtimeMs: Date.now() - started };
}

// ── Study orchestration ─────────────────────────────────

function rulesKey(rules) {
  return Object.entries(rules)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}=${value}`)
    .join(',') || 'r0';
}

function candidateSpecs(candidate, seeds, mixes) {
  const specs = [];
  for (const mix of mixes) {
    for (const seed of seeds) {
      specs.push({
        seed,
        mix,
        mode: 'expedition',
        rules: candidate.rules,
        lake: candidate.lake,
      });
    }
  }
  return specs;
}

function tournamentSpecs(seeds) {
  const specs = [];
  for (const mix of MIX_NAMES) {
    for (const mode of MODES) {
      for (const seed of seeds) specs.push({ seed, mix, mode });
    }
  }
  return specs;
}

function pairRows(referenceRows, candidateRows) {
  const index = new Map();
  for (const row of referenceRows) index.set(`${row.mix}|${row.seed}`, row);
  const pairs = [];
  let missing = 0;
  for (const row of candidateRows) {
    const reference = index.get(`${row.mix}|${row.seed}`);
    if (!reference || !row.valid || !reference.valid) {
      missing += 1;
      continue;
    }
    pairs.push({
      mix: row.mix,
      seed: row.seed,
      a: row.status === 'valid_win_good' ? 1 : 0,
      b: reference.status === 'valid_win_good' ? 1 : 0,
    });
  }
  return { pairs, missing };
}

function countRuleChanges(candidate) {
  return Object.keys(candidate.rules).length + (candidate.lake === false ? 1 : 0);
}

function table(headers, rows) {
  const lines = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  return lines.join('\n');
}

function percent(value) {
  return `${(100 * value).toFixed(1)}%`;
}

function ciText(rate) {
  return `${percent(rate.p)} [${percent(rate.lower)}, ${percent(rate.upper)}]`;
}

function summarizeStatus(aggregate) {
  const counts = aggregate.statusCounts;
  return `valid ${aggregate.validMatches}/${aggregate.matches}; good ${counts.valid_win_good}, evil ${counts.valid_win_evil}, invalid ${counts.invalid_action}, stuck ${counts.stuck}, timeout ${counts.timeout}`;
}

function formatCounts(counts) {
  return `G ${counts.valid_win_good} / E ${counts.valid_win_evil} / inv ${counts.invalid_action} / stuck ${counts.stuck} / timeout ${counts.timeout}`;
}

export async function runFullStudy(engine, options = {}) {
  const {
    outDir,
    baselineSeeds = 100,
    tuningSeeds = 40,
    heldOutSeeds = 100,
    progressEvery = 200,
    log = () => {},
  } = options;
  if (!outDir) throw new Error('outDir is required');
  await mkdir(outDir, { recursive: true });
  const startedAt = new Date();
  const phaseTimes = {};
  const baselineSeedList = seedRange(1, baselineSeeds);
  const tuningSeedList = seedRange(1, tuningSeeds);
  const heldOutSeedList = seedRange(10001, heldOutSeeds);

  log(`baseline: ${MIX_NAMES.length} mixes x ${MODES.length} modes x ${baselineSeeds} seeds`);
  let phaseStart = Date.now();
  const baseline = await runBatch(engine, tournamentSpecs(baselineSeedList), {
    onProgress: progressEvery,
  });
  phaseTimes.baselineMs = Date.now() - phaseStart;
  const baselineAggregates = aggregateRows(baseline.rows);
  const baselineGroups = groupAggregates(baseline.rows);
  const classicControlEffects = {};
  for (const mix of MIX_NAMES) {
    const classicRows = baseline.rows.filter(
      (row) => row.mode === 'classic' && row.mix === mix
    );
    const expeditionRows = baseline.rows.filter(
      (row) => row.mode === 'expedition' && row.mix === mix
    );
    const paired = pairRows(classicRows, expeditionRows);
    classicControlEffects[mix] = {
      pairs: paired.pairs.length,
      missing: paired.missing,
      effect: pairedEffect(paired.pairs),
      classic: aggregateRows(classicRows),
      expedition: aggregateRows(expeditionRows),
    };
  }
  log(`baseline done in ${(phaseTimes.baselineMs / 1000).toFixed(1)}s`);

  const r0Results = {
    schema: 'avalon-balance-r0/v1',
    generatedAt: startedAt.toISOString(),
    engine: { base: 'R0', expeditionRules: R0_EXPEDITION_RULES },
    design: {
      seeds: { baseline: baselineSeedList, heldOut: heldOutSeedList, tuning: tuningSeedList },
      mixes: Object.fromEntries(
        MIX_NAMES.map((name) => [name, MIXES[name].label])
      ),
      modes: MODES,
      seats: 5,
      composition: { good: 3, evil: 2 },
      missionSizes: [2, 3, 2, 3, 3],
      lake: true,
      roleAssignment: 'seeded Fisher-Yates over [merlin, assassin, loyal_servant, loyal_servant, minion]',
      leaderAssignment: 'seeded uniform integer in [0,5)',
    },
    runtimeMs: phaseTimes.baselineMs,
    matches: baseline.rows.length,
    aggregate: baselineAggregates,
    byMixMode: baselineGroups,
    classicControlEffects,
    rows: baseline.rows,
  };
  await writeFile(join(outDir, 'r0-results.json'), `${JSON.stringify(r0Results, null, 2)}\n`);

  const r0Summary = [
    '# Avalon R0 baseline — discovery seeds',
    '',
    `Generated ${startedAt.toISOString()} from the actual room store and expedition engine.`,
    '',
    `- Seeds: ${baselineSeedList[0]}..${baselineSeedList.at(-1)} (${baselineSeedList.length} frozen seeds).`,
    `- Mixes: ${MIX_NAMES.length}; modes: classic and expedition; ${baseline.rows.length} full matches.`,
    `- Overall: ${summarizeStatus(baselineAggregates)}.`,
    `- Good win (valid matches): ${ciText(baselineAggregates.goodWinRate)}; evil win: ${ciText(baselineAggregates.evilWinRate)}.`,
    `- Expedition success: ${ciText(baselineAggregates.expedition.successRate)} over ${baselineAggregates.expedition.count} expeditions.`,
    '',
    '## Baseline by mix and mode',
    '',
    table(
      ['Mix', 'Mode', 'Matches', 'Good win', 'Evil win', 'Status counts', 'Mean rounds', 'Mean steps', 'Exp. successes'],
      Object.entries(baselineGroups).map(([key, aggregate]) => {
        const [mix, mode] = key.split('|');
        return [
          mix,
          mode,
          String(aggregate.matches),
          ciText(aggregate.goodWinRate),
          ciText(aggregate.evilWinRate),
          formatCounts(aggregate.statusCounts),
          aggregate.meanRounds.toFixed(2),
          aggregate.meanSteps.toFixed(1),
          mode === 'expedition'
            ? `${aggregate.expedition.successes}/${aggregate.expedition.count}`
            : '—',
        ];
      })
    ),
    '',
    '## Expedition return metrics',
    '',
    `- Expedition outcomes: ${baselineAggregates.expedition.successes} success / ${baselineAggregates.expedition.fails} fail.`,
    `- Injured returns: ${baselineAggregates.expedition.injuredTotal}.`,
    `- Literal 3-departed / 1-returning cases: ${baselineAggregates.expedition.threeDepartedOneReturning}.`,
    `- Restoration events: ${baselineAggregates.expedition.restorationEvents}.`,
    `- Expedition timeout fails: ${baselineAggregates.expedition.timeoutFails}.`,
    `- First observed strikes: good ${baselineAggregates.firstStrike.goodFirst}, evil ${baselineAggregates.firstStrike.evilFirst}, unknown ${baselineAggregates.firstStrike.count - baselineAggregates.firstStrike.goodFirst - baselineAggregates.firstStrike.evilFirst}.`,
    '',
    '## Composition enumeration (5 seats, 3 good / 2 evil)',
    '',
    `2-person teams: C(5,2) = 10. All-good = 3, mixed = 6, all-evil = 1.`,
    `3-person teams: C(5,3) = 10. All-good = 1, two-good/one-evil = 6, one-good/two-evil = 3, all-evil = 0.`,
    '',
    'A good member of a 2-person expedition team sees `ambush`; because that seat knows it is good, `ambush=false` proves the teammate good and `ambush=true` proves the teammate evil. This is certainty (P=1), not a 50% prior. On 3-person teams `ambush=false` proves all three good; `ambush=true` leaves at least one evil but not who.',
    '',
    '## Classic control vs expedition (paired by seed)',
    '',
    table(
      ['Mix', 'Classic good win', 'Expedition good win', 'Paired Δ expedition−classic', 'McNemar p', 'Expedition success'],
      MIX_NAMES.map((mix) => {
        const entry = classicControlEffects[mix];
        return [
          mix,
          ciText(entry.classic.goodWinRate),
          ciText(entry.expedition.goodWinRate),
          `${(100 * entry.effect.diff).toFixed(1)} pts [${(100 * entry.effect.ci.lower).toFixed(1)}, ${(100 * entry.effect.ci.upper).toFixed(1)}]`,
          entry.effect.pValue.toFixed(4),
          `${entry.expedition.expedition.successes}/${entry.expedition.expedition.count}`,
        ];
      })
    ),
    '',
    '## Classification',
    '',
    '`invalid_action`, `stuck`, and `timeout` are recorded separately and excluded from win-rate denominators. Win rates use Wilson 95% intervals. These are synthetic policies, not human-fun evidence.',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'r0-summary.md'), r0Summary);

  // ── Discovery tuning ──
  log(`tuning: ${TUNING_CANDIDATES.length} candidates x ${TUNING_MIXES.length} mixes x ${tuningSeeds} seeds`);
  phaseStart = Date.now();
  const referenceRows = baseline.rows.filter(
    (row) =>
      row.mode === 'expedition' &&
      TUNING_MIXES.includes(row.mix) &&
      tuningSeedList.includes(row.seed)
  );
  const classicReferenceRows = baseline.rows.filter(
    (row) =>
      row.mode === 'classic' &&
      TUNING_MIXES.includes(row.mix) &&
      tuningSeedList.includes(row.seed)
  );
  const tuningCandidates = [];
  for (const candidate of TUNING_CANDIDATES) {
    let rows;
    let runtimeMs = 0;
    if (candidate.id === 'r0') {
      rows = referenceRows;
    } else {
      const batch = await runBatch(
        engine,
        candidateSpecs(candidate, tuningSeedList, TUNING_MIXES),
        { onProgress: progressEvery }
      );
      rows = batch.rows;
      runtimeMs = batch.runtimeMs;
    }
    const aggregate = aggregateRows(rows);
    const vsClassic = pairRows(classicReferenceRows, rows);
    const effect = pairedEffect(vsClassic.pairs);
    tuningCandidates.push({
      id: candidate.id,
      label: candidate.label,
      rules: candidate.rules,
      lake: candidate.lake,
      matches: rows.length,
      runtimeMs,
      aggregate,
      pairedVsClassic: effect,
      pairedMissing: vsClassic.missing,
      ruleChanges: countRuleChanges(candidate),
      score: Math.abs(effect.diff),
    });
  }
  phaseTimes.tuningMs = Date.now() - phaseStart;

  const r0Candidate = tuningCandidates.find((candidate) => candidate.id === 'r0');
  const eligible = tuningCandidates
    .filter(
      (candidate) =>
        candidate.id !== 'r0' &&
        candidate.aggregate.validRate >= 0.98 &&
        candidate.aggregate.statusCounts.invalid_action === 0 &&
        candidate.aggregate.statusCounts.stuck === 0
    )
    .sort(
      (left, right) =>
        left.score - right.score ||
        left.ruleChanges - right.ruleChanges ||
        left.id.localeCompare(right.id)
    );
  const fallback = tuningCandidates
    .filter((candidate) => candidate.id !== 'r0')
    .sort((left, right) => right.aggregate.validRate - left.aggregate.validRate || left.id.localeCompare(right.id));
  const selected = eligible[0] ?? fallback[0];
  const selectionRule =
    'Eligible = >=98% valid, zero invalid/stuck. Among eligible, minimise |paired good-win difference vs the classic R0 control on the same discovery seeds|, then prefer the smaller rule change and the lexical id.';

  log(`tuning done in ${(phaseTimes.tuningMs / 1000).toFixed(1)}s; selected ${selected.id}`);

  // ── Held-out paired evaluation ──
  log(`held-out: ${MIX_NAMES.length} mixes x ${heldOutSeeds} seeds x {R0, ${selected.id}}`);
  phaseStart = Date.now();
  const r0HeldOut = await runBatch(
    engine,
    tournamentSpecs(heldOutSeedList).filter((spec) => spec.mode === 'expedition'),
    { onProgress: progressEvery }
  );
  const candidateHeldOut = await runBatch(
    engine,
    MIX_NAMES.flatMap((mix) =>
      heldOutSeedList.map((seed) => ({
        seed,
        mix,
        mode: 'expedition',
        rules: selected.rules,
        lake: selected.lake,
      }))
    ),
    { onProgress: progressEvery }
  );
  phaseTimes.heldOutMs = Date.now() - phaseStart;
  const heldOutPairs = pairRows(r0HeldOut.rows, candidateHeldOut.rows);
  const heldOutEffect = pairedEffect(heldOutPairs.pairs);
  const heldOutR0 = aggregateRows(r0HeldOut.rows);
  const heldOutCandidate = aggregateRows(candidateHeldOut.rows);
  const heldOutByMix = MIX_NAMES.map((mix) => {
    const referenceRows = r0HeldOut.rows.filter((row) => row.mix === mix);
    const candidateRows = candidateHeldOut.rows.filter((row) => row.mix === mix);
    const paired = pairRows(referenceRows, candidateRows);
    return {
      mix,
      effect: pairedEffect(paired.pairs),
      r0: aggregateRows(referenceRows),
      candidate: aggregateRows(candidateRows),
    };
  });

  const discoveryImprovement = r0Candidate.score - selected.score;
  const heldOutBalanceShift = Math.abs(heldOutEffect.diff);
  const heldOutCompletionNotWorse =
    heldOutCandidate.validRate >= heldOutR0.validRate - 0.005;
  const heldOutUncertaintyBand =
    heldOutEffect.ci.lower >= -0.1 && heldOutEffect.ci.upper <= 0.1;
  const timingBenefit =
    heldOutCandidate.expedition.timeoutFails < heldOutR0.expedition.timeoutFails;
  const expeditionSuccessRateChange =
    heldOutCandidate.expedition.successRate.p - heldOutR0.expedition.successRate.p;
  const injuryChange =
    heldOutCandidate.expedition.injuredTotal - heldOutR0.expedition.injuredTotal;
  const threeOutOneReturnChange =
    heldOutCandidate.expedition.threeDepartedOneReturning -
    heldOutR0.expedition.threeDepartedOneReturning;
  const recommendCandidate =
    discoveryImprovement >= 0.02 &&
    heldOutBalanceShift <= 0.05 &&
    heldOutCompletionNotWorse &&
    heldOutUncertaintyBand;

  const recommendation = {
    decision: recommendCandidate ? 'review_candidate' : 'keep_r0',
    selectedCandidate: selected.id,
    selectedLabel: selected.label,
    text: recommendCandidate
      ? `The discovery rule selects ${selected.label} because it moves expedition good-win closer to the classic control without a completion loss. On held-out seeds it changed the good-win rate by ${(100 * heldOutEffect.diff).toFixed(1)} pts (95% CI [${(100 * heldOutEffect.ci.lower).toFixed(1)}, ${(100 * heldOutEffect.ci.upper).toFixed(1)}]), expedition success by ${(100 * expeditionSuccessRateChange).toFixed(1)} pts, injuries by ${injuryChange}, and 3-departed/1-returning cases by ${threeOutOneReturnChange}. Treat ${selected.label} as a bounded review candidate for the injury/return profile, not as a demonstrated balance improvement or a live default change.`
      : `No candidate clears the predeclared bar for a live change. Keep R0 defaults; ${selected.label} is reported only as the best discovery candidate. On held-out seeds it changed the good-win rate by ${(100 * heldOutEffect.diff).toFixed(1)} pts (95% CI [${(100 * heldOutEffect.ci.lower).toFixed(1)}, ${(100 * heldOutEffect.ci.upper).toFixed(1)}]), expedition success by ${(100 * expeditionSuccessRateChange).toFixed(1)} pts, injuries by ${injuryChange}, and 3-departed/1-returning cases by ${threeOutOneReturnChange}. That is at best a safety/activity trade-off, not a demonstrated balance improvement.`,
    reasons: {
      discoveryImprovement,
      heldOutBalanceShift,
      heldOutCompletionNotWorse,
      heldOutUncertaintyBand,
      timingBenefit,
      expeditionSuccessRateChange,
      injuryChange,
      threeOutOneReturnChange,
      heldOutEffectCI: heldOutEffect.ci,
      classicControlUsed: true,
      idealFiftyPercentAssumed: false,
    },
  };

  const tuningResults = {
    schema: 'avalon-balance-tuning/v1',
    generatedAt: new Date().toISOString(),
    design: {
      discoverySeeds: tuningSeedList,
      heldOutSeeds: heldOutSeedList,
      tuningMixes: TUNING_MIXES,
      heldOutMixes: MIX_NAMES,
      selectionRule,
      candidates: TUNING_CANDIDATES,
      note: 'One variable at a time. Every candidate is reported, including null/negative. R0 rows on discovery are reused from the baseline run.',
    },
    runtime: phaseTimes,
    candidates: tuningCandidates,
    selected: selected.id,
    selectionReason: selectionRule,
    heldOut: {
      reference: 'R0',
      candidate: selected.id,
      seedCount: heldOutSeedList.length,
      pairs: heldOutPairs.pairs,
      missingPairs: heldOutPairs.missing,
      effect: heldOutEffect,
      r0: heldOutR0,
      candidate: heldOutCandidate,
      byMix: heldOutByMix,
    },
    recommendation,
  };
  await writeFile(join(outDir, 'tuning-results.json'), `${JSON.stringify(tuningResults, null, 2)}\n`);

  const tuningSummary = [
    '# Avalon expedition tuning — one variable at a time',
    '',
    `Generated ${new Date().toISOString()}. Discovery seeds: ${tuningSeedList.length} (${tuningSeedList[0]}..${tuningSeedList.at(-1)}), mixes: ${TUNING_MIXES.join(', ')}.`,
    `Held-out seeds: ${heldOutSeedList.length} (${heldOutSeedList[0]}..${heldOutSeedList.at(-1)}), all mixes. Held-out seeds were never used for candidate selection.`,
    '',
    `Selection rule: ${selectionRule}`,
    '',
    '## All discovery candidates',
    '',
    table(
      [
        'Candidate',
        'Rules',
        'Valid',
        'Good win',
        'Evil win',
        'Exp. success',
        'Injuries',
        '3-out/1-return',
        'Vs classic Δ good',
        'Score',
        'Notes',
      ],
      tuningCandidates.map((candidate) => [
        candidate.label,
        candidate.id === 'r0' ? 'R0' : `${rulesKey(candidate.rules)}${candidate.lake === false ? ',lake=off' : ''}`,
        `${candidate.aggregate.validMatches}/${candidate.aggregate.matches}`,
        ciText(candidate.aggregate.goodWinRate),
        ciText(candidate.aggregate.evilWinRate),
        candidate.aggregate.expedition.count === 0
          ? '—'
          : `${candidate.aggregate.expedition.successes}/${candidate.aggregate.expedition.count}`,
        String(candidate.aggregate.expedition.injuredTotal),
        String(candidate.aggregate.expedition.threeDepartedOneReturning),
        `${(100 * candidate.pairedVsClassic.diff).toFixed(1)} pts`,
        candidate.score.toFixed(3),
        candidate.id === selected.id ? 'selected (discovery)' : '',
      ])
    ),
    '',
    '## Held-out evaluation (paired by frozen seed and mix)',
    '',
    `- R0: ${summarizeStatus(heldOutR0)}.`,
    `- ${selected.label}: ${summarizeStatus(heldOutCandidate)}.`,
    `- Paired good-win effect (${selected.id} − R0): ${(100 * heldOutEffect.diff).toFixed(1)} pts; 95% bootstrap CI [${(100 * heldOutEffect.ci.lower).toFixed(1)}, ${(100 * heldOutEffect.ci.upper).toFixed(1)}]; exact McNemar p=${heldOutEffect.pValue.toFixed(4)}; n=${heldOutEffect.n}.`,
    `- Expedition success: R0 ${heldOutR0.expedition.successes}/${heldOutR0.expedition.count}; ${selected.label} ${heldOutCandidate.expedition.successes}/${heldOutCandidate.expedition.count}.`,
    `- Injuries: R0 ${heldOutR0.expedition.injuredTotal}; ${selected.label} ${heldOutCandidate.expedition.injuredTotal}.`,
    `- 3-departed/1-returning: R0 ${heldOutR0.expedition.threeDepartedOneReturning}; ${selected.label} ${heldOutCandidate.expedition.threeDepartedOneReturning}.`,
    '',
    '### Held-out effect by mix',
    '',
    table(
      [
        'Mix',
        `R0 good win`,
        `${selected.label} good win`,
        'Paired Δ',
        '95% CI',
        'McNemar p',
        'Expedition success R0',
        'Expedition success candidate',
        'Injuries R0 / candidate',
      ],
      heldOutByMix.map((entry) => [
        entry.mix,
        ciText(entry.r0.goodWinRate),
        ciText(entry.candidate.goodWinRate),
        `${(100 * entry.effect.diff).toFixed(1)} pts`,
        `[${(100 * entry.effect.ci.lower).toFixed(1)}, ${(100 * entry.effect.ci.upper).toFixed(1)}]`,
        entry.effect.pValue.toFixed(4),
        `${entry.r0.expedition.successes}/${entry.r0.expedition.count}`,
        `${entry.candidate.expedition.successes}/${entry.candidate.expedition.count}`,
        `${entry.r0.expedition.injuredTotal} / ${entry.candidate.expedition.injuredTotal}`,
      ])
    ),
    '',
    '## Recommendation',
    '',
    recommendation.text,
    '',
    `- Decision: \`${recommendation.decision}\`.`,
    `- Discovery improvement over R0: ${(100 * discoveryImprovement).toFixed(1)} pts (absolute good-win gap vs classic).`,
    `- Held-out balance shift: ${(100 * heldOutBalanceShift).toFixed(1)} pts.`,
    `- No live default is changed by this study. No 50% win-rate ideal is assumed.`,
    '',
  ].join('\n');
  await writeFile(join(outDir, 'tuning-summary.md'), tuningSummary);

  // ── Representative replays ──
  phaseStart = Date.now();
  const replayDir = join(outDir, 'replays');
  await mkdir(replayDir, { recursive: true });
  const expeditionRows = baseline.rows.filter((row) => row.mode === 'expedition');
  const goodWinPick = expeditionRows.find((row) => row.status === 'valid_win_good');
  const evilWinPick =
    expeditionRows.find(
      (row) => row.status === 'valid_win_evil' && row.mix !== goodWinPick?.mix
    ) ?? expeditionRows.find((row) => row.status === 'valid_win_evil');
  const sameMatch = (row, other) =>
    row && other && row.mix === other.mix && row.seed === other.seed;
  const injuryPick =
    expeditionRows.find(
      (row) =>
        row.threeDepartedOneReturning &&
        !sameMatch(row, goodWinPick) &&
        !sameMatch(row, evilWinPick)
    ) ??
    expeditionRows.find(
      (row) =>
        row.expeditions.some((entry) => entry.injuredSeatIds.length > 0) &&
        !sameMatch(row, goodWinPick) &&
        !sameMatch(row, evilWinPick)
    ) ??
    expeditionRows.find((row) => row.expeditions.length > 0);
  const replayPicks = [
    {
      file: 'replay-good-win.json',
      label: 'Public timeline: good win',
      row: goodWinPick,
    },
    {
      file: 'replay-evil-win.json',
      label: 'Public timeline: evil win',
      row: evilWinPick,
    },
    {
      file: 'replay-expedition-injury.json',
      label: 'Public timeline: 3-departed / 1-returning expedition',
      row: injuryPick,
    },
  ];
  const replayFiles = [];
  for (const pick of replayPicks) {
    if (!pick.row) continue;
    const replay = await simulateMatch(engine, {
      seed: pick.row.seed,
      mix: pick.row.mix,
      mode: pick.row.mode,
      rules: {},
      lake: true,
      captureReplay: true,
      maxSteps: 5000,
    });
    const payload = {
      label: pick.label,
      seed: pick.row.seed,
      mix: pick.row.mix,
      mode: pick.row.mode,
      status: replay.status,
      winner: replay.winner,
      note:
        'Only public RoomSnapshot projections are included. Expedition events, mission cards, roles, sides and policy internals are deliberately absent.',
      publicTimeline: replay.replay.frames,
      publicPlayers: replay.replay.publicPlayers,
      publicSeats: replay.replay.publicSeats,
      publicSummary: {
        final: replay.final,
        missions: replay.missions.map(({ round, team, fails, successes, outcome }) => ({
          round,
          team,
          fails,
          successes,
          outcome,
        })),
        expeditions: replay.expeditions,
        claims: replay.claims,
        rejectVotes: replay.rejectVotes,
      },
    };
    await writeFile(join(replayDir, pick.file), `${JSON.stringify(payload, null, 2)}\n`);
    replayFiles.push(join(replayDir, pick.file));
  }
  phaseTimes.replaysMs = Date.now() - phaseStart;

  // ── Portal report + README ──
  const totalRuntimeMs =
    phaseTimes.baselineMs + phaseTimes.tuningMs + phaseTimes.heldOutMs + phaseTimes.replaysMs;
  const hardware = {
    platform: platform(),
    release: release(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? 'unknown',
    memoryBytes: totalmem(),
    node: process.version,
  };
  const reportData = {
    schema: 'avalon-balance-report/v1',
    generatedAt: new Date().toISOString(),
    goal: 'Shared MA Goal #202 — Avalon R0 balance study',
    engine: 'actual src/server/room.ts + src/server/expedition.ts + src/engine/*',
    r0: {
      seeds: baselineSeedList,
      matches: baseline.rows.length,
      statusCounts: baselineAggregates.statusCounts,
      aggregate: baselineAggregates,
      byMixMode: baselineGroups,
    },
    tuning: {
      discoverySeeds: tuningSeedList,
      heldOutSeeds: heldOutSeedList,
      candidates: tuningCandidates.map((candidate) => ({
        id: candidate.id,
        label: candidate.label,
        rules: candidate.rules,
        lake: candidate.lake,
        matches: candidate.matches,
        validMatches: candidate.aggregate.validMatches,
        goodWinRate: candidate.aggregate.goodWinRate,
        evilWinRate: candidate.aggregate.evilWinRate,
        expedition: candidate.aggregate.expedition,
        pairedVsClassic: candidate.pairedVsClassic,
        score: candidate.score,
      })),
      selected: selected.id,
      selectionRule,
      heldOut: {
        effect: heldOutEffect,
        r0: heldOutR0,
        candidate: heldOutCandidate,
        byMix: heldOutByMix,
      },
      recommendation,
    },
    artifacts: {
      r0Results: 'r0-results.json',
      r0Summary: 'r0-summary.md',
      tuningResults: 'tuning-results.json',
      tuningSummary: 'tuning-summary.md',
      replays: replayFiles.map((path) => path.split('/').slice(-2).join('/')),
      readme: 'README.md',
    },
    warnings: [
      'Synthetic scripted policies are not evidence about human fun or table talk.',
      'Held-out seeds are disjoint from discovery/tuning seeds.',
      'No live provider, no network, no PAYG, no deploy, no live default change.',
      'Invalid/stuck/timeout matches are excluded from win-rate denominators and reported separately.',
    ],
  };
  await writeFile(join(outDir, 'report-data.json'), `${JSON.stringify(reportData, null, 2)}\n`);

  const readme = [
    '# Avalon R0 balance study — results',
    '',
    `Generated ${new Date().toISOString()} on branch \`goal-202/avalon-p1-playable-prototype\`.`,
    '',
    '## Exact commands',
    '',
    '```bash',
    '# harness test (TDD)',
    'node --test tests/balance-sim.test.mjs',
    '',
    '# full study (actual room/engine, writes this directory)',
    'node scripts/balance-sim.mjs --out /home/mysti/shared-ma-delivery-20261207/avalon/results \\',
    `  --baseline-seeds ${baselineSeeds} --tuning-seeds ${tuningSeeds} --held-out-seeds ${heldOutSeeds}`,
    '```',
    '',
    '## Denominators and seeds',
    '',
    `- Baseline discovery seeds: ${baselineSeedList.length} (${baselineSeedList[0]}..${baselineSeedList.at(-1)}), all ${MIX_NAMES.length} mixes, both classic and expedition: ${baseline.rows.length} full matches.`,
    `- Tuning discovery seeds: ${tuningSeedList.length} (${tuningSeedList[0]}..${tuningSeedList.at(-1)}), mixes ${TUNING_MIXES.join(', ')}, ${TUNING_CANDIDATES.length} one-variable candidates.`,
    `- Frozen held-out seeds: ${heldOutSeedList.length} (${heldOutSeedList[0]}..${heldOutSeedList.at(-1)}), all ${MIX_NAMES.length} mixes, paired R0 vs ${selected.id}: ${heldOutEffect.n} usable pairs (${heldOutPairs.missing} excluded because one arm was not a valid decided match).`,
    `- Total runtime: ${(totalRuntimeMs / 1000).toFixed(1)}s. Baseline ${(phaseTimes.baselineMs / 1000).toFixed(1)}s; tuning ${(phaseTimes.tuningMs / 1000).toFixed(1)}s; held-out ${(phaseTimes.heldOutMs / 1000).toFixed(1)}s.`,
    '',
    '## Hardware',
    '',
    `- ${hardware.platform} ${hardware.release} ${hardware.arch}`,
    `- ${hardware.cpu}`,
    `- ${hardware.memoryBytes} bytes RAM; Node ${hardware.node}`,
    '',
    '## Invalid counts (baseline)',
    '',
    `- invalid_action: ${baselineAggregates.statusCounts.invalid_action}`,
    `- stuck: ${baselineAggregates.statusCounts.stuck}`,
    `- timeout: ${baselineAggregates.statusCounts.timeout}`,
    `- valid: ${baselineAggregates.validMatches}/${baselineAggregates.matches}`,
    '',
    '## Seeding and isolation',
    '',
    '- Each match seeds role assignment and the initial leader from a frozen integer seed. Policies get independent per-seat PRNG streams.',
    '- Policies receive only their own `RoomSnapshot` (public + own private + own expedition view). They never receive the store, another seat\'s snapshot, other roles, evaluator labels or ground truth.',
    '- The evaluator reads each seat\'s own private role after reveal for reporting and policy assignment only.',
    '- Expedition actions are deterministic; AI expedition betrayal randomness is not exercised because every seat is human.',
    '',
    '## Limitations / UNKNOWN',
    '',
    '- Policies are simple scripted heuristics, not human players. Win rates do not generalise to human fun or table dynamics.',
    '- The study does not assume 50% is ideal. Expedition balance is compared with the classic R0 control on the same seeds.',
    '- Expedition fail reasons are not projected publicly; the study records public outcome, turns and injured seats, plus observed team-only first-strike evidence. It does not infer betrayer identity.',
    '- Hidden desertion/betrayal reasons and any human perception of fairness remain UNKNOWN.',
    '- No live default changed, no merge/Ready/deploy, no PAYG, no live provider.',
    '',
    '## Files',
    '',
    '- `r0-results.json` — raw per-match rows and aggregates.',
    '- `r0-summary.md` — baseline tables and composition enumeration.',
    '- `tuning-results.json` — every candidate plus held-out paired evaluation.',
    '- `tuning-summary.md` — tuning tables and recommendation.',
    '- `replays/*.json` — public-only representative timelines.',
    '- `report-data.json` — compact Portal payload.',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'README.md'), readme);

  return {
    outDir,
    baseline: baselineAggregates,
    tuningCandidates,
    selected: selected.id,
    heldOutEffect,
    recommendation,
    runtimeMs: totalRuntimeMs,
  };
}

// ── CLI ─────────────────────────────────────────────────

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      options[key] = true;
    } else {
      options[key] = value;
      index += 1;
    }
  }
  return options;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = args.out ?? '/home/mysti/shared-ma-delivery-20261207/avalon/results';
  const { createServer } = await import('vite');
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  try {
    const room = await vite.ssrLoadModule('/src/server/room.ts');
    const expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
    const result = await runFullStudy(
      { room, expedition },
      {
        outDir,
        baselineSeeds: Number(args['baseline-seeds'] ?? 100),
        tuningSeeds: Number(args['tuning-seeds'] ?? 40),
        heldOutSeeds: Number(args['held-out-seeds'] ?? 100),
        progressEvery: Number(args['progress-every'] ?? 200),
        log: (line) => process.stderr.write(`${line}\n`),
      }
    );
    process.stderr.write(
      `done: ${result.baseline.matches} baseline, selected ${result.selected}, ${(result.runtimeMs / 1000).toFixed(1)}s\n`
    );
  } finally {
    await vite.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
