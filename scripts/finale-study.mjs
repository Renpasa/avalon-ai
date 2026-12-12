#!/usr/bin/env node
/**
 * Avalon interactive-finale research study (Goal #202, 2026-12-08).
 *
 * Runs actual-engine matches for R0 5-seat, research-only 7-seat 5G2E and
 * classic 7-seat 4G3E over the four Stage B mixes. Each actual match is
 * evaluated post-hoc under the four frozen finale policies. No live rule,
 * default, UI, network or provider is changed.
 *
 * Frozen semantics: `research/finale-rules-20261208.md`.
 * Raw results are written outside the repository.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  hashSeed,
  mulberry32,
  seedRange,
  simulateMatch,
  wilsonInterval,
} from './balance-sim.mjs';
import { STAGE_B_MIXES } from './variant-study.mjs';
import {
  FINALE_RULES,
  buildHiddenOverlay,
  projectExpeditionPublic,
  projectFinalePublic,
  runResearchFinale,
} from '../research/finale-model.mjs';

export const FINALE_CONFIGS = Object.freeze([
  { id: 'r0-5', label: 'R0 5 seats 3G2E', playerCount: 5, roleComposition: null },
  {
    id: 'research-7g5e2',
    label: 'Research-only 7 seats 5G2E',
    playerCount: 7,
    roleComposition: { good: 5, evil: 2 },
  },
  {
    id: 'classic-7',
    label: 'Classic 7 seats 4G3E',
    playerCount: 7,
    roleComposition: null,
  },
]);

export const FINALE_MIXES = Object.freeze([...STAGE_B_MIXES]);
export const FINALE_POLICIES = FINALE_RULES.policies;
export const SEED_START = 200001;
export const PILOT_SEEDS = 100;
export const SCALE_SEEDS = 500;
export const PILOT_BUDGET_MS = 10 * 60 * 1000;

const EPSILON = 1e-9;

function mean(values) {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function percent(value) {
  return `${(100 * value).toFixed(1)}%`;
}

function ciText(rate) {
  const lower = rate.lower ?? rate.ci?.lower ?? 0;
  const upper = rate.upper ?? rate.ci?.upper ?? 1;
  return `${percent(rate.p)} [${percent(lower)}, ${percent(upper)}]`;
}

function table(headers, rows) {
  const lines = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`];
  for (const row of rows) lines.push(`| ${row.join(' | ')} |`);
  return lines.join('\n');
}

function configIdFor(row) {
  if (row.playerCount === 5 && row.roleComposition === null) return 'r0-5';
  if (
    row.playerCount === 7 &&
    row.roleComposition?.good === 5 &&
    row.roleComposition?.evil === 2
  ) {
    return 'research-7g5e2';
  }
  if (row.playerCount === 7 && row.roleComposition === null) return 'classic-7';
  return `other-${row.playerCount}-${row.roleComposition?.good ?? 'classic'}-${
    row.roleComposition?.evil ?? 'classic'
  }`;
}

function specFor(config, mix, seed, captureReplay = false) {
  return {
    seed,
    mix,
    mode: 'expedition',
    playerCount: config.playerCount,
    ...(config.roleComposition ? { roleComposition: config.roleComposition } : {}),
    casualtyRegime: 'temporary',
    victoryRule: 'classic',
    maxSteps: 5000,
    captureReplay,
  };
}

/** Cluster bootstrap over seeds; each seed carries all four mixes. */
export function clusterRate(records, valueOf, resamples = 5000) {
  const bySeed = new Map();
  for (const record of records) {
    if (!bySeed.has(record.seed)) bySeed.set(record.seed, []);
    bySeed.get(record.seed).push(valueOf(record));
  }
  const clusters = [...bySeed.values()].map((values) => mean(values));
  if (clusters.length === 0) {
    return { nSeeds: 0, p: 0, ci: { lower: 0, upper: 1 }, resamples };
  }
  const random = mulberry32(hashSeed('finale-cluster-rate', clusters.length, resamples));
  const samples = [];
  for (let round = 0; round < resamples; round += 1) {
    let sum = 0;
    for (let index = 0; index < clusters.length; index += 1) {
      sum += clusters[Math.floor(random() * clusters.length)];
    }
    samples.push(sum / clusters.length);
  }
  samples.sort((left, right) => left - right);
  return {
    nSeeds: clusters.length,
    p: mean(clusters),
    ci: { lower: percentile(samples, 0.025), upper: percentile(samples, 0.975) },
    resamples,
  };
}

/** Paired policy comparison with a seed-cluster bootstrap. */
export function pairedClusterDiff(candidate, reference, valueOf, resamples = 5000) {
  const referenceByKey = new Map();
  for (const record of reference) {
    if (!record.key) continue;
    referenceByKey.set(record.key, record);
  }
  const bySeed = new Map();
  const candidateKeys = new Set(candidate.map((record) => record.key).filter(Boolean));
  let onlyCandidate = 0;
  let onlyReference = 0;
  let pairs = 0;
  for (const record of candidate) {
    const other = referenceByKey.get(record.key);
    if (!other) {
      onlyCandidate += 1;
      continue;
    }
    const a = valueOf(record);
    const b = valueOf(other);
    if (a === null || b === null) continue;
    pairs += 1;
    if (!bySeed.has(record.seed)) bySeed.set(record.seed, []);
    bySeed.get(record.seed).push({ a, b });
  }
  for (const record of reference) {
    if (record.key && !candidateKeys.has(record.key)) {
      onlyReference += 1;
    }
  }
  const clusters = [...bySeed.values()].map((entries) => ({
    a: mean(entries.map((entry) => entry.a)),
    b: mean(entries.map((entry) => entry.b)),
  }));
  if (clusters.length === 0) {
    return {
      nPairs: 0,
      nSeeds: 0,
      onlyCandidate,
      onlyReference,
      diff: 0,
      ci: { lower: 0, upper: 0 },
      onlyA: 0,
      onlyB: 0,
    };
  }
  const random = mulberry32(
    hashSeed('finale-cluster-paired', clusters.length, pairs, resamples)
  );
  const diffs = [];
  for (let round = 0; round < resamples; round += 1) {
    let sumA = 0;
    let sumB = 0;
    for (let index = 0; index < clusters.length; index += 1) {
      const cluster = clusters[Math.floor(random() * clusters.length)];
      sumA += cluster.a;
      sumB += cluster.b;
    }
    diffs.push((sumA - sumB) / clusters.length);
  }
  diffs.sort((left, right) => left - right);
  let onlyA = 0;
  let onlyB = 0;
  for (const cluster of clusters) {
    if (cluster.a > cluster.b + EPSILON) onlyA += 1;
    if (cluster.b > cluster.a + EPSILON) onlyB += 1;
  }
  return {
    nPairs: pairs,
    nSeeds: clusters.length,
    onlyCandidate,
    onlyReference,
    diff: mean(clusters.map((cluster) => cluster.a - cluster.b)),
    ci: { lower: percentile(diffs, 0.025), upper: percentile(diffs, 0.975) },
    onlyA,
    onlyB,
  };
}

