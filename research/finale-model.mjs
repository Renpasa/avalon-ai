#!/usr/bin/env node
/**
 * Avalon interactive-finale research model (Goal #202, 2026-12-08).
 *
 * Pure post-hoc model over actual-engine match rows. It does not import or
 * mutate the live room/engine. The frozen semantics are in
 * `research/finale-rules-20261208.md`.
 *
 * The model has three layers:
 *   1. a hidden expedition event overlay (ambush, distraction, downed victim);
 *   2. two public testimony rounds generated from each seat's own view;
 *   3. a bounded target-selection finale compared with a binary-random control.
 *
 * Evaluator truth (attacker/victim/downed/private observations) is returned
 * separately and must never enter `projectFinalePublic`.
 */
import { hashSeed, mulberry32 } from '../scripts/balance-sim.mjs';

export const FINALE_RULES = Object.freeze({
  /** Conditional on an actual expedition whose team contains evil and good. */
  pAmbush: 0.35,
  /** Conditional on an ambush; public knows a distraction occurred, not who. */
  pDistraction: 0.4,
  /** Conditional on an ambush. */
  pDowned: 0.25,
  observation: Object.freeze({
    base: Object.freeze({ witnessed: 0.25, ambiguous: 0.35, unseen: 0.4 }),
    distracted: Object.freeze({ witnessed: 0.1, ambiguous: 0.45, unseen: 0.45 }),
  }),
  testimonyRounds: 2,
  /** Two testimony rounds plus one target selection. Hard cap is 4. */
  actionBudget: 3,
  maxActionBudget: 4,
  suspicionWeights: Object.freeze({ made: 1, received: 0.5, defended: -0.25 }),
  policies: Object.freeze([
    'binary_random',
    'interactive_heuristic',
    'merlin_conceal',
    'ordinary_good_bluff',
  ]),
});

const SIDES = new Set(['good', 'evil']);

function assertPolicy(policyName) {
  if (!FINALE_RULES.policies.includes(policyName)) {
    throw new Error(`Unknown finale policy: ${String(policyName)}`);
  }
}

function rolesBySeat(row) {
  const map = new Map();
  for (const entry of row.roles ?? []) {
    if (!SIDES.has(entry.side)) continue;
    map.set(entry.seatId, { role: entry.role, side: entry.side });
  }
  return map;
}

function sortedSeatIds(values) {
  return [...values].sort((left, right) => left - right);
}

function pick(values, rng) {
  if (values.length === 0) return null;
  return values[Math.floor(rng() * values.length)];
}

function pickHighest(candidates, scores, rng) {
  if (candidates.length === 0) return null;
  const tie = new Map(candidates.map((seatId) => [seatId, rng()]));
  return [...candidates].sort(
    (left, right) =>
      (scores[right] ?? 0) - (scores[left] ?? 0) ||
      (tie.get(left) ?? 0) - (tie.get(right) ?? 0)
  )[0];
}

/** Map a uniform draw to one of the frozen observation classes. */
export function classifyObservation(draw, distribution) {
  const witnessed = distribution?.witnessed ?? 0;
  const ambiguous = distribution?.ambiguous ?? 0;
  if (draw < witnessed) return 'witnessed';
  if (draw < witnessed + ambiguous) return 'ambiguous';
  return 'unseen';
}

function resolveObservationDistributions(options = {}) {
  return {
    base: {
      ...FINALE_RULES.observation.base,
      ...(options.observation?.base ?? {}),
    },
    distracted: {
      ...FINALE_RULES.observation.distracted,
      ...(options.observation?.distracted ?? {}),
    },
  };
}

function resolveProbability(value, fallback) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) throw new Error(`Invalid probability: ${String(value)}`);
  return Math.max(0, Math.min(1, value));
}

/**
 * Build the evaluator-only hidden expedition overlay.
 *
 * Events only occur for actual expeditions whose team contains at least one
 * evil and one good seat. The overlay never changes the actual mission outcome
 * or any actual engine state.
 */
