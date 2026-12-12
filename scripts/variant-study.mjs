#!/usr/bin/env node
/**
 * Avalon variant balance study (Goal #202).
 *
 * Frozen rules/matrix: `research/variant-rules-20261207.md`.
 * The study drives the actual room store; policies only receive their own
 * RoomSnapshot. All seats are human policy seats so every decision is observed.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  MIX_NAMES,
  aggregateRows,
  hashSeed,
  mulberry32,
  pairedEffect,
  seedRange,
  simulateMatch,
  wilsonInterval,
} from './balance-sim.mjs';

export const POPULATIONS = Object.freeze([
  { id: 'r0-5', label: 'R0 5 seats 3G2E', playerCount: 5, roleComposition: null },
  { id: 'classic-6', label: 'Classic 6 seats 4G2E', playerCount: 6, roleComposition: null },
  { id: 'classic-7', label: 'Classic 7 seats 4G3E', playerCount: 7, roleComposition: null },
  { id: 'classic-8', label: 'Classic 8 seats 5G3E', playerCount: 8, roleComposition: null },
  { id: 'classic-9', label: 'Classic 9 seats 6G3E', playerCount: 9, roleComposition: null },
  {
    id: 'research-7g5e2',
    label: 'Research-only 7 seats 5G2E',
    playerCount: 7,
    roleComposition: { good: 5, evil: 2 },
  },
  {
    id: 'research-8g6e2',
    label: 'Research-only 8 seats 6G2E',
    playerCount: 8,
    roleComposition: { good: 6, evil: 2 },
  },
]);

export const PILOT_MIXES = Object.freeze([...MIX_NAMES]);
export const STAGE_B_MIXES = Object.freeze([
  'all_cooperative',
  'all_cautious',
  'mixed_covert',
  'mixed_early',
]);

export const STAGE_B_CELLS = Object.freeze({
  temporary: ['classic', 'casualty_aware', 'no_assassination', 'short_2_of_5'],
  lasting: ['casualty_aware', 'no_assassination', 'short_2_of_5'],
  elimination: ['casualty_aware', 'no_assassination', 'short_2_of_5'],
});

export function outcomePath(row) {
  const reason = row.final?.endReason ?? null;
  if (row.winner === 'evil') {
    if (reason === 'assassination') return 'assassination';
    if (reason === 'rejects') return 'rejects';
    if (reason === 'unable_to_field') return 'unable_to_field';
    if (reason === 'evil_missions') return 'evil_missions';
    return 'other_evil';
  }
  if (row.winner === 'good') {
    if (reason === 'assassination_missed') return 'assassination_missed';
    if (reason === 'short_final') return 'short_final';
    if (
      reason === 'good_missions' ||
      reason === 'assassin_dead' ||
      reason === 'no_assassination_target'
    ) {
      return 'good_missions';
    }
    return 'other_good';
  }
  return 'undecided';
}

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

/** Cluster bootstrap over seeds, with every mix of a seed moving together. */
export function clusterRate(rows, resamples = 5000) {
  const bySeed = new Map();
  for (const row of rows) {
    if (!row.status.startsWith('valid_win_')) continue;
    if (!bySeed.has(row.seed)) bySeed.set(row.seed, []);
    bySeed.get(row.seed).push(row.status === 'valid_win_good' ? 1 : 0);
  }
  const clusters = [...bySeed.values()].map((values) => mean(values));
  if (clusters.length === 0) {
    return { nSeeds: 0, p: 0, ci: { lower: 0, upper: 1 }, resamples };
  }
  const random = mulberry32(hashSeed('variant-cluster-rate', clusters.length, resamples));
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

function pairKey(row) {
  return `${row.mix}|${row.seed}`;
}

/** Paired effect with seed-cluster bootstrap and an unclustered McNemar check. */
export function pairedClusterEffect(candidateRows, referenceRows, resamples = 5000) {
  const reference = new Map();
  for (const row of referenceRows) {
    if (row.status.startsWith('valid_win_')) reference.set(pairKey(row), row);
  }
  const bySeed = new Map();
  const pairs = [];
  let missing = 0;
  for (const row of candidateRows) {
    if (!row.status.startsWith('valid_win_')) continue;
    const other = reference.get(pairKey(row));
    if (!other) {
      missing += 1;
      continue;
    }
    const a = row.status === 'valid_win_good' ? 1 : 0;
    const b = other.status === 'valid_win_good' ? 1 : 0;
    pairs.push({ mix: row.mix, seed: row.seed, a, b });
    if (!bySeed.has(row.seed)) bySeed.set(row.seed, []);
    bySeed.get(row.seed).push({ a, b });
  }
  const clusters = [...bySeed.values()].map((entries) => ({
    a: mean(entries.map((entry) => entry.a)),
    b: mean(entries.map((entry) => entry.b)),
  }));
  if (clusters.length === 0) {
    return {
      nSeeds: 0,
      nPairs: 0,
      missing,
      diff: 0,
      ci: { lower: 0, upper: 0 },
      unclustered: pairedEffect([], resamples),
    };
  }
  const random = mulberry32(
    hashSeed('variant-cluster-paired', clusters.length, pairs.length, resamples)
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
  return {
    nSeeds: clusters.length,
    nPairs: pairs.length,
    missing,
    diff: mean(clusters.map((cluster) => cluster.a - cluster.b)),
    ci: { lower: percentile(diffs, 0.025), upper: percentile(diffs, 0.975) },
    unclustered: pairedEffect(pairs, resamples),
  };
}

export function aggregateVariantRows(rows) {
  const base = aggregateRows(rows);
  const valid = rows.filter((row) => row.status.startsWith('valid_win_'));
  const paths = {};
  const endReasons = {};
  for (const row of rows) {
    const path = outcomePath(row);
    paths[path] = (paths[path] ?? 0) + 1;
    const reason = row.final?.endReason ?? 'none';
    endReasons[reason] = (endReasons[reason] ?? 0) + 1;
  }
  const reachedThree = valid.filter((row) => row.reachedThreeGood);
  const afterThreeGoodWins = reachedThree.filter(
    (row) => row.status === 'valid_win_good'
  ).length;
  const claimStats = valid.reduce(
    (totals, row) => {
      for (const [key, value] of Object.entries(row.claimStats ?? {})) {
        totals[key] = (totals[key] ?? 0) + value;
      }
      return totals;
    },
    {}
  );
  const eliminatedRows = valid.filter((row) => (row.eliminatedSeats ?? []).length > 0);
  const unableToField = valid.filter(
    (row) => row.final?.endReason === 'unable_to_field'
  ).length;
  const activeByRoundTotals = {};
  for (const row of valid) {
    for (const [round, seats] of Object.entries(row.activeByRound ?? {})) {
      if (!activeByRoundTotals[round]) activeByRoundTotals[round] = [];
      activeByRoundTotals[round].push(seats.length);
    }
  }
  const activeByRound = Object.fromEntries(
    Object.entries(activeByRoundTotals)
      .sort(([left], [right]) => Number(left) - Number(right))
      .map(([round, counts]) => [round, { mean: mean(counts), n: counts.length }])
  );
  const actionTotals = {};
  let actionCount = 0;
  for (const row of valid) {
    for (const entry of Object.values(row.actionsBySeat ?? {})) {
      for (const [key, value] of Object.entries(entry)) {
        actionTotals[key] = (actionTotals[key] ?? 0) + value;
        actionCount += value;
      }
    }
  }
  const leader = {
    goodLeader: valid.filter((row) => row.initialLeaderSide === 'good'),
    evilLeader: valid.filter((row) => row.initialLeaderSide === 'evil'),
  };
  const goodWinIfGoodLeader = leader.goodLeader.filter(
    (row) => row.status === 'valid_win_good'
  ).length;
  const goodWinIfEvilLeader = leader.evilLeader.filter(
    (row) => row.status === 'valid_win_good'
  ).length;
  return {
    ...base,
    paths,
    endReasons,
    reachedThreeGood: reachedThree.length,
    conditionalGoodWinAfterThree: wilsonInterval(afterThreeGoodWins, reachedThree.length),
    claimStats,
    elimination: {
      matchesWithElimination: eliminatedRows.length,
      eliminatedSeats: valid.reduce(
        (sum, row) => sum + (row.eliminatedSeats ?? []).length,
        0
      ),
      spectatorSteps: valid.reduce((sum, row) => sum + (row.spectatorSteps ?? 0), 0),
      meanSpectatorStepsPerEliminatedMatch: mean(
        eliminatedRows.map((row) => row.spectatorSteps ?? 0)
      ),
      spectatedRounds: valid.reduce((sum, row) => sum + (row.spectatedRounds ?? 0), 0),
      attemptedSpectatorActions: valid.reduce(
        (sum, row) =>
          sum + Object.values(row.spectatorActions ?? {}).reduce((a, b) => a + b, 0),
        0
      ),
      unableToField,
    },
    activeByRound,
    actions: { total: actionCount, byType: actionTotals },
    leaderBias: {
      goodLeader: {
        n: leader.goodLeader.length,
        goodWinRate: wilsonInterval(goodWinIfGoodLeader, leader.goodLeader.length),
      },
      evilLeader: {
        n: leader.evilLeader.length,
        goodWinRate: wilsonInterval(goodWinIfEvilLeader, leader.evilLeader.length),
      },
    },
    expedition: base.expedition,
  };
}

function groupRows(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return Object.fromEntries(
    [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, groupRows]) => [key, aggregateVariantRows(groupRows)])
  );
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

function explorationSpec(population, seed, mix, mode) {
  return {
    seed,
    mix,
    mode,
    playerCount: population.playerCount,
    ...(population.roleComposition
      ? { roleComposition: population.roleComposition }
      : {}),
    casualtyRegime: 'temporary',
    victoryRule: 'classic',
    maxSteps: 5000,
  };
}

async function runSpecs(engine, specs, progressEvery, label) {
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

export async function runStageA(engine, { seeds = 60, progressEvery = 1000 } = {}) {
  const seedList = seedRange(1, seeds);
  const specs = [];
  for (const population of POPULATIONS) {
    for (const mode of ['classic', 'expedition']) {
      for (const mix of PILOT_MIXES) {
        for (const seed of seedList) {
          specs.push(explorationSpec(population, seed, mix, mode));
        }
      }
    }
  }
  const batch = await runSpecs(engine, specs, progressEvery, 'stage-a');
  const overall = aggregateVariantRows(batch.rows);
  const byPopulation = {};
  for (const population of POPULATIONS) {
    const populationRows = batch.rows.filter(
      (row) => row.playerCount === population.playerCount &&
        (population.roleComposition
          ? row.roleComposition?.good === population.roleComposition.good &&
            row.roleComposition?.evil === population.roleComposition.evil
          : row.roleComposition === null)
    );
    byPopulation[population.id] = {
      ...population,
      aggregate: aggregateVariantRows(populationRows),
      byMode: groupRows(populationRows, (row) => row.mode),
      byMixMode: groupRows(populationRows, (row) => `${row.mix}|${row.mode}`),
    };
  }
  return {
    schema: 'avalon-variant-stage-a/v1',
    generatedAt: new Date().toISOString(),
    design: {
      populations: POPULATIONS,
      modes: ['classic', 'expedition'],
      mixes: PILOT_MIXES,
      seeds: seedList,
      casualty: 'temporary',
      victory: 'classic',
      seats: 'all-human policy seats',
    },
    runtimeMs: batch.runtimeMs,
    matches: batch.rows.length,
    aggregate: overall,
    byPopulation,
    byMixMode: groupRows(batch.rows, (row) => `${row.mix}|${row.mode}`),
    rows: batch.rows,
  };
}

export async function runStageB(engine, { seeds = 50, progressEvery = 1000 } = {}) {
  const seedList = seedRange(1, seeds);
  const specs = [];
  const cells = [];
  for (const playerCount of [5, 7, 8]) {
    for (const casualtyRegime of ['temporary', 'lasting', 'elimination']) {
      for (const victoryRule of STAGE_B_CELLS[casualtyRegime]) {
        const id = `b-${playerCount}-${casualtyRegime}-${victoryRule}`;
        cells.push({ id, playerCount, casualtyRegime, victoryRule, mode: 'expedition' });
        for (const mix of STAGE_B_MIXES) {
          for (const seed of seedList) {
            specs.push({
              seed,
              mix,
              mode: 'expedition',
              playerCount,
              casualtyRegime,
              victoryRule,
              maxSteps: 5000,
            });
          }
        }
      }
    }
    const controlId = `b-${playerCount}-temporary-classic-classic-mode`;
    cells.push({
      id: controlId,
      playerCount,
      casualtyRegime: 'temporary',
      victoryRule: 'classic',
      mode: 'classic',
      control: true,
    });
    for (const mix of STAGE_B_MIXES) {
      for (const seed of seedList) {
        specs.push({
          seed,
          mix,
          mode: 'classic',
          playerCount,
          casualtyRegime: 'temporary',
          victoryRule: 'classic',
          maxSteps: 5000,
        });
      }
    }
  }
  const batch = await runSpecs(engine, specs, progressEvery, 'stage-b');
  const byCell = {};
  for (const cell of cells) {
    const cellRows = batch.rows.filter(
      (row) =>
        row.playerCount === cell.playerCount &&
        row.mode === cell.mode &&
        row.casualtyRegime === cell.casualtyRegime &&
        row.victoryRule === cell.victoryRule
    );
    byCell[cell.id] = {
      ...cell,
      aggregate: aggregateVariantRows(cellRows),
      byMix: groupRows(cellRows, (row) => row.mix),
    };
  }
  return {
    schema: 'avalon-variant-stage-b/v1',
    generatedAt: new Date().toISOString(),
    design: {
      sizes: [5, 7, 8],
      cells: STAGE_B_CELLS,
      mixes: STAGE_B_MIXES,
      seeds: seedList,
      note: 'classic victory is not run for lasting/elimination because a table may deadlock without the inability terminal rule',
    },
    runtimeMs: batch.runtimeMs,
    matches: batch.rows.length,
    aggregate: aggregateVariantRows(batch.rows),
    cells,
    byCell,
    rows: batch.rows,
  };
}

export async function runStageC(engine, selected, { seeds = 500, progressEvery = 1000 } = {}) {
  const seedList = seedRange(100001, seeds);
  const reference = {
    id: 'held-r0-5',
    label: 'R0 5 seats 3G2E, temporary, classic',
    playerCount: 5,
    casualtyRegime: 'temporary',
    victoryRule: 'classic',
    mode: 'expedition',
  };
  const specs = [];
  const configs = [];
  for (const config of [reference, ...selected]) {
    if (configs.some((entry) => entry.id === config.id)) continue;
    const materialized = { ...reference, ...config };
    configs.push(materialized);
    for (const mix of STAGE_B_MIXES) {
      for (const seed of seedList) {
        specs.push({
          seed,
          mix,
          mode: materialized.mode ?? 'expedition',
          playerCount: materialized.playerCount,
          ...(materialized.roleComposition
            ? { roleComposition: materialized.roleComposition }
            : {}),
          casualtyRegime: materialized.casualtyRegime,
          victoryRule: materialized.victoryRule,
          maxSteps: 5000,
        });
      }
    }
  }
  const batch = await runSpecs(engine, specs, progressEvery, 'stage-c');
  const referenceRows = batch.rows.filter(
    (row) =>
      row.playerCount === reference.playerCount &&
      row.casualtyRegime === reference.casualtyRegime &&
      row.victoryRule === reference.victoryRule &&
      row.mode === reference.mode
  );
  const byConfig = {};
  for (const config of configs) {
    const configRows = batch.rows.filter(
      (row) =>
        row.playerCount === config.playerCount &&
        row.mode === (config.mode ?? 'expedition') &&
        row.casualtyRegime === config.casualtyRegime &&
        row.victoryRule === config.victoryRule &&
        (config.roleComposition
          ? row.roleComposition?.good === config.roleComposition.good &&
            row.roleComposition?.evil === config.roleComposition.evil
          : row.roleComposition === null)
    );
    byConfig[config.id] = {
      ...config,
      aggregate: aggregateVariantRows(configRows),
      byMix: groupRows(configRows, (row) => row.mix),
      vsR0: config.id === reference.id
        ? null
        : pairedClusterEffect(configRows, referenceRows),
      clusterRate: clusterRate(configRows),
    };
  }
  return {
    schema: 'avalon-variant-stage-c/v1',
    generatedAt: new Date().toISOString(),
    design: {
      reference,
      selected: configs.map((config) => config.id),
      mixes: STAGE_B_MIXES,
      seeds: seedList,
      note: 'held-out seeds are disjoint from discovery; paired by mix and seed; CI is a seed-cluster bootstrap',
    },
    runtimeMs: batch.runtimeMs,
    matches: batch.rows.length,
    reference: {
      ...reference,
      aggregate: aggregateVariantRows(referenceRows),
      byMix: groupRows(referenceRows, (row) => row.mix),
      clusterRate: clusterRate(referenceRows),
    },
    byConfig,
    rows: batch.rows,
  };
}

function summaryTableForStageA(stageA) {
  const rows = [];
  for (const population of POPULATIONS) {
    const entry = stageA.byPopulation[population.id];
    for (const mode of ['classic', 'expedition']) {
      const aggregate = entry.byMode[mode];
      rows.push([
        population.id,
        population.label,
        mode,
        `${aggregate.validMatches}/${aggregate.matches}`,
        ciText(aggregate.goodWinRate),
        ciText(aggregate.evilWinRate),
        aggregate.meanRounds.toFixed(2),
        aggregate.meanSteps.toFixed(1),
        aggregate.expedition.count === 0
          ? '—'
          : `${aggregate.expedition.successes}/${aggregate.expedition.count}`,
        String(aggregate.elimination.unableToField),
      ]);
    }
  }
  return table(
    [
      'Population',
      'Label',
      'Mode',
      'Valid',
      'Good win',
      'Evil win',
      'Mean rounds',
      'Mean steps',
      'Expedition success',
      'Unable',
    ],
    rows
  );
}

function summaryTableForStageB(stageB) {
  const rows = [];
  for (const cell of stageB.cells) {
    const aggregate = stageB.byCell[cell.id].aggregate;
    const paths = aggregate.paths;
    rows.push([
      cell.id,
      cell.mode,
      `${aggregate.validMatches}/${aggregate.matches}`,
      ciText(aggregate.goodWinRate),
      ciText(aggregate.evilWinRate),
      `m${paths.evil_missions ?? 0}/a${paths.assassination ?? 0}/r${paths.rejects ?? 0}/u${paths.unable_to_field ?? 0}`,
      `miss${paths.assassination_missed ?? 0}/noass${paths.good_missions ?? 0}/short${paths.short_final ?? 0}`,
      `${aggregate.expedition.threeDepartedOneReturning}/${aggregate.expedition.count}`,
      String(aggregate.elimination.attemptedSpectatorActions),
      aggregate.elimination.meanSpectatorStepsPerEliminatedMatch.toFixed(1),
      ciText(aggregate.conditionalGoodWinAfterThree),
    ]);
  }
  return table(
    [
      'Cell',
      'Mode',
      'Valid',
      'Good win',
      'Evil win',
      'Evil paths m/a/r/u',
      'Good paths miss/no-ass/short',
      '3-out/1-return',
      'Spectator actions',
      'Mean spectator steps',
      'Good after 3 credits',
    ],
    rows
  );
}

function summaryTableForStageC(stageC) {
  const rows = [];
  for (const [id, entry] of Object.entries(stageC.byConfig)) {
    const aggregate = entry.aggregate;
    const vs = entry.vsR0;
    rows.push([
      id,
      `${aggregate.validMatches}/${aggregate.matches}`,
      ciText(aggregate.goodWinRate),
      ciText(aggregate.evilWinRate),
      vs
        ? `${(100 * vs.diff).toFixed(1)} pts [${(100 * vs.ci.lower).toFixed(1)}, ${(100 * vs.ci.upper).toFixed(1)}]`
        : 'reference',
      vs ? vs.nSeeds : '—',
      String(aggregate.elimination.unableToField),
      String(aggregate.elimination.attemptedSpectatorActions),
      aggregate.meanRounds.toFixed(2),
    ]);
  }
  return table(
    [
      'Config',
      'Valid',
      'Good win',
      'Evil win',
      'Paired Δ vs R0 (seed-cluster 95% CI)',
      'Seed clusters',
      'Unable',
      'Spectator actions',
      'Mean rounds',
    ],
    rows
  );
}

export async function runVariantStudy(engine, options = {}) {
  const {
    outDir,
    stage = 'discovery',
    selected = [],
    stageASeeds = 60,
    stageBSeeds = 50,
    heldOutSeeds = 500,
    progressEvery = 1000,
  } = options;
  if (!outDir) throw new Error('outDir is required');
  await mkdir(outDir, { recursive: true });
  const phaseTimes = {};
  let stageA = null;
  let stageB = null;
  let stageC = null;

  if (stage === 'discovery' || stage === 'all') {
    let start = Date.now();
    stageA = await runStageA(engine, { seeds: stageASeeds, progressEvery });
    phaseTimes.stageAMs = Date.now() - start;
    await writeFile(
      join(outDir, 'stageA-population.json'),
      `${JSON.stringify(stageA, null, 2)}\n`
    );

    start = Date.now();
    stageB = await runStageB(engine, { seeds: stageBSeeds, progressEvery });
    phaseTimes.stageBMs = Date.now() - start;
    await writeFile(
      join(outDir, 'stageB-casualty-victory.json'),
      `${JSON.stringify(stageB, null, 2)}\n`
    );

    const summary = [
      '# Avalon variant study — discovery stages',
      '',
      `Generated ${new Date().toISOString()} from the actual room/engine.`,
      `Frozen matrix: research/variant-rules-20261207.md.`,
      '',
      '## Stage A — population pilot',
      '',
      `- Matches: ${stageA.matches}; runtime ${(phaseTimes.stageAMs / 1000).toFixed(1)}s; seeds 1..${stageASeeds}; all 6 mixes; both modes.`,
      `- Overall: ${stageA.aggregate.validMatches}/${stageA.matches} valid; good ${ciText(stageA.aggregate.goodWinRate)}; evil ${ciText(stageA.aggregate.evilWinRate)}.`,
      '',
      summaryTableForStageA(stageA),
      '',
      '## Stage B — casualty × victory',
      '',
      `- Matches: ${stageB.matches}; runtime ${(phaseTimes.stageBMs / 1000).toFixed(1)}s; seeds 1..${stageBSeeds}; expedition plus classic controls.`,
      `- Overall: ${stageB.aggregate.validMatches}/${stageB.matches} valid.`,
      `- Attempted spectator actions across the whole stage: ${stageB.aggregate.elimination.attemptedSpectatorActions}.`,
      '',
      summaryTableForStageB(stageB),
      '',
      '## Classification',
      '',
      'Invalid/stuck/timeout matches are excluded from win denominators and reported separately. These are scripted policies, not human fun.',
      '',
    ].join('\n');
    await writeFile(join(outDir, 'variant-summary.md'), summary);
  }

  if (stage === 'heldout' || stage === 'all') {
    const start = Date.now();
    stageC = await runStageC(engine, selected, {
      seeds: heldOutSeeds,
      progressEvery,
    });
    phaseTimes.stageCMs = Date.now() - start;
    await writeFile(
      join(outDir, 'stageC-heldout.json'),
      `${JSON.stringify(stageC, null, 2)}\n`
    );
    await writeFile(
      join(outDir, 'stageC-selection.json'),
      `${JSON.stringify(
        {
          schema: 'avalon-variant-selection/v1',
          frozenAt: new Date().toISOString(),
          rule:
            'Eligible = >=98% valid, zero invalid/stuck/timeout. Primary = good-win rate closest to 50% on discovery; ties favour completion. Secondary = lower forced-spectator burden, fewer inability terminals, smaller rule change. Preserve at least one negative/null cell. Never pool classic and variant claims.',
          reference: stageC.reference,
          selected,
        },
        null,
        2
      )}\n`
    );
    const summary = [
      '# Avalon variant study — held-out paired evaluation',
      '',
      `Generated ${new Date().toISOString()}. Seeds 100001..${100000 + heldOutSeeds}, mixes ${STAGE_B_MIXES.join(', ')}.`,
      '',
      `Reference: R0 5 seats, temporary, classic. Runtime ${(phaseTimes.stageCMs / 1000).toFixed(1)}s; ${stageC.matches} matches.`,
      '',
      '## Configs',
      '',
      summaryTableForStageC(stageC),
      '',
      '## Notes',
      '',
      '- Paired by mix and frozen seed; intervals are cluster bootstraps over seeds.',
      '- Exact McNemar p-values are secondary and unclustered; see JSON.',
      '- No live default changed. No human-fun claim.',
      '',
    ].join('\n');
    await writeFile(join(outDir, 'heldout-summary.md'), summary);
  }

  const hardware = {
    platform: platform(),
    release: release(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? 'unknown',
    memoryBytes: totalmem(),
    node: process.version,
  };
  const runtimeMs = Object.values(phaseTimes).reduce((sum, value) => sum + value, 0);
  const readme = [
    '# Avalon variant balance — data and receipts',
    '',
    `Generated ${new Date().toISOString()} on branch \`goal-202/avalon-p1-playable-prototype\`.`,
    '',
    'Frozen matrix: `research/variant-rules-20261207.md`.',
    '',
    '## Commands',
    '',
    '```bash',
    '# discovery (Stage A + B)',
    'node scripts/variant-study.mjs --out <this-dir> --stage discovery',
    '',
    '# held-out (after freezing stageC-selection.json)',
    'node scripts/variant-study.mjs --out <this-dir> --stage heldout --selected-file <selection.json>',
    '```',
    '',
    '## Runtime / hardware',
    '',
    `- Total study runtime: ${(runtimeMs / 1000).toFixed(1)}s.`,
    `- ${hardware.platform} ${hardware.release} ${hardware.arch}`,
    `- ${hardware.cpu}; ${hardware.memoryBytes} bytes RAM; Node ${hardware.node}`,
    '',
    '## Seeding and isolation',
    '',
    '- Every match seeds role assignment, leader assignment and each policy stream.',
    '- Policies read only their own `RoomSnapshot`; evaluator truth is separate.',
    '- All study seats are human policy seats; the two-human + AI fill path is tested separately.',
    '- No network, no live provider, no PAYG.',
    '',
    '## Files',
    '',
    '- `stageA-population.json` — population pilot rows and aggregates.',
    '- `stageB-casualty-victory.json` — casualty × victory rows and aggregates.',
    '- `variant-summary.md` — discovery tables.',
    '- `stageC-heldout.json` — selected configs on disjoint held-out seeds.',
    '- `stageC-selection.json` — frozen selection + reference.',
    '- `heldout-summary.md` — paired held-out table.',
    '- `replays/*.json` — public-only representative timelines.',
    '- `stage0-r0-before-clean.json`, `stage0-r0-after.json` — policy-change receipts.',
    '',
    '## UNKNOWN / limitations',
    '',
    '- Scripted policies are not human players; win rates do not generalise to human fun or table talk.',
    '- AI fill is tested for start/seat count only; controlled runs use all-policy human seats.',
    '- Hidden desertion/betrayal reasons and human fairness perception remain UNKNOWN.',
    '- No live default changed; no merge/Ready/deploy/push.',
    '',
  ].join('\n');
  await writeFile(join(outDir, 'README.md'), readme);

  return { outDir, stageA, stageB, stageC, runtimeMs, phaseTimes };
}

async function writeReplays(engine, outDir) {
  const replayDir = join(outDir, 'replays');
  await mkdir(replayDir, { recursive: true });
  const picks = [
    {
      file: 'replay-elimination-spectator.json',
      label: 'Elimination: a seat becomes a spectator',
      spec: {
        seed: 5,
        mix: 'all_random',
        mode: 'expedition',
        playerCount: 5,
        casualtyRegime: 'elimination',
        victoryRule: 'casualty_aware',
      },
    },
    {
      file: 'replay-unable-to-field.json',
      label: 'Lasting injury: unable to field',
      spec: {
        seed: 25,
        mix: 'all_random',
        mode: 'expedition',
        playerCount: 5,
        casualtyRegime: 'lasting',
        victoryRule: 'casualty_aware',
      },
    },
    {
      file: 'replay-no-assassination.json',
      label: 'No-assassination victory',
      spec: {
        seed: 2,
        mix: 'all_cooperative',
        mode: 'expedition',
        playerCount: 5,
        victoryRule: 'no_assassination',
      },
    },
    {
      file: 'replay-short-2-of-5.json',
      label: 'Short 2-of-5 victory',
      spec: {
        seed: 2,
        mix: 'all_cooperative',
        mode: 'expedition',
        playerCount: 5,
        victoryRule: 'short_2_of_5',
      },
    },
    {
      file: 'replay-7-seat-assassination.json',
      label: '7-seat assassination',
      spec: { seed: 5, mix: 'mixed_covert', mode: 'expedition', playerCount: 7 },
    },
    {
      file: 'replay-research-7g5e2.json',
      label: 'Research-only 7 seats 5G2E',
      spec: {
        seed: 5,
        mix: 'mixed_covert',
        mode: 'expedition',
        playerCount: 7,
        roleComposition: { good: 5, evil: 2 },
      },
    },
  ];
  const written = [];
  for (const pick of picks) {
    const row = await simulateMatch(engine, {
      ...pick.spec,
      maxSteps: 5000,
      captureReplay: true,
    });
    const payload = {
      label: pick.label,
      spec: pick.spec,
      status: row.status,
      winner: row.winner,
      final: row.final,
      note:
        'Only public RoomSnapshot projections are included. Roles, sides, policy internals and hidden expedition knowledge are absent.',
      publicTimeline: row.replay.frames,
      publicPlayers: row.replay.publicPlayers,
      publicSeats: row.replay.publicSeats,
      publicSummary: {
        missions: row.missions.map(({ round, team, fails, successes, outcome }) => ({
          round,
          team,
          fails,
          successes,
          outcome,
        })),
        expeditions: row.expeditions,
        claims: row.claimRecords,
        eliminatedSeats: row.eliminatedSeats,
        endReason: row.final.endReason,
      },
    };
    await writeFile(join(replayDir, pick.file), `${JSON.stringify(payload, null, 2)}\n`);
    written.push(pick.file);
  }
  return written;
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
  const outDir = args.out ?? '/home/mysti/shared-ma-delivery-20261207/avalon-variant/results';
  const selectedFile = args['selected-file'];
  const selected = selectedFile
    ? JSON.parse(await readFile(selectedFile, 'utf8'))
    : [];
  const { createServer } = await import('vite');
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  try {
    const room = await vite.ssrLoadModule('/src/server/room.ts');
    const expedition = await vite.ssrLoadModule('/src/server/expedition.ts');
    const result = await runVariantStudy(
      { room, expedition },
      {
        outDir,
        stage: args.stage ?? 'discovery',
        selected,
        stageASeeds: Number(args['stage-a-seeds'] ?? 60),
        stageBSeeds: Number(args['stage-b-seeds'] ?? 50),
        heldOutSeeds: Number(args['held-out-seeds'] ?? 500),
        progressEvery: Number(args['progress-every'] ?? 1000),
      }
    );
    if (args.stage === 'heldout' || args.stage === 'all') {
      const files = await writeReplays({ room, expedition }, outDir);
      process.stderr.write(`replays: ${files.join(', ')}\n`);
    }
    process.stderr.write(
      `done: ${JSON.stringify({
        matches:
          (result.stageA?.matches ?? 0) +
          (result.stageB?.matches ?? 0) +
          (result.stageC?.matches ?? 0),
        runtimeMs: result.runtimeMs,
        phaseTimes: result.phaseTimes,
      })}\n`
    );
  } finally {
    await vite.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