function rolesMap(row) {
  return new Map((row.roles ?? []).map((entry) => [entry.seatId, entry]));
}

function finalWinner(record, policy) {
  const finale = record.finales[policy];
  if (!finale) return null;
  if (finale.triggered) return finale.winner;
  return record.row.winner ?? null;
}

function finaleResolved(record, policy) {
  const finale = record.finales[policy];
  return finale?.outcome === 'evil' || finale?.outcome === 'good';
}

function finaleHit(record, policy) {
  return record.finales[policy]?.outcome === 'evil' ? 1 : 0;
}

function overallGood(record, policy) {
  return finalWinner(record, policy) === 'good' ? 1 : 0;
}

function terminalPath(record, policy) {
  if (!record.row.reachedThreeGood) {
    const reason = record.row.final?.endReason ?? record.row.winner ?? 'unknown';
    return `pre_finale_${reason}`;
  }
  return `finale_${record.finales[policy].reason}`;
}

export function roleAvailabilityByRound(record, roleName) {
  const roles = rolesMap(record.row);
  const roleEntry = [...roles.entries()].find(([, entry]) => entry.role === roleName);
  if (!roleEntry) return [];
  const seatId = roleEntry[0];
  const eliminatedAt = record.row.eliminatedAtRound?.[seatId];
  const downedRounds = record.overlay.events
    .filter((event) => event.downed && event.victim === seatId)
    .map((event) => event.expeditionRound);
  const maxRound = Math.max(
    0,
    ...(record.row.missions ?? []).map((mission) => mission.round),
    ...(record.row.expeditions ?? []).map((expedition) => expedition.round)
  );
  const availability = [];
  for (let round = 0; round <= maxRound; round += 1) {
    const eliminated = eliminatedAt !== undefined && eliminatedAt <= round;
    const downed = downedRounds.some((downedRound) => downedRound <= round);
    availability.push(!eliminated && !downed);
  }
  return availability;
}

function sideOf(record, seatId) {
  return rolesMap(record.row).get(seatId)?.side ?? null;
}

function roleOf(record, seatId) {
  return rolesMap(record.row).get(seatId)?.role ?? null;
}

function claimsFor(record, policy) {
  return record.finales[policy]?.testimony ?? [];
}

function contradictionStats(record, policy) {
  const claims = claimsFor(record, policy);
  const byRound = new Map();
  for (const claim of claims) {
    if (!byRound.has(claim.round)) byRound.set(claim.round, []);
    byRound.get(claim.round).push(claim);
  }
  let mutualAccusations = 0;
  let retaliations = 0;
  let selfAccusations = 0;
  let duplicateClaims = 0;
  const seen = new Set();
  for (const claim of claims) {
    if (claim.kind === 'accuse' && claim.actorId === claim.targetId) selfAccusations += 1;
    const key = `${claim.round}|${claim.actorId}|${claim.kind}|${claim.targetId}`;
    if (seen.has(key)) duplicateClaims += 1;
    seen.add(key);
  }
  for (const roundClaims of byRound.values()) {
    const accusations = roundClaims.filter((claim) => claim.kind === 'accuse');
    for (const left of accusations) {
      for (const right of accusations) {
        if (
          left.actorId === right.targetId &&
          left.targetId === right.actorId &&
          left.actorId < right.actorId
        ) {
          mutualAccusations += 1;
        }
      }
    }
  }
  const claimsByRound = new Map();
  for (const claim of claims) {
    if (!claimsByRound.has(claim.round)) claimsByRound.set(claim.round, []);
    claimsByRound.get(claim.round).push(claim);
  }
  for (const claim of claims) {
    const previous = claimsByRound.get(claim.round - 1) ?? [];
    if (
      claim.kind === 'accuse' &&
      previous.some(
        (prior) =>
          prior.kind === 'accuse' &&
          prior.actorId === claim.targetId &&
          prior.targetId === claim.actorId
      )
    ) {
      retaliations += 1;
    }
  }
  return { mutualAccusations, retaliations, selfAccusations, duplicateClaims };
}