export function buildHiddenOverlay(row, options = {}) {
  const roles = rolesBySeat(row);
  const pAmbush = resolveProbability(options.pAmbush, FINALE_RULES.pAmbush);
  const pDistraction = resolveProbability(options.pDistraction, FINALE_RULES.pDistraction);
  const pDowned = resolveProbability(options.pDowned, FINALE_RULES.pDowned);
  const distributions = resolveObservationDistributions(options);
  const events = [];
  const downedSeats = new Set();

  for (const expedition of row.expeditions ?? []) {
    const team = sortedSeatIds(expedition.team ?? []);
    const evilTeam = team.filter((seatId) => roles.get(seatId)?.side === 'evil');
    const goodTeam = team.filter((seatId) => roles.get(seatId)?.side === 'good');
    // No evil on the team means no ambush; no good means no legal victim.
    if (evilTeam.length === 0 || goodTeam.length === 0) continue;

    const rng = mulberry32(
      hashSeed(
        'finale-overlay',
        row.seed,
        row.mix ?? 'unknown',
        row.mode ?? 'expedition',
        row.playerCount ?? 0,
        expedition.round
      )
    );
    if (rng() >= pAmbush) continue;

    const attacker = pick(evilTeam, rng);
    const victim = pick(goodTeam, rng);
    const distraction = rng() < pDistraction;
    const downed = rng() < pDowned;
    const distribution = distraction
      ? distributions.distracted
      : distributions.base;
    const observations = {};

    for (const seatId of team) {
      if (seatId === attacker) continue;
      const kind = classifyObservation(rng(), distribution);
      const isVictim = seatId === victim;
      const attacked = isVictim || kind !== 'unseen';
      observations[seatId] = {
        kind,
        attackerId: kind === 'witnessed' ? attacker : null,
        attacked,
        victim: isVictim,
      };
    }

    events.push({
      expeditionRound: expedition.round,
      attacker,
      victim,
      distraction,
      downed,
      observations,
    });
    if (downed) downedSeats.add(victim);
  }

  return {
    events,
    downedSeats: sortedSeatIds(downedSeats),
    eventCount: events.length,
    distractedCount: events.filter((event) => event.distraction).length,
    downedCount: downedSeats.size,
  };
}

/**
 * One seat's private projection. It contains only events that seat could
 * observe, plus that seat's own downed status. Other seats' observations and
 * the evaluator's event truth are absent.
 */
export function projectSeatObservation(overlay, seatId) {
  const observations = [];
  for (const event of overlay?.events ?? []) {
    const observation = event.observations?.[seatId];
    if (!observation) continue;
    observations.push({
      expeditionRound: event.expeditionRound,
      distraction: event.distraction,
      kind: observation.kind,
      attackerId: observation.attackerId,
      attacked: observation.attacked,
      victim: observation.victim,
    });
  }
  return {
    seatId,
    observations,
    downed: (overlay?.downedSeats ?? []).includes(seatId),
  };
}

/**
 * Council/public expedition projection: round, team, outcome, returned count
 * and the public distraction flag only. Never attacker/victim/downed truth.
 */
export function projectExpeditionPublic(row, overlay = null) {
  const distractionByRound = new Map();
  for (const event of overlay?.events ?? []) {
    distractionByRound.set(event.expeditionRound, event.distraction);
  }
  return (row.expeditions ?? []).map((expedition) => {
    const departed = expedition.departed ?? expedition.team?.length ?? 0;
    const injured = expedition.injuredSeatIds?.length ?? 0;
    return {
      round: expedition.round,
      team: [...(expedition.team ?? [])],
      outcome: expedition.outcome,
      returned: Math.max(0, departed - injured),
      distraction: distractionByRound.get(expedition.round) ?? false,
    };
  });
}

function publicMissionSuspicion(row, availableSeats) {
  const allowed = new Set(availableSeats);
  const scores = {};
  for (const mission of row.missions ?? []) {
    if (!mission.fails || mission.fails <= 0) continue;
    for (const seatId of mission.team ?? []) {
      if (!allowed.has(seatId)) continue;
      scores[seatId] = (scores[seatId] ?? 0) + mission.fails;
    }
  }
  return scores;
}

