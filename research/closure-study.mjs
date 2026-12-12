#!/usr/bin/env node
/**
 * Bounded closure study for the Human-approved 2026-12-09 grant.
 * Drives the real room/engine policies with virtual room time and no provider.
 * It is intentionally small: 50 seeds x 3 policy mixes x 4 frozen configs.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'vite';
import {
  mulberry32,
  hashSeed,
  seedRange,
  simulateMatch,
  wilsonInterval,
} from '../scripts/balance-sim.mjs';

const OUT = process.env.CLOSURE_OUT ?? '/home/mysti/shared-ma-delivery-20261209/evidence/avalon/t2';
const EXACT_HEAD = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const SOURCE_DIRTY = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim();
const SOURCE_STATE = SOURCE_DIRTY ? 'dirty' : 'clean';
const CONFIGS = [
  { id: 'R0', label: 'R0 classic 5', playerCount: 5, mode: 'classic' },
  { id: '7', label: 'Experimental 7', playerCount: 7, mode: 'expedition' },
  { id: '10', label: 'Experimental 10', playerCount: 10, mode: 'expedition' },
  { id: '12', label: 'Experimental 12', playerCount: 12, mode: 'expedition' },
];
const MIX_NAMES = ['all_cooperative', 'mixed_covert', 'role_targeted'];
const SEEDS = seedRange(Number(process.env.CLOSURE_SEED_START ?? 1), Number(process.env.CLOSURE_SEED_COUNT ?? 50));

function pct(value) {
  return `${(100 * value).toFixed(1)}%`;
}

function ciText(interval) {
  return `${pct(interval.p)} [${pct(interval.lower)}, ${pct(interval.upper)}]`;
}

function statusCounts(rows) {
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

function aggregate(rows) {
  const valid = rows.filter((row) => row.status.startsWith('valid_win_'));
  const good = valid.filter((row) => row.status === 'valid_win_good').length;
  const evil = valid.filter((row) => row.status === 'valid_win_evil').length;
  const finales = rows.filter((row) => row.finale);
  const expeditionResults = rows.flatMap((row) => row.expeditions ?? []);
  const returned = expeditionResults.reduce(
    (sum, row) => sum + (row.returnedSeatIds?.length ?? 0),
    0
  );
  const absent = expeditionResults.reduce(
    (sum, row) => sum + (row.absentSeatIds?.length ?? 0),
    0
  );
  const eliminated = rows.reduce(
    (sum, row) => sum + (row.final.eliminatedSeats?.length ?? 0),
    0
  );
  const clockExpiries = rows.reduce((sum, row) => sum + (row.clock?.expiries ?? 0), 0);
  const actedFinaleSeats = rows.map(
    (row) => Object.values(row.finaleActionsBySeat ?? {}).filter((count) => count > 0).length
  );
  return {
    matches: rows.length,
    statusCounts: statusCounts(rows),
    validMatches: valid.length,
    validRate: valid.length / rows.length,
    goodWins: good,
    evilWins: evil,
    goodWinRate: wilsonInterval(good, valid.length),
    finaleMatches: finales.length,
    finaleReasons: Object.fromEntries(
      [...new Set(finales.map((row) => row.finale.result?.reason ?? 'active'))].map(
        (reason) => [
          reason,
          finales.filter((row) => (row.finale.result?.reason ?? 'active') === reason).length,
        ]
      )
    ),
    expeditions: {
      count: expeditionResults.length,
      successes: expeditionResults.filter((row) => row.outcome === 'success').length,
      fails: expeditionResults.filter((row) => row.outcome === 'fail').length,
      returnedSeats: returned,
      absentSeats: absent,
      threeDepartedOneReturning: expeditionResults.filter(
        (row) => row.threeDepartedOneReturning
      ).length,
    },
    eliminatedSeats: eliminated,
    meanSteps: rows.reduce((sum, row) => sum + row.steps, 0) / rows.length,
    meanRounds: rows.reduce((sum, row) => sum + row.rounds, 0) / rows.length,
    meanExpeditionWaits: rows.reduce((sum, row) => sum + (row.waits ?? 0), 0) / rows.length,
    clockExpiries,
    meanActedFinaleSeats:
      actedFinaleSeats.length === 0
        ? 0
        : actedFinaleSeats.reduce((sum, value) => sum + value, 0) / actedFinaleSeats.length,
    leaderGood: rows.filter((row) => row.initialLeaderSide === 'good').length,
    leaderEvil: rows.filter((row) => row.initialLeaderSide === 'evil').length,
  };
}

function clusterInterval(rows) {
  // Resample whole seeds, not individual matches, so policy rows within a seed
  // are not treated as independent observations.
  const bySeed = new Map();
  for (const row of rows) {
    if (!bySeed.has(row.seed)) bySeed.set(row.seed, []);
    bySeed.get(row.seed).push(row.status === 'valid_win_good' ? 1 : 0);
  }
  const seeds = [...bySeed.values()];
  const random = mulberry32(hashSeed('closure-study-cluster', rows.length));
  const samples = [];
  for (let round = 0; round < 4000; round += 1) {
    let good = 0;
    let total = 0;
    for (let index = 0; index < seeds.length; index += 1) {
      const values = seeds[Math.floor(random() * seeds.length)];
      good += values.reduce((sum, value) => sum + value, 0);
      total += values.length;
    }
    samples.push(total === 0 ? 0 : good / total);
  }
  samples.sort((left, right) => left - right);
  return {
    mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    lower: samples[Math.floor(samples.length * 0.025)],
    upper: samples[Math.floor(samples.length * 0.975)],
  };
}

const vite = await createServer({
  server: { middlewareMode: true, hmr: false },
  appType: 'custom',
  logLevel: 'error',
});
const engine = {
  room: await vite.ssrLoadModule('/src/server/room.ts'),
  expedition: await vite.ssrLoadModule('/src/server/expedition.ts'),
};

const rows = [];
const started = Date.now();
try {
  for (const config of CONFIGS) {
    for (const mix of MIX_NAMES) {
      for (const seed of SEEDS) {
        rows.push(
          await simulateMatch(engine, {
            seed,
            mix,
            mode: config.mode,
            playerCount: config.playerCount,
            experimental: config.playerCount !== 5,
            maxSteps: 2500,
            clockStepMs: 1000,
          })
        );
      }
    }
  }
} finally {
  await vite.close();
}

const groups = {};
for (const config of CONFIGS) {
  const configRows = rows.filter((row) => row.playerCount === config.playerCount && row.mode === config.mode);
  groups[config.id] = {
    config,
    aggregate: aggregate(configRows),
    cluster: clusterInterval(configRows),
    byMix: Object.fromEntries(
      MIX_NAMES.map((mix) => [
        mix,
        aggregate(configRows.filter((row) => row.mix === mix)),
      ])
    ),
  };
}

const compactRows = rows.map((row) => ({
  config: row.playerCount === 5 && row.mode === 'classic' ? 'R0' : String(row.playerCount),
  seed: row.seed,
  mix: row.mix,
  status: row.status,
  steps: row.steps,
  rounds: row.rounds,
  winner: row.final.winner ?? null,
  endReason: row.final.endReason ?? null,
  finale: row.finale,
  initialLeaderSide: row.initialLeaderSide,
  expeditions: row.expeditions,
  waits: row.waits,
  eliminatedSeats: row.final.eliminatedSeats,
  actorOpportunities: row.actorOpportunities,
  finaleActionsBySeat: row.finaleActionsBySeat,
  clock: row.clock,
}));

await mkdir(OUT, { recursive: true });
await writeFile(
  `${OUT}/t2-results.json`,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      exactHead: EXACT_HEAD,
      sourceState: SOURCE_STATE,
      sourceDirtyPaths: SOURCE_DIRTY ? SOURCE_DIRTY.split('\n') : [],
      seeds: SEEDS.length,
      mixes: MIX_NAMES,
      configs: CONFIGS,
      runtimeMs: Date.now() - started,
      groups,
      rows: compactRows,
    },
    null,
    2
  )
);

const lines = [
  '# Avalon T1 closure study — bounded actual-engine run',
  '',
  `- Exact head: \`${EXACT_HEAD}\``,
  `- Source state: ${SOURCE_STATE}${SOURCE_DIRTY ? ` (${SOURCE_DIRTY.split('\n').length} dirty path(s))` : ''}`,
  `- Seeds: ${SEEDS[0]}..${SEEDS[SEEDS.length - 1]} (${SEEDS.length}); mixes: ${MIX_NAMES.join(', ')}`,
  `- Configs: ${CONFIGS.map((config) => config.label).join(', ')}`,
  `- Matches: ${rows.length}; runtime: ${((Date.now() - started) / 1000).toFixed(1)}s; virtual clock, no provider/network.`,
  '- Policies receive only their own snapshot and role; evaluator reads roles separately for reporting.',
  '- Fun, human perception, live provider behaviour and production are UNKNOWN.',
  '',
  '| Config | Valid | Good win | 95% Wilson | Finale matches | Finale reasons | Expedition successes | 3-out/1-return | Mean steps | Clock expiries | Mean finale seats acted | Seed-cluster 95% |',
  '|---|---:|---:|---|---:|---|---:|---:|---:|---:|---:|---|',
];
for (const config of CONFIGS) {
  const group = groups[config.id];
  const a = group.aggregate;
  lines.push(
    `| ${config.label} | ${a.validMatches}/${a.matches} | ${pct(a.goodWinRate.p)} | ${ciText(a.goodWinRate)} | ${a.finaleMatches} | ${JSON.stringify(a.finaleReasons)} | ${a.expeditions.successes}/${a.expeditions.count} | ${a.expeditions.threeDepartedOneReturning} | ${a.meanSteps.toFixed(1)} | ${a.clockExpiries} | ${a.meanActedFinaleSeats.toFixed(1)} | ${ciText({ p: group.cluster.mean, lower: group.cluster.lower, upper: group.cluster.upper })} |`
  );
}
lines.push(
  '',
  '## Per-mix',
  '',
  '| Config | Mix | Valid | Good win | Finale matches | Mean steps |',
  '|---|---|---:|---:|---:|---:|'
);
for (const config of CONFIGS) {
  for (const mix of MIX_NAMES) {
    const a = groups[config.id].byMix[mix];
    lines.push(
      `| ${config.label} | ${mix} | ${a.validMatches}/${a.matches} | ${pct(a.goodWinRate.p)} | ${a.finaleMatches} | ${a.meanSteps.toFixed(1)} |`
    );
  }
}
lines.push(
  '',
  '## Interpretation boundary',
  '',
  '- Invalid/stuck/timeout rows are reported, not silently dropped.',
  '- The 7/10/12 finale is entered only when the actual room engine reaches assassination conditions; a null finale is a non-finale terminal route, not a skipped measurement.',
  '- Seed-cluster intervals resample 50 whole seeds across all mixes; they are not a claim about human tables.',
  '- R0 is classic mode at five seats; 7/10/12 are experimental expedition mode. Mode and size are confounded and must not be read as a size-only effect.',
  '- Clock steps are deterministic virtual milliseconds per successful action; they are not wall-clock latency.',
  '- No prior 31,640/6,000 results are substituted for these new rules.',
  '- No live provider, canonical rule adoption, merge or deploy is implied.'
);
await writeFile(`${OUT}/t2-summary.md`, lines.join('\n'));
console.log(JSON.stringify({ runtimeMs: Date.now() - started, groups }, null, 2));