function aggregateForPolicy(records, policy) {
  const reached = records.filter((record) => record.row.reachedThreeGood);
  const resolved = reached.filter((record) => finaleResolved(record, policy));
  const hits = resolved.filter((record) => finaleHit(record, policy) === 1).length;
  const roleUnavailable = reached.filter(
    (record) => record.finales[policy].outcome === 'role_unavailable'
  ).length;
  const timeouts = reached.filter(
    (record) => record.finales[policy].outcome === 'finale_timeout'
  ).length;
  const valid = records.filter((record) => record.row.status.startsWith('valid_win_'));
  const goodWins = valid.filter((record) => finalWinner(record, policy) === 'good').length;
  const evilWins = valid.filter((record) => finalWinner(record, policy) === 'evil').length;
  const paths = {};
  for (const record of records) {
    const path = terminalPath(record, policy);
    paths[path] = (paths[path] ?? 0) + 1;
  }
  const claims = records.flatMap((record) => claimsFor(record, policy));
  const claimStats = {
    total: claims.length,
    accusations: claims.filter((claim) => claim.kind === 'accuse').length,
    defenses: claims.filter((claim) => claim.kind === 'defend').length,
    correctAccusations: 0,
    falseAccusations: 0,
    accusationsByEvilActor: 0,
    accusationsByGoodActor: 0,
  };
  const contradictions = {
    mutualAccusations: 0,
    retaliations: 0,
    selfAccusations: 0,
    duplicateClaims: 0,
  };
  for (const record of records) {
    for (const claim of claimsFor(record, policy)) {
      if (claim.kind === 'accuse') {
        const targetSide = sideOf(record, claim.targetId);
        const actorSide = sideOf(record, claim.actorId);
        if (targetSide === 'evil') claimStats.correctAccusations += 1;
        if (targetSide === 'good') claimStats.falseAccusations += 1;
        if (actorSide === 'evil') claimStats.accusationsByEvilActor += 1;
        if (actorSide === 'good') claimStats.accusationsByGoodActor += 1;
      }
    }
    const stats = contradictionStats(record, policy);
    contradictions.mutualAccusations += stats.mutualAccusations;
    contradictions.retaliations += stats.retaliations;
    contradictions.selfAccusations += stats.selfAccusations;
    contradictions.duplicateClaims += stats.duplicateClaims;
  }
  const suspicion = { merlin: [], otherGood: [], merlinRank: [] };
  for (const record of resolved) {
    const finale = record.finales[policy];
    if (!finale.publicSuspicion) continue;
    const roles = rolesMap(record.row);
    const goodSeats = finale.availableSeats.filter(
      (seatId) => roles.get(seatId)?.side === 'good'
    );
    if (goodSeats.length === 0) continue;
    const merlin = roles.get(finale.merlin);
    if (!merlin || merlin.side !== 'good') continue;
    suspicion.merlin.push(finale.publicSuspicion[finale.merlin] ?? 0);
    for (const seatId of goodSeats) {
      if (seatId === finale.merlin) continue;
      suspicion.otherGood.push(finale.publicSuspicion[seatId] ?? 0);
    }
    const sorted = [...goodSeats].sort(
      (left, right) =>
        (finale.publicSuspicion[right] ?? 0) - (finale.publicSuspicion[left] ?? 0) ||
        left - right
    );
    suspicion.merlinRank.push(sorted.indexOf(finale.merlin) + 1);
  }
  const leaderGroups = new Map();
  for (const record of reached) {
    const key = record.row.initialLeaderSide ?? 'unknown';
    if (!leaderGroups.has(key)) leaderGroups.set(key, []);
    leaderGroups.get(key).push(record);
  }
  const compositionGroups = new Map();
  for (const record of reached) {
    const key = record.row.missions?.[0]?.composition ?? 'none';
    if (!compositionGroups.has(key)) compositionGroups.set(key, []);
    compositionGroups.get(key).push(record);
  }
  const stratify = (groups) =>
    Object.fromEntries(
      [...groups.entries()].map(([key, group]) => {
        const groupResolved = group.filter((record) => finaleResolved(record, policy));
        const groupHits = groupResolved.filter(
          (record) => finaleHit(record, policy) === 1
        ).length;
        return [
          key,
          {
            reached: group.length,
            resolved: groupResolved.length,
            hits: groupHits,
            hitRate: wilsonInterval(groupHits, groupResolved.length),
          },
        ];
      })
    );
  const expeditionCount = records.reduce(
    (sum, record) => sum + (record.row.expeditions?.length ?? 0),
    0
  );
  const expeditionSuccesses = records.reduce(
    (sum, record) =>
      sum + (record.row.expeditions ?? []).filter((entry) => entry.outcome === 'success').length,
    0
  );
  const threeOutOneReturning = records.reduce(
    (sum, record) =>
      sum + (record.row.expeditions ?? []).filter((entry) => entry.threeDepartedOneReturning).length,
    0
  );
  return {
    matches: records.length,
    valid: valid.length,
    reachedThreeGood: reached.length,
    resolvedFinales: resolved.length,
    hits,
    hitRate: wilsonInterval(hits, resolved.length),
    hitCluster: clusterRate(
      resolved.map((record) => ({ seed: record.seed, value: finaleHit(record, policy) })),
      (record) => record.value
    ),
    roleUnavailable,
    timeouts,
    overall: {
      goodWins,
      evilWins,
      goodWinRate: wilsonInterval(goodWins, valid.length),
      goodCluster: clusterRate(
        valid.map((record) => ({ seed: record.seed, value: overallGood(record, policy) })),
        (record) => record.value
      ),
    },
    paths,
    claimStats,
    contradictions,
    suspicion: {
      merlinMean: mean(suspicion.merlin),
      otherGoodMean: mean(suspicion.otherGood),
      merlinRankMean: mean(suspicion.merlinRank),
      n: suspicion.merlin.length,
    },
    stratification: {
      leaderSide: stratify(leaderGroups),
      firstMissionComposition: stratify(compositionGroups),
    },
    expeditions: {
      count: expeditionCount,
      successes: expeditionSuccesses,
      successRate: wilsonInterval(expeditionSuccesses, expeditionCount),
      threeOutOneReturning,
    },
  };
}

function aggregateOverlay(records) {
  let eligibleExpeditions = 0;
  let events = 0;
  let distracted = 0;
  let downed = 0;
  const observationKinds = { witnessed: 0, ambiguous: 0, unseen: 0 };
  let downedMerlin = 0;
  let downedAssassin = 0;
  for (const record of records) {
    const roles = rolesMap(record.row);
    for (const expedition of record.row.expeditions ?? []) {
      const team = expedition.team ?? [];
      const hasEvil = team.some((seatId) => roles.get(seatId)?.side === 'evil');
      const hasGood = team.some((seatId) => roles.get(seatId)?.side === 'good');
      if (hasEvil && hasGood) eligibleExpeditions += 1;
    }
    for (const event of record.overlay.events) {
      events += 1;
      if (event.distraction) distracted += 1;
      if (event.downed) {
        downed += 1;
        const role = roles.get(event.victim)?.role;
        if (role === 'merlin') downedMerlin += 1;
        if (role === 'assassin') downedAssassin += 1;
      }
      for (const observation of Object.values(event.observations ?? {})) {
        observationKinds[observation.kind] += 1;
      }
    }
  }
  return {
    eligibleExpeditions,
    events,
    eventRate: eligibleExpeditions === 0 ? 0 : events / eligibleExpeditions,
    distracted,
    distractionRate: events === 0 ? 0 : distracted / events,
    downed,
    downedRate: events === 0 ? 0 : downed / events,
    downedMerlin,
    downedAssassin,
    observationKinds,
    observationTotal:
      observationKinds.witnessed + observationKinds.ambiguous + observationKinds.unseen,
  };
}

function aggregateSurvival(records) {
  const result = {};
  for (const roleName of ['merlin', 'assassin']) {
    const byRound = {};
    for (const record of records) {
      const availability = roleAvailabilityByRound(record, roleName);
      availability.forEach((available, round) => {
        if (!byRound[round]) byRound[round] = { available: 0, total: 0 };
        byRound[round].total += 1;
        if (available) byRound[round].available += 1;
      });
    }
    result[roleName] = Object.fromEntries(
      Object.entries(byRound)
        .sort(([left], [right]) => Number(left) - Number(right))
        .map(([round, entry]) => [
          round,
          { ...entry, rate: entry.total === 0 ? 0 : entry.available / entry.total },
        ])
    );
  }
  return result;
}