/**
 * Choose one public claim for a seat from that seat's own view.
 *
 * `knownEvil` is supplied only to Merlin and only outside `merlin_conceal`.
 * `knownAllies` is supplied only to evil seats. Ordinary good seats receive
 * neither, so there is no hidden alignment oracle.
 */
export function chooseClaim(input) {
  const {
    seatId,
    role,
    side,
    policyName,
    round,
    priorClaims = [],
    availableSeats = [],
    publicMissionSuspicion: missionSuspicion = {},
    privateObservation = { observations: [] },
    knownAllies = [],
    knownEvil = [],
    rng,
  } = input;
  assertPolicy(policyName);
  if (typeof rng !== 'function') throw new Error('chooseClaim requires an rng');
  if (side !== 'good' && side !== 'evil') throw new Error(`Unknown side: ${String(side)}`);

  const others = availableSeats.filter((candidate) => candidate !== seatId);
  if (others.length === 0) return null;
  const wasAccused = priorClaims.some(
    (claim) => claim.kind === 'accuse' && claim.targetId === seatId
  );
  const defendChance = side === 'evil' ? 0.8 : 0.4;
  if (wasAccused && rng() < defendChance) {
    return { kind: 'defend', targetId: seatId };
  }

  if (side === 'evil') {
    const allySet = new Set(knownAllies);
    const goodTargets = others.filter((candidate) => !allySet.has(candidate));
    if (goodTargets.length === 0) return null;
    const retaliate = goodTargets.filter((candidate) =>
      priorClaims.some(
        (claim) =>
          claim.actorId === candidate &&
          claim.kind === 'accuse' &&
          allySet.has(claim.targetId)
      )
    );
    if (retaliate.length > 0 && rng() < 0.5) {
      return { kind: 'accuse', targetId: pick(retaliate, rng) };
    }
    const evidenced = goodTargets.filter(
      (candidate) => (missionSuspicion[candidate] ?? 0) > 0
    );
    if (evidenced.length > 0 && rng() < 0.6) {
      return {
        kind: 'accuse',
        targetId: pickHighest(evidenced, missionSuspicion, rng),
      };
    }
    return { kind: 'accuse', targetId: pick(goodTargets, rng) };
  }

  // Merlin's role knowledge is available only when the policy does not
  // deliberately conceal it.
  if (role === 'merlin' && policyName !== 'merlin_conceal') {
    const evilTargets = knownEvil.filter((candidate) => availableSeats.includes(candidate));
    if (evilTargets.length > 0) {
      return {
        kind: 'accuse',
        targetId: pickHighest(evilTargets, missionSuspicion, rng),
      };
    }
  }

  const witnessed = (privateObservation?.observations ?? []).filter(
    (observation) =>
      observation.kind === 'witnessed' &&
      observation.attackerId !== null &&
      observation.attackerId !== seatId &&
      availableSeats.includes(observation.attackerId)
  );
  if (witnessed.length > 0 && rng() < 0.85) {
    return {
      kind: 'accuse',
      targetId: witnessed[witnessed.length - 1].attackerId,
    };
  }

  const evidenced = others.filter(
    (candidate) => (missionSuspicion[candidate] ?? 0) > 0
  );
  if (evidenced.length > 0 && rng() < 0.6) {
    return {
      kind: 'accuse',
      targetId: pickHighest(evidenced, missionSuspicion, rng),
    };
  }

  const bluffChance =
    policyName === 'ordinary_good_bluff' && role !== 'merlin' ? 0.45 : 0.25;
  if (rng() < bluffChance) {
    return { kind: 'accuse', targetId: pick(others, rng) };
  }
  return null;
}

