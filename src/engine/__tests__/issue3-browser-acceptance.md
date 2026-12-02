# Issue #3 — independent T0 acceptance contract

Authority: [frozen AC1–AC5](https://github.com/Renpasa/avalon-ai/issues/3); [WDev v1.17 §5.1 and §6.2](https://github.com/Renpasa/ag-environment-config/blob/eb5514a3903b6cef08fcf02d44f550c3b585febd/docs/wdev-playbook.md). Base: `97a118d48cbdb7706515330671965c0f55dfbc35`. T0 only; no production source, package, provider or CI changes. Existing PR #2 is not the baseline and its implementation/test diff was not used.

## Engine contract / observed T0 evidence

Run from repository root after `pnpm install --frozen-lockfile`:

```sh
pnpm exec node --test src/engine/__tests__/issue3-game-loop.test.cjs
```

The test drives real exported engine transitions from an initial five-player fixture through team proposals, votes and mission cards, not a manually injected end-game state. Both target tests require assassination and an undecided winner first. The no-Assassin, three-failed-mission and fifth-rejection cases protect the existing behavior, including nonterminal intermediate rounds.

Actual execution in an isolated container: Node 22.16.0, TypeScript 5.8.3 (global compiler via NODE_PATH; not the locked project compiler). GitHub connector retrieved source at the exact baseline; all five imported engine/type files were reconstructed locally and verified byte-for-byte by Git blob SHA before compilation. No git clone/network access or browser build available in this container. The run used the same test content as this PR, expected blob `8f9a217cbd6ed6b205a99d7529c47ec1637c8c5d`. No production patch applied.

| File | Verified baseline blob |
|---|---|
| src/engine/gameLoop.ts | a2d831af6771755d0e4efb49b2f7751da649f681 |
| src/engine/ai.ts | 2cf006006f484eb17ee8fec4649ae6539ae1c95a |
| src/engine/lake.ts | 041037c8bf20f9d79b0af0035b18d041ae225441 |
| src/types/game.ts | 2b88bae82eef4561d8a62824a17bc72e923a3c5e |
| src/types/avalon.ts | 820c7de22dac49d5014c324ee25821316f970e1d |

Observed command (with global TypeScript available via NODE_PATH): `node --test src/engine/__tests__/issue3-game-loop.test.cjs`. Exit 1, 6 tests, 3 passed, 3 failed, 0 skipped/cancelled. Compiler succeeded. All failures are AssertionError, actual `{phase:'finished',winner:'good'}`, expected `{phase:'assassination',winner:null}`.

| AC | Case | Base observed | Implementation requirement |
|---|---|---|---|
| AC1 | Third success with Assassin/Merlin | RED | assassination, no winner |
| AC2 | Full path then target Merlin | RED at phase prerequisite | Evil finished |
| AC2 | Full path then target non-Merlin | RED at phase prerequisite | Good finished |
| AC3 | No Assassin, third success | PASS | retain Good finished |
| AC3 | Third failed mission | PASS | retain Evil finished |
| AC3 | Fifth rejected proposal | PASS | retain Evil finished |

AC2 target resolution itself is not reached on base; do not claim it was executed. AC4 GREEN and independent exact-head review remain future gates. T1 must not edit this test or oracle. Reviewer re-runs locked dependencies and verifies that intentionally reintroducing premature victory fails the test, in an isolated disposable checkout. A compiler/collection failure is not behavioral RED.

## Browser observation contract (AC1, AC2, AC5 — predeclared, NOT executed)

Use clean separate base and implementation checkouts and a fresh browser context per journey. Start the existing Vite dev app on loopback with locked dependencies, no production source changes. Use the actual SetupScreen, RoleReveal, GameBoard, proposal/vote/mission controls and AssassinationPanel. Enable the existing Mock Mode before Start; no API key, no live calls. Block non-loopback browser HTTP(S) requests (external cosmetic assets may be absent), record denied requests and verify zero provider requests, including attempts. No game-state injection, API interception that fabricates results, replacement UI, direct engine calls or manually set phase/winner. Real clicks and the existing mock responses only.

### Reproducible fixture

Five seats, default special roles Merlin then Assassin (other roles disabled), Lake disabled. IDs below are zero-based. The initial role pool is [Merlin, Assassin, Loyal, Loyal, Minion]. The production shuffle uses four Fisher–Yates draws, indices 4,3,2,1. A browser-only deterministic random fixture may be installed before loading the dev app. Example Playwright addInitScript body (runner outside the production bundle; no new dependency in T0):

```js
// Pass { miss: false } for H1/H2/A1; { miss: true } for A2.
({ miss }) => {
  const draws = [0.9, 0.4, 0.9, miss ? 0.1 : 0.9];
  let n = 0;
  Math.random = () => {
    const stack = new Error().stack || '';
    if (stack.includes('shuffle') && stack.includes('assignRoles')) {
      if (!draws.length) throw new Error('unexpected role shuffle draw');
      return draws.shift();
    }
    if (stack.includes('createInitialGameState')) return 0.9;
    // Distinct deterministic values > .5 keep existing mock votes approving.
    return 0.6 + ((++n * 0.6180339887498949) % 1) * 0.39;
  };
  window.__avalonT0RemainingShuffleDraws = () => draws.length;
}
```

Check fixture consumed four draws, correct human role, actual starting leader ID 4, final role reveal and all mission teams. If stack names or fixture differ on candidate, report limitation and use an equivalent reproducible random-only fixture (record actual seed/draws), not state injection. H1/H2/A1 expected seat map [Merlin, Loyal, Loyal, Assassin, Minion]; A2 expected [Loyal, Merlin, Loyal, Assassin, Minion]. This contract is a test design, not a claim the browser fixture has run successfully.

| Journey | Human seat | Interaction after third successful mission | Expected winner |
|---|---:|---|---|
| H1 | 3 (Assassin) | choose AI-0 (Merlin), confirm assassination | Evil |
| H2 | 3 (Assassin) | choose AI-1 (Loyal), confirm assassination | Good |
| A1 | 0 (Merlin) | wait for existing Mock AI Assassin (ID 3) targeting ID 0 | Evil |
| A2 | 0 (Loyal) | wait for existing Mock AI Assassin (ID 3) targeting ID 0 | Good |

AI proposals select the first N players in the existing mock implementation, so all three required teams contain only Good seats (0,1,2). Starting leader 4 then 0 then 1. At each proposal approve via UI and wait for the real AI votes; when human seat 0 leads round 2 choose IDs 0,1,2 in the player ring and confirm. When human is on a mission click SUCCESS; otherwise wait for mock AI cards. Wait on visible state changes rather than an arbitrary sleep; allow time for the existing queue/cooldown. Confirm three mission successes, zero failures, no result screen before the third success. Do not click restart until result is captured. Human target selection must require confirmation, and the final display must agree with the actual selected role. For AI runs capture the actual existing AI path, target log/record and role reveal; AI chooses the first non-self seat in mock mode. If a path stalls, report the observed state and do not force the result.

### Evidence and gate

- Before at exact base: actual five-player play to third success; capture final Good victory screen and absence of assassination (at minimum H1 and A1). H2/A2 cannot select/resolve on base if prematurely finished: record blocked, not a fabricated miss.
- After at exact candidate: H1/H2/A1/A2 actual browser play; capture third mission, assassination panel before confirmation or AI resolution (video if transient), actual target/role and final winner. Show three successful missions via visible tracker/log, and role reveal; if a field is not exposed, describe the limitation rather than simulating a screenshot. Capture no premature winner.
- Record SHA, browser/version, viewport, fixture/seat map, steps, outcome, artifact path/hash, and offline/provider request check. Provide screenshot or recording from the actual application, not mockups. Use identical viewport (desktop suggested 1440x900) and comparable fixture for before/after.
- AC5 cannot pass from unit tests, source inspection, previous PR screenshots or this document alone. Local Parent publishes actual Before/After artifact in AE Review Portal per WDev §6.2 and names the item; Web T0 cannot register the private desktop Portal.
- Pipeline: setup → role reveal → proposal → votes → mission → assassination → winner. Failure map: engine assertion = transition/oracle; browser mismatch = UI/AI wiring or fixture; missing screenshots/real journey = AC5 not proven. No mobile, new features, strategy tuning, provider or MA runtime changes.

Retention: the adjacent CJS regression and this contract are durable tests/evidence definitions for Issue #3. No existing test directory or contract in the base. Reproducible screenshots/log files stay outside git with artifact manifest/hash in the later implementation evidence. Temporary isolated compiled output is removed by the test. No implementation or merge authorized at T0.