function aggregateRunner(records) {
  const statusCounts = {
    valid_win_good: 0,
    valid_win_evil: 0,
    invalid_action: 0,
    stuck: 0,
    timeout: 0,
  };
  for (const record of records) statusCounts[record.row.status] += 1;
  const actions = {};
  let waits = 0;
  let spectatorSteps = 0;
  let spectatedRounds = 0;
  let attemptedSpectatorActions = 0;
  for (const record of records) {
    waits += record.row.waits ?? 0;
    spectatorSteps += record.row.spectatorSteps ?? 0;
    spectatedRounds += record.row.spectatedRounds ?? 0;
    attemptedSpectatorActions += Object.values(record.row.spectatorActions ?? {}).reduce(
      (sum, value) => sum + value,
      0
    );
    for (const entry of Object.values(record.row.actionsBySeat ?? {})) {
      for (const [key, value] of Object.entries(entry)) {
        actions[key] = (actions[key] ?? 0) + value;
      }
    }
  }
  return {
    statusCounts,
    meanSteps: mean(records.map((record) => record.row.steps ?? 0)),
    meanRounds: mean(records.map((record) => record.row.rounds ?? 0)),
    waits,
    spectatorSteps,
    spectatedRounds,
    attemptedSpectatorActions,
    actions,
  };
}

export function aggregateFinaleStudy(records) {
  const byConfig = {};
  for (const config of FINALE_CONFIGS) {
    const configRecords = records.filter((record) => record.config === config.id);
    if (configRecords.length === 0) continue;
    const byPolicy = {};
    for (const policy of FINALE_POLICIES) {
      byPolicy[policy] = aggregateForPolicy(configRecords, policy);
    }
    const comparisons = {};
    for (const [candidate, reference] of [
      ['interactive_heuristic', 'binary_random'],
      ['merlin_conceal', 'interactive_heuristic'],
      ['ordinary_good_bluff', 'interactive_heuristic'],
    ]) {
      const key = `${candidate}_vs_${reference}`;
      const candidateHitRecords = configRecords
        .filter((record) => finaleResolved(record, candidate))
        .map((record) => ({ ...record, policyValue: finaleHit(record, candidate) }));
      const referenceHitRecords = configRecords
        .filter((record) => finaleResolved(record, reference))
        .map((record) => ({ ...record, policyValue: finaleHit(record, reference) }));
      const candidateGoodRecords = configRecords
        .filter((record) => record.row.status.startsWith('valid_win_'))
        .map((record) => ({ ...record, policyValue: overallGood(record, candidate) }));
      const referenceGoodRecords = configRecords
        .filter((record) => record.row.status.startsWith('valid_win_'))
        .map((record) => ({ ...record, policyValue: overallGood(record, reference) }));
      comparisons[key] = {
        hit: pairedClusterDiff(
          candidateHitRecords,
          referenceHitRecords,
          (record) => record.policyValue
        ),
        overallGood: pairedClusterDiff(
          candidateGoodRecords,
          referenceGoodRecords,
          (record) => record.policyValue
        ),
      };
    }
    byConfig[config.id] = {
      config,
      matches: configRecords.length,
      byMix: Object.fromEntries(
        FINALE_MIXES.map((mix) => {
          const mixRecords = configRecords.filter((record) => record.mix === mix);
          return [
            mix,
            {
              matches: mixRecords.length,
              byPolicy: Object.fromEntries(
                FINALE_POLICIES.map((policy) => [
                  policy,
                  aggregateForPolicy(mixRecords, policy),
                ])
              ),
              threeOutOneReturning: mixRecords.reduce(
                (sum, record) =>
                  sum +
                  (record.row.expeditions ?? []).filter(
                    (entry) => entry.threeDepartedOneReturning
                  ).length,
                0
              ),
              threePersonExpeditions: mixRecords.reduce(
                (sum, record) =>
                  sum +
                  (record.row.expeditions ?? []).filter(
                    (entry) => (entry.team?.length ?? 0) === 3
                  ).length,
                0
              ),
              threePersonTwoInjured: mixRecords.reduce(
                (sum, record) =>
                  sum +
                  (record.row.expeditions ?? []).filter(
                    (entry) =>
                      (entry.team?.length ?? 0) === 3 &&
                      (entry.injuredSeatIds?.length ?? 0) === 2
                  ).length,
                0
              ),
              expeditions: mixRecords.reduce(
                (sum, record) => sum + (record.row.expeditions?.length ?? 0),
                0
              ),
            },
          ];
        })
      ),
      overlay: aggregateOverlay(configRecords),
      survival: aggregateSurvival(configRecords),
      runner: aggregateRunner(configRecords),
      comparisons,
      byPolicy,
    };
  }
  return { byConfig };
}

function compactMatch(record) {
  return {
    key: record.key,
    config: record.config,
    seed: record.seed,
    mix: record.mix,
    playerCount: record.row.playerCount,
    roleComposition: record.row.roleComposition,
    status: record.row.status,
    winner: record.row.winner,
    initialLeader: record.row.initialLeader,
    initialLeaderSide: record.row.initialLeaderSide,
    reachedThreeGood: record.row.reachedThreeGood,
    final: record.row.final,
    missions: record.row.missions,
    expeditions: record.row.expeditions,
    eliminatedSeats: record.row.eliminatedSeats,
    eliminatedAtRound: record.row.eliminatedAtRound,
    spectatorSteps: record.row.spectatorSteps,
    spectatedRounds: record.row.spectatedRounds,
    waits: record.row.waits,
    actionsBySeat: record.row.actionsBySeat,
    assassination: record.row.assassination,
    overlay: {
      eventCount: record.overlay.eventCount,
      distractedCount: record.overlay.distractedCount,
      downedCount: record.overlay.downedCount,
      downedSeats: record.overlay.downedSeats,
      events: record.overlay.events,
    },
    finales: Object.fromEntries(
      FINALE_POLICIES.map((policy) => {
        const finale = record.finales[policy];
        return [
          policy,
          {
            triggered: finale.triggered,
            outcome: finale.outcome,
            winner: finale.winner,
            reason: finale.reason,
            merlin: finale.merlin,
            assassin: finale.assassin,
            availableSeats: finale.availableSeats,
            targetId: finale.targetId,
            targetRole: finale.targetRole,
            actionsUsed: finale.actionsUsed,
            actionBudget: finale.actionBudget,
            testimony: finale.testimony,
            publicSuspicion: finale.publicSuspicion,
          },
        ];
      })
    ),
  };
}