/** Public suspicion is a pure function of public claims, never roles. */
export function scorePublicSuspicion(claims, seats) {
  const made = {};
  const received = {};
  const defended = {};
  for (const claim of claims ?? []) {
    if (claim.kind === 'accuse') {
      made[claim.actorId] = (made[claim.actorId] ?? 0) + 1;
      received[claim.targetId] = (received[claim.targetId] ?? 0) + 1;
    } else if (claim.kind === 'defend') {
      defended[claim.actorId] = (defended[claim.actorId] ?? 0) + 1;
    }
  }
  const scores = {};
  for (const seatId of seats) {
    const raw =
      (made[seatId] ?? 0) * FINALE_RULES.suspicionWeights.made +
      (received[seatId] ?? 0) * FINALE_RULES.suspicionWeights.received +
      (defended[seatId] ?? 0) * FINALE_RULES.suspicionWeights.defended;
    scores[seatId] = Math.max(0, raw);
  }
  return { scores, made, received, defended };
}

function generateTestimony(row, overlay, policyName, availableSeats) {
  const roles = rolesBySeat(row);
  const missionSuspicion = publicMissionSuspicion(row, availableSeats);
  const evilSeats = availableSeats.filter(
    (seatId) => roles.get(seatId)?.side === 'evil'
  );
  const claims = [];

  for (let round = 1; round <= FINALE_RULES.testimonyRounds; round += 1) {
    const priorClaims = claims.filter((claim) => claim.round === round - 1);
    for (const seatId of availableSeats) {
      const seatRole = roles.get(seatId);
      if (!seatRole) continue;
      const knownAllies =
        seatRole.side === 'evil'
          ? evilSeats.filter((candidate) => candidate !== seatId)
          : [];
      const knownEvil =
        seatRole.role === 'merlin' && policyName !== 'merlin_conceal'
          ? evilSeats
          : [];
      const claim = chooseClaim({
        seatId,
        role: seatRole.role,
        side: seatRole.side,
        policyName,
        round,
        priorClaims,
        availableSeats,
        publicMissionSuspicion: missionSuspicion,
        privateObservation: projectSeatObservation(overlay, seatId),
        knownAllies,
        knownEvil,
        rng: mulberry32(
          hashSeed('finale-testimony', row.seed, row.mix, policyName, round, seatId)
        ),
      });
      if (!claim) continue;
      claims.push({
        id: `finale-${row.seed}-${row.mix}-${policyName}-${round}-${seatId}`,
        round,
        actorId: seatId,
        kind: claim.kind,
        targetId: claim.targetId,
        text:
          claim.kind === 'accuse'
            ? `Seat ${seatId} accuses seat ${claim.targetId}`
            : `Seat ${seatId} defends seat ${claim.targetId}`,
      });
    }
  }
  return claims;
}

/**
 * Select the finale target. `binary_random` is the classic/binary control:
 * uniform over available good seats. The interactive policies use only the
 * public claim suspicion score, with a seeded tie-break.
 */
export function selectFinaleTarget({
  policyName,
  availableSeats,
  roles,
  claims = [],
  rng,
}) {
  assertPolicy(policyName);
  if (typeof rng !== 'function') throw new Error('selectFinaleTarget requires an rng');
  const goodSeats = availableSeats.filter(
    (seatId) => roles.get(seatId)?.side === 'good'
  );
  if (goodSeats.length === 0) return null;
  if (policyName === 'binary_random') {
    return pick(goodSeats, rng);
  }
  const { scores } = scorePublicSuspicion(claims, goodSeats);
  return pickHighest(goodSeats, scores, rng);
}

function resolveActionBudget(options = {}) {
  const requested = options.actionBudget ?? FINALE_RULES.actionBudget;
  if (!Number.isFinite(requested)) throw new Error(`Invalid action budget: ${String(requested)}`);
  return Math.max(0, Math.min(FINALE_RULES.maxActionBudget, Math.floor(requested)));
}

/**
 * Run the research finale for one actual match row and one policy.
 *
 * The returned object is evaluator truth. Use `projectFinalePublic` for the
 * public-only projection.
 */