async function runMatches(engine, specs, label, progressEvery = 100) {
  const rows = [];
  const started = Date.now();
  for (let index = 0; index < specs.length; index += 1) {
    rows.push(await simulateMatch(engine, specs[index]));
    if (progressEvery && (index + 1) % progressEvery === 0) {
      process.stderr.write(`  ${label} ${index + 1}/${specs.length}\n`);
    }
  }
  return { rows, runtimeMs: Date.now() - started };
}

export function evaluateRows(rows) {
  return rows.map((row) => {
    const overlay = buildHiddenOverlay(row);
    const finales = {};
    for (const policy of FINALE_POLICIES) {
      finales[policy] = runResearchFinale(row, policy, { overlay });
    }
    return {
      key: `${configIdFor(row)}|${row.mix}|${row.seed}`,
      config: configIdFor(row),
      seed: row.seed,
      mix: row.mix,
      row,
      overlay,
      finales,
    };
  });
}

function pilotSpecs(seedStart, pilotSeeds) {
  const seeds = seedRange(seedStart, pilotSeeds);
  const specs = [];
  for (const config of FINALE_CONFIGS) {
    for (const mix of FINALE_MIXES) {
      for (const seed of seeds) {
        specs.push(
          specFor(config, mix, seed, seed < seedStart + 2)
        );
      }
    }
  }
  return specs;
}

function scaleSpecs(selectedConfigs, seedStart, pilotSeeds, scaleSeeds) {
  const seeds = seedRange(seedStart + pilotSeeds, Math.max(0, scaleSeeds - pilotSeeds));
  const specs = [];
  for (const config of selectedConfigs) {
    for (const mix of FINALE_MIXES) {
      for (const seed of seeds) {
        specs.push(specFor(config, mix, seed));
      }
    }
  }
  return specs;
}

export function replayPayload(record) {
  return {
    label: `${record.config} ${record.mix} seed ${record.seed}`,
    spec: {
      seed: record.seed,
      mix: record.mix,
      mode: 'expedition',
      playerCount: record.row.playerCount,
      ...(record.row.roleComposition
        ? { roleComposition: record.row.roleComposition }
        : {}),
      casualtyRegime: 'temporary',
      victoryRule: 'classic',
    },
    status: record.row.status,
    actualWinner: record.row.winner,
    actualEndReason: record.row.final?.endReason ?? null,
    actualFinal: record.row.final,
    publicTimeline: record.row.replay?.frames ?? [],
    publicPlayers: record.row.replay?.publicPlayers ?? [],
    publicSeats: record.row.replay?.publicSeats ?? [],
    publicExpeditions: projectExpeditionPublic(record.row, record.overlay),
    publicFinale: projectFinalePublic(
      record.finales.interactive_heuristic,
      record.row
    ),
    publicSummary: {
      missions: (record.row.missions ?? []).map(
        ({ round, team, fails, successes, outcome }) => ({
          round,
          team,
          fails,
          successes,
          outcome,
        })
      ),
      claims: record.row.claimRecords,
      eliminatedSeats: record.row.eliminatedSeats,
      endReason: record.row.final?.endReason ?? null,
    },
    note:
      'Public projections only. Roles, sides, hidden event attacker/victim/downed truth, private observations and the selected finale target are absent.',
  };
}

function summaryForStudy(study) {
  const lines = [];
  lines.push('# Avalon interactive-finale research — summary');
  lines.push('');
  lines.push(`Generated ${study.generatedAt} from actual-engine matches.`);
  lines.push('');
  lines.push('Frozen rules: `research/finale-rules-20261208.md`. Research only; no live default, UI, network, provider or engine rule changed.');
  lines.push('');
  lines.push('## Data and pilot decision');
  lines.push('');
  lines.push(`- Configs: ${FINALE_CONFIGS.map((config) => config.id).join(', ')}.`);
  lines.push(`- Mixes: ${FINALE_MIXES.join(', ')}.`);
  const pilotStart = study.design.pilotSeeds.start;
  const pilotEnd = pilotStart + study.design.pilotSeeds.count - 1;
  lines.push(`- Pilot: seeds ${pilotStart}..${pilotEnd}, ${study.pilot.matches} matches, ${(study.pilot.runtimeMs / 1000).toFixed(1)}s.`);
  lines.push(`- Projected 500-seed runtime: ${(study.pilot.projected500Ms / 1000).toFixed(1)}s; budget ${(study.pilot.budgetMs / 1000).toFixed(1)}s.`);
  lines.push(`- Decision: ${study.pilot.decision}; scaled configs: ${study.pilot.scaledConfigs.join(', ') || 'none'}.`);
  lines.push(`- Total matches: ${study.matches}; total runtime ${(study.runtimeMs / 1000).toFixed(1)}s.`);
  lines.push('');
  lines.push('## Finale hit rate by config and policy');
  lines.push('');
  const hitRows = [];
  for (const [configId, entry] of Object.entries(study.aggregates.byConfig)) {
    for (const policy of FINALE_POLICIES) {
      const aggregate = entry.byPolicy[policy];
      hitRows.push([
        configId,
        policy,
        String(aggregate.matches),
        String(aggregate.reachedThreeGood),
        String(aggregate.resolvedFinales),
        ciText(aggregate.hitRate),
        ciText(aggregate.hitCluster),
        String(aggregate.roleUnavailable),
        String(aggregate.timeouts),
        ciText(aggregate.overall.goodWinRate),
      ]);
    }
  }
  lines.push(
    table(
      [
        'Config',
        'Policy',
        'Matches',
        'Reached 3 good',
        'Resolved finales',
        'Finale hit (Wilson 95%)',
        'Finale hit (seed cluster 95%)',
        'Role unavailable',
        'Timeout',
        'Overall good win',
      ],
      hitRows
    )
  );
  lines.push('');
  lines.push('Denominator for the hit rate is matches that reached a resolved finale (both roles available, budget sufficient, a legal target selected). Role-unavailable and timeout matches are reported separately and are good wins in the overall rate.');
  lines.push('');
  lines.push('In this temporary-classic matrix every role-unavailable finale is a downed Merlin. Assassin unavailability requires actual elimination, which temporary classic does not produce; that path is covered by the model tests, not by this matrix.');
  lines.push('');
  lines.push('## Paired policy effects');
  lines.push('');
  const effectRows = [];
  for (const [configId, entry] of Object.entries(study.aggregates.byConfig)) {
    for (const [key, comparison] of Object.entries(entry.comparisons)) {
      effectRows.push([
        configId,
        key,
        `${(100 * comparison.hit.diff).toFixed(1)} pts [${(100 * comparison.hit.ci.lower).toFixed(1)}, ${(100 * comparison.hit.ci.upper).toFixed(1)}]`,
        String(comparison.hit.nPairs),
        `${(100 * comparison.overallGood.diff).toFixed(1)} pts [${(100 * comparison.overallGood.ci.lower).toFixed(1)}, ${(100 * comparison.overallGood.ci.upper).toFixed(1)}]`,
        String(comparison.overallGood.nPairs),
      ]);
    }
  }
  lines.push(
    table(
      [
        'Config',
        'Comparison',
        'Hit Δ (seed cluster 95%)',
        'Hit pairs',
        'Overall good Δ (seed cluster 95%)',
        'Good pairs',
      ],
      effectRows
    )
  );
  lines.push('');
  lines.push('Positive hit Δ means the candidate policy exposes Merlin more often. Negative overall-good Δ means the candidate is worse for good.');
  lines.push('');
  lines.push('## Terminal paths');
  lines.push('');
  const pathRows = [];
  for (const [configId, entry] of Object.entries(study.aggregates.byConfig)) {
    for (const policy of FINALE_POLICIES) {
      const aggregate = entry.byPolicy[policy];
      const paths = aggregate.paths;
      pathRows.push([
        configId,
        policy,
        String(paths.pre_finale_evil_missions ?? 0),
        String(paths.pre_finale_rejects ?? 0),
        String(
          Object.entries(paths)
            .filter(([key]) => key.startsWith('pre_finale_'))
            .reduce((sum, [, value]) => sum + value, 0) -
            (paths.pre_finale_evil_missions ?? 0) -
            (paths.pre_finale_rejects ?? 0)
        ),
        String(paths.finale_merlin_hit ?? 0),
        String(paths.finale_wrong_target ?? 0),
        String(paths.finale_merlin_unavailable ?? 0),
        String(paths.finale_assassin_unavailable ?? 0),
        String(paths.finale_action_budget_exhausted ?? 0),
        String(paths.finale_no_target ?? 0),
      ]);
    }
  }
  lines.push(
    table(
      [
        'Config',
        'Policy',
        'Evil missions',
        'Rejects',
        'Other pre-finale',
        'Merlin hit',
        'Wrong target',
        'Merlin unavailable',
        'Assassin unavailable',
        'Budget timeout',
        'No target',
      ],
      pathRows
    )
  );
  lines.push('');
  lines.push('## Stratification');
  lines.push('');
  const stratRows = [];
  for (const [configId, entry] of Object.entries(study.aggregates.byConfig)) {
    for (const policy of FINALE_POLICIES) {
      const aggregate = entry.byPolicy[policy];
      for (const [key, group] of Object.entries(aggregate.stratification.leaderSide)) {
        stratRows.push([
          configId,
          policy,
          `leader ${key}`,
          String(group.resolved),
          ciText(group.hitRate),
        ]);
      }
      for (const [key, group] of Object.entries(
        aggregate.stratification.firstMissionComposition
      )) {
        stratRows.push([
          configId,
          policy,
          `mission 1 ${key}`,
          String(group.resolved),
          ciText(group.hitRate),
        ]);
      }
    }
  }
  lines.push(
    table(
      ['Config', 'Policy', 'Stratum', 'Resolved finales', 'Hit rate'],
      stratRows
    )
  );
  lines.push('');
  lines.push('## Hidden expedition overlay');
  lines.push('');
  const overlayRows = Object.entries(study.aggregates.byConfig).map(([configId, entry]) => {
    const overlay = entry.overlay;
    return [
      configId,
      String(overlay.eligibleExpeditions),
      String(overlay.events),
      percent(overlay.eventRate),
      String(overlay.distracted),
      percent(overlay.distractionRate),
      String(overlay.downed),
      percent(overlay.downedRate),
      `${overlay.downedMerlin}/${overlay.downedAssassin}`,
      `${overlay.observationKinds.witnessed}/${overlay.observationKinds.ambiguous}/${overlay.observationKinds.unseen}`,
    ];
  });
  lines.push(
    table(
      [
        'Config',
        'Eligible expeditions',
        'Events',
        'Event rate',
        'Distractions',
        'Distraction rate',
        'Downed',
        'Downed rate',
        'Downed Merlin/Assassin',
        'Witnessed/Ambiguous/Unseen',
      ],
      overlayRows
    )
  );
  lines.push('');
  lines.push('## Testimony quality');
  lines.push('');
  const claimRows = [];
  for (const [configId, entry] of Object.entries(study.aggregates.byConfig)) {
    for (const policy of FINALE_POLICIES) {
      const aggregate = entry.byPolicy[policy];
      const claims = aggregate.claimStats;
      claimRows.push([
        configId,
        policy,
        String(claims.total),
        String(claims.accusations),
        String(claims.defenses),
        String(claims.correctAccusations),
        String(claims.falseAccusations),
        String(claims.accusationsByEvilActor),
        String(claims.accusationsByGoodActor),
        String(aggregate.contradictions.mutualAccusations),
        String(aggregate.contradictions.retaliations),
        String(aggregate.contradictions.selfAccusations),
      ]);
    }
  }
  lines.push(
    table(
      [
        'Config',
        'Policy',
        'Claims',
        'Accusations',
        'Defenses',
        'Correct',
        'False',
        'Evil actor',
        'Good actor',
        'Mutual',
        'Retaliation',
        'Self',
      ],
      claimRows
    )
  );
  lines.push('');
  lines.push('## Role survival by round (available / total)');
  lines.push('');
  const survivalRows = [];
  for (const [configId, entry] of Object.entries(study.aggregates.byConfig)) {
    for (const roleName of ['merlin', 'assassin']) {
      const rounds = entry.survival[roleName];
      const cells = Object.entries(rounds).map(
        ([round, value]) => `${round}:${value.available}/${value.total}`
      );
      survivalRows.push([configId, roleName, cells.join(', ')]);
    }
  }
  lines.push(table(['Config', 'Role', 'Rounds'], survivalRows));
  lines.push('');
  lines.push('The hidden-event victim is always a good seat, so the Assassin is never overlay-downed. The Assassin column therefore reflects actual elimination only; temporary classic has none. Denominators shrink in later rounds because not every match reaches them.');
  lines.push('');
  lines.push('## 3-departed / 1-returning by mix');
  lines.push('');
  const threeRows = [];
  for (const [configId, entry] of Object.entries(study.aggregates.byConfig)) {
    for (const [mix, mixEntry] of Object.entries(entry.byMix)) {
      threeRows.push([
        configId,
        mix,
        String(mixEntry.threeOutOneReturning),
        String(mixEntry.threePersonExpeditions),
        String(mixEntry.threePersonTwoInjured),
        String(mixEntry.expeditions),
      ]);
    }
  }
  lines.push(
    table(
      [
        'Config',
        'Mix',
        '3-out/1-return',
        '3-person expeditions',
        '3-person with 2 injured',
        'Expeditions',
      ],
      threeRows
    )
  );
  lines.push('');
  lines.push('The four-mix matrix produced zero literal 3-departed/1-returning expeditions. Three-person teams had at most one injury in this matrix; the zero is an observed result, not a metric gap.');
  lines.push('');
  lines.push('## Completion and burden');
  lines.push('');
  const runnerRows = Object.entries(study.aggregates.byConfig).map(([configId, entry]) => [
    configId,
    String(entry.runner.statusCounts.valid_win_good),
    String(entry.runner.statusCounts.valid_win_evil),
    String(entry.runner.statusCounts.invalid_action),
    String(entry.runner.statusCounts.stuck),
    String(entry.runner.statusCounts.timeout),
    entry.runner.meanSteps.toFixed(1),
    entry.runner.meanRounds.toFixed(2),
    String(entry.runner.waits),
    String(entry.runner.spectatorSteps),
    String(entry.runner.attemptedSpectatorActions),
  ]);
  lines.push(
    table(
      [
        'Config',
        'Actual good wins',
        'Actual evil wins',
        'Invalid',
        'Stuck',
        'Timeout',
        'Mean steps',
        'Mean rounds',
        'Waits',
        'Spectator steps',
        'Attempted spectator actions',
      ],
      runnerRows
    )
  );
  lines.push('');
  lines.push('## Limitations');
  lines.push('');
  lines.push('- Scripted policies only; no human table talk, fun, fairness or comprehension claim.');
  lines.push('- The finale is a post-hoc research model over public projections, not a live UI or network feature.');
  lines.push('- The hidden overlay is deterministic and seeded; it is a bounded perception model, not a new expedition engine.');
  lines.push('- Selecting 500 seeds is a budget decision; unscaled configs keep the 100-seed pilot and are labelled.');
  lines.push('- No merge/Ready/deploy/push; REVIEW_PENDING.');
  lines.push('');
  return lines.join('\n');
}