export function runResearchFinale(row, policyName, options = {}) {
  assertPolicy(policyName);
  const roles = rolesBySeat(row);
  const overlay = options.overlay ?? buildHiddenOverlay(row, options);
  const eliminated = new Set(row.eliminatedSeats ?? []);
  const downed = new Set(overlay.downedSeats ?? []);
  const availableSeats = sortedSeatIds(
    [...roles.keys()].filter(
      (seatId) => !eliminated.has(seatId) && !downed.has(seatId)
    )
  );
  const merlin =
    [...roles.entries()].find(([, entry]) => entry.role === 'merlin')?.[0] ?? null;
  const assassin =
    [...roles.entries()].find(([, entry]) => entry.role === 'assassin')?.[0] ?? null;
  const actionBudget = resolveActionBudget(options);
  const requiredActions =
    (policyName === 'binary_random' ? 0 : FINALE_RULES.testimonyRounds) + 1;

  const base = {
    policy: policyName,
    triggered: Boolean(row.reachedThreeGood),
    merlin,
    assassin,
    availableSeats,
    actionBudget,
    actionsUsed: 0,
    testimony: [],
    publicSuspicion: null,
    targetId: null,
    targetRole: null,
    outcome: 'not_triggered',
    winner: row.winner ?? null,
    reason: 'not_reached',
    overlay,
  };

  if (!row.reachedThreeGood) return base;
  if (requiredActions > actionBudget) {
    return {
      ...base,
      outcome: 'finale_timeout',
      winner: 'good',
      reason: 'action_budget_exhausted',
      actionsUsed: 0,
    };
  }
  if (merlin === null || !availableSeats.includes(merlin)) {
    return {
      ...base,
      outcome: 'role_unavailable',
      winner: 'good',
      reason: 'merlin_unavailable',
      actionsUsed: 0,
    };
  }
  if (assassin === null || !availableSeats.includes(assassin)) {
    return {
      ...base,
      outcome: 'role_unavailable',
      winner: 'good',
      reason: 'assassin_unavailable',
      actionsUsed: 0,
    };
  }

  const testimony =
    options.testimony ??
    (policyName === 'binary_random'
      ? []
      : generateTestimony(row, overlay, policyName, availableSeats));
  const targetId = selectFinaleTarget({
    policyName,
    availableSeats,
    roles,
    claims: testimony,
    rng: mulberry32(hashSeed('finale-target', row.seed, row.mix, policyName)),
  });
  if (targetId === null) {
    return {
      ...base,
      testimony,
      outcome: 'finale_timeout',
      winner: 'good',
      reason: 'no_target',
      actionsUsed: requiredActions,
    };
  }
  const targetRole = roles.get(targetId)?.role ?? null;
  const hit = targetRole === 'merlin';
  const goodSeats = availableSeats.filter(
    (seatId) => roles.get(seatId)?.side === 'good'
  );
  return {
    ...base,
    testimony,
    publicSuspicion: scorePublicSuspicion(testimony, goodSeats).scores,
    targetId,
    targetRole,
    outcome: hit ? 'evil' : 'good',
    winner: hit ? 'evil' : 'good',
    reason: hit ? 'merlin_hit' : 'wrong_target',
    actionsUsed: requiredActions,
  };
}

/**
 * Public-only projection. Never includes attacker/victim/downed/private
 * observations, role identities, or the selected target.
 */
export function projectFinalePublic(result, row) {
  return {
    policy: result.policy,
    triggered: result.triggered,
    outcome: result.outcome,
    reason: publicReason(result),
    testimony: (result.testimony ?? []).map(
      ({ id, round, actorId, kind, targetId, text }) => ({
        id,
        round,
        actorId,
        kind,
        targetId,
        text,
      })
    ),
    expeditions: projectExpeditionPublic(row, result.overlay),
  };
}

/**
 * Public reason labels deliberately omit evaluator truth such as
 * `merlin_hit`, `wrong_target` or `merlin_unavailable`.
 */
function publicReason(result) {
  if (result.outcome === 'evil' || result.outcome === 'good') return 'evidence_resolved';
  if (result.outcome === 'role_unavailable') return 'role_unavailable';
  if (result.outcome === 'finale_timeout') return 'timeout';
  return 'not_triggered';
}