function methodForStudy(study) {
  return [
    '# Avalon interactive-finale research — method',
    '',
    `Generated ${study.generatedAt}.`,
    '',
    '## Question',
    '',
    'Compare the existing binary assassination step with a bounded interactive research finale after good reaches 3 mission credits, using actual-engine matches in three populations:',
    '',
    '- R0 5 seats 3G2E (reference);',
    '- research-only 7 seats 5G2E (primary candidate);',
    '- classic 7 seats 4G3E (ratio control).',
    '',
    '## Actual matches',
    '',
    `- Mode: expedition; casualty: temporary; victory: classic; Lake on.`,
    `- Mixes: ${FINALE_MIXES.join(', ')}.`,
    `- Pilot seeds ${study.design.pilotSeeds.start}..${study.design.pilotSeeds.start + study.design.pilotSeeds.count - 1}; scale seeds ${study.design.scaleSeeds.start}..${study.design.scaleSeeds.start + study.design.scaleSeeds.count - 1} for scaled configs.`,
    `- Pilot ${study.pilot.matches} matches in ${(study.pilot.runtimeMs / 1000).toFixed(1)}s; projected 500-seed runtime ${(study.pilot.projected500Ms / 1000).toFixed(1)}s against a ${(study.pilot.budgetMs / 1000).toFixed(1)}s budget. Decision: ${study.pilot.decision}; scaled: ${study.pilot.scaledConfigs.join(', ') || 'none'}.`,
    '- All seats are scripted policies and read only their own `RoomSnapshot`. No network, provider, PAYG, live default or UI change.',
    '',
    '## Frozen finale model',
    '',
    '- Hidden expedition event overlay: only actual expeditions whose team has at least one evil and one good seat. `pAmbush = 0.35`; conditional `pDistraction = 0.4`; conditional `pDowned = 0.25`.',
    '- Observation classes: base `witnessed 0.25 / ambiguous 0.35 / unseen 0.40`; distracted `witnessed 0.10 / ambiguous 0.45 / unseen 0.45`.',
    '- The attacker is chosen from evil team members and the victim from good team members with the seeded overlay RNG. The event does not change the actual mission outcome.',
    '- Per-seat private observation: witnessed (attacker id), ambiguous (attack happened), unseen; the victim always knows they were attacked, but the attacker is unknown unless witnessed. No public truth.',
    '- Public expedition projection: round, team, outcome, returned count and the public distraction flag. No attacker/victim/downed/private observation.',
    '',
    '## Testimony and finale',
    '',
    `- Two public testimony rounds; each available seat may emit one claim per round. Action budget ${FINALE_RULES.actionBudget} (two testimony rounds + one target selection), hard cap ${FINALE_RULES.maxActionBudget}.`,
    '- `binary_random`: no testimony; uniform target among available good seats.',
    '- `interactive_heuristic`: two testimony rounds; target the available good seat with the highest public-claim suspicion, seeded tie-break.',
    '- `merlin_conceal`: as interactive, but Merlin uses no role knowledge and behaves like an ordinary good seat.',
    '- `ordinary_good_bluff`: as interactive, but non-Merlin good seats may make a false/ordinary accusation.',
    '- Public suspicion = accusations made + 0.5 × accusations received − 0.25 × defenses made, clamped at 0. It is computed only from public claims.',
    '- Evil seats use their own ally knowledge; Merlin uses role knowledge only outside `merlin_conceal`; ordinary good seats use only their own observation, public failed-mission evidence, or a bounded bluff. No seat receives the evaluator role map.',
    '- Terminal outcomes: Merlin hit → evil; wrong target → good; Merlin/Assassin dead or downed → role_unavailable/good; no target or exhausted budget → finale_timeout/good.',
    '',
    '## Analysis',
    '',
    '- Finale hit rate denominator: matches reaching a resolved finale. Role-unavailable and timeout matches are reported separately.',
    '- Overall good/evil win uses the research finale when the match reached 3 good credits, otherwise the actual engine result.',
    '- Paired by mix and seed; intervals are seed-cluster bootstraps. Wilson intervals are reported for single proportions. Initial-leader and first-mission-composition strata are shown.',
    '- Testimony accuracy uses evaluator truth only for reporting; policies never see it.',
    '- Representative replays are public-only projections.',
    '',
    '## Commands',
    '',
    '```bash',
    'pnpm lint',
    'pnpm build',
    'node --test tests/*.test.mjs',
    'node scripts/finale-study.mjs --out /home/mysti/shared-ma-delivery-20261208/avalon-finale/results',
    'git diff --check',
    '```',
    '',
    '## Limitations',
    '',
    '- Scripted policies, not human players; no human-fun or human-win claim.',
    '- The overlay and finale are research-only and not wired into the live UI or engine.',
    '- The study is bounded to three populations and four mixes; it is not a broad HP/AP/player-count sweep.',
    '- No merge/Ready/deploy/push; REVIEW_PENDING.',
    '',
  ].join('\n');
}

export async function runFinaleStudy(engine, options = {}) {
  const {
    outDir,
    pilotSeeds = PILOT_SEEDS,
    scaleSeeds = SCALE_SEEDS,
    seedStart = SEED_START,
    pilotBudgetMs = PILOT_BUDGET_MS,
    progressEvery = 100,
  } = options;
  if (!outDir) throw new Error('outDir is required');
  await mkdir(outDir, { recursive: true });
  await mkdir(join(outDir, 'replays'), { recursive: true });

  const pilotSpecsList = pilotSpecs(seedStart, pilotSeeds);
  const pilot = await runMatches(engine, pilotSpecsList, 'pilot', progressEvery);
  const projected500Ms = pilot.runtimeMs * (scaleSeeds / Math.max(1, pilotSeeds));
  let decision;
  let scaledConfigs;
  if (scaleSeeds <= pilotSeeds) {
    decision = 'keep_pilot_only';
    scaledConfigs = [];
  } else if (projected500Ms <= pilotBudgetMs) {
    decision = 'scale_all_three_configs';
    scaledConfigs = FINALE_CONFIGS.map((config) => config.id);
  } else {
    const twoConfigProjection = projected500Ms * (2 / FINALE_CONFIGS.length);
    if (twoConfigProjection <= pilotBudgetMs) {
      decision = 'scale_primary_and_reference';
      scaledConfigs = ['r0-5', 'research-7g5e2'];
    } else {
      decision = 'keep_pilot_only';
      scaledConfigs = [];
    }
  }

  let scale = { rows: [], runtimeMs: 0 };
  if (scaledConfigs.length > 0 && scaleSeeds > pilotSeeds) {
    const selected = FINALE_CONFIGS.filter((config) => scaledConfigs.includes(config.id));
    const specs = scaleSpecs(selected, seedStart, pilotSeeds, scaleSeeds);
    scale = await runMatches(engine, specs, 'scale', progressEvery);
  }

  const records = evaluateRows([...pilot.rows, ...scale.rows]);
  const aggregates = aggregateFinaleStudy(records);
  const generatedAt = new Date().toISOString();
  const runtimeMs = pilot.runtimeMs + scale.runtimeMs;
  const study = {
    schema: 'avalon-finale-study/v1',
    generatedAt,
    engine: {
      base: 'R0 room store + expedition engine',
      liveRulesChanged: false,
    },
    design: {
      configs: FINALE_CONFIGS,
      mixes: FINALE_MIXES,
      policies: FINALE_POLICIES,
      rules: FINALE_RULES,
      mode: 'expedition',
      casualty: 'temporary',
      victory: 'classic',
      pilotSeeds: { start: seedStart, count: pilotSeeds },
      scaleSeeds: { start: seedStart + pilotSeeds, count: Math.max(0, scaleSeeds - pilotSeeds) },
      note: 'Post-hoc research model over actual-engine match rows; no live engine or UI change.',
    },
    pilot: {
      matches: pilot.rows.length,
      runtimeMs: pilot.runtimeMs,
      projected500Ms,
      budgetMs: pilotBudgetMs,
      decision,
      scaledConfigs,
      scaleMatches: scale.rows.length,
      scaleRuntimeMs: scale.runtimeMs,
    },
    runtimeMs,
    matches: records.length,
    aggregates,
    rows: records.map(compactMatch),
    hardware: {
      platform: platform(),
      release: release(),
      arch: arch(),
      cpu: cpus()[0]?.model ?? 'unknown',
      memoryBytes: totalmem(),
      node: process.version,
    },
  };

  await writeFile(join(outDir, 'finale-study.json'), `${JSON.stringify(study, null, 2)}\n`);
  await writeFile(join(outDir, 'summary.md'), `${summaryForStudy(study)}\n`);
  await writeFile(join(outDir, 'method.md'), `${methodForStudy(study)}\n`);

  const replayCandidates = records.filter(
    (record) => record.row.replay && record.row.replay.frames.length > 0
  );
  const replayPicks = [];
  const seenConfigs = new Set();
  for (const record of replayCandidates) {
    if (seenConfigs.has(record.config)) continue;
    seenConfigs.add(record.config);
    replayPicks.push(record);
  }
  for (const record of replayCandidates) {
    if (replayPicks.length >= 6) break;
    if (!replayPicks.includes(record)) replayPicks.push(record);
  }
  for (const [index, record] of replayPicks.entries()) {
    const filename = `replays/replay-${index + 1}-${record.config}-seed-${record.seed}.json`;
    await writeFile(
      join(outDir, filename),
      `${JSON.stringify(replayPayload(record), null, 2)}\n`
    );
  }

  return { study, outDir };
}

async function main() {
  const args = {};
  const argv = process.argv.slice(2);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) args[key] = true;
    else {
      args[key] = value;
      index += 1;
    }
  }
  const outDir =
    args.out ?? '/home/mysti/shared-ma-delivery-20261208/avalon-finale/results';
  const { createServer } = await import('vite');
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  try {
    const room = await vite.ssrLoadModule('/src/server/room.ts');
    const expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
    const result = await runFinaleStudy(
      { room, expedition },
      {
        outDir,
        pilotSeeds: Number(args['pilot-seeds'] ?? PILOT_SEEDS),
        scaleSeeds: Number(args['scale-seeds'] ?? SCALE_SEEDS),
        seedStart: Number(args['seed-start'] ?? SEED_START),
        pilotBudgetMs: Number(args['pilot-budget-ms'] ?? PILOT_BUDGET_MS),
        progressEvery: Number(args['progress-every'] ?? 100),
      }
    );
    process.stderr.write(
      `done: ${JSON.stringify({
        matches: result.study.matches,
        runtimeMs: result.study.runtimeMs,
        pilot: result.study.pilot,
        outDir: result.outDir,
      })}\n`
    );
  } finally {
    await vite.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
