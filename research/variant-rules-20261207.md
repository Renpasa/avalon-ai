# Avalon variant balance — frozen rules and matrix (2026-12-07)

**Status:** FROZEN before the main matrix. Do not silently change a cell. Any
post-freeze amendment must be appended under “Amendments” with its timestamp and
reason.

**Authority:** Shared MA Goal #202, Human-approved 2026-12-07.
**Worktree:** `/home/mysti/worktrees/avalon-p1-playable-20261205`
**Branch:** `goal-202/avalon-p1-playable-prototype`
**Start HEAD:** `0d603fd739118aeb7a7dd7fa3a3e229eba03098b`
**Scope:** research-only seams and an actual-engine study. No live default, UI,
network, provider, deployment or PR state changes.

## 1. Non-negotiable R0 defaults

The live path remains byte-for-byte behaviourally unchanged when no research
variant is supplied:

- 5 seats, `TEAM_COMPOSITION[5] = 3 good / 2 evil`
- `specialRoles = ['merlin', 'assassin']`
- Lake of Avalon on
- temporary injury (miss the next expedition only, then the smallest injured
  seats are restored until a legal team exists)
- 5-seat mission sizes `[2, 3, 2, 3, 3]`
- classic victory: 3 evil mission fails -> evil; 3 good mission successes ->
  assassination (Merlin hit -> evil, otherwise good); 5 rejected proposals ->
  evil
- UI, 3D, network, provider and #332 untouched

Tests assert this default independently of every variant.

## 2. Population matrix

`TEAM_COMPOSITION` mission sizes are engine-native for the seat count. The two
extra-good allocations are explicitly **research-only, not classic**.

| ID | Seats | Good/Evil | Mission sizes | Label |
| --- | ---: | --- | --- | --- |
| `r0-5` | 5 | 3/2 (classic) | `[2,3,2,3,3]` | R0 control |
| `classic-6` | 6 | 4/2 (classic) | `[2,3,4,3,4]` | classic ratio |
| `classic-7` | 7 | 4/3 (classic) | `[2,3,3,4,4]` | classic ratio |
| `classic-8` | 8 | 5/3 (classic) | `[3,4,4,5,5]` | classic ratio |
| `classic-9` | 9 | 6/3 (classic) | `[3,4,4,5,5]` | classic ratio |
| `research-7g5e2` | 7 | 5/2 (custom) | `[2,3,3,4,4]` | research-only, not classic |
| `research-8g6e2` | 8 | 6/2 (custom) | `[3,4,4,5,5]` | research-only, not classic |
| `classic-10` | 10 | 6/4 (classic) | `[3,4,4,5,5]` | optional, 25-seed sensitivity only |

Rules:

- `playerCount` is 5–10; room `maxSeats` and AI fill equal `playerCount`.
- Classic compositions read `TEAM_COMPOSITION`; a custom composition must sum to
  `playerCount`, keep at least 1 good and 1 evil, and fit the special-role pool
  (`merlin` + `assassin` fit 7G5E2 and 8G6E2).
- 10 seats are run only if the time budget allows; otherwise the omission is
  reported, not silently pooled.
- Expedition map capacity is unchanged: spawn cells are 5, so a mission team
  larger than 5 is asserted illegal rather than expanding the map.

## 3. Casualty regimes

| Regime | Expedition injury consequence | Council action | Restoration |
| --- | --- | --- | --- |
| `temporary` (R0) | misses the next expedition | vote/propose/claim/lake retained | smallest injured seat(s) restored at a proposal boundary until a legal team exists |
| `lasting` | misses all future expeditions | vote/propose/claim/lake retained | none |
| `elimination` | becomes a spectator permanently | no vote/propose/mission/lake/assassinate/claim/chat | none |

Elimination rules:

- The seat stays in the match record and public seat list; `public.eliminatedSeats`
  is public.
- The seat keeps only facts already known to it (its own role and prior private
  facts). It receives no new private facts and no new expedition view.
- Server actions from an eliminated seat are rejected with `ACTOR_MISMATCH`.
- Ballots exclude eliminated seats. Proposals cannot name them. Leader rotation
  skips them. Lake inspection cannot target them. The Lake is skipped when no
  inspectable target remains.
- Eliminated seats are never resurrected.

## 4. Victory candidates

All candidates retain: 3 evil mission fails -> evil; 5 rejected proposals ->
evil. Good-side terminal handling differs.

| ID | Good terminal | Assassination | Finite fallback |
| --- | --- | --- | --- |
| `classic` | 3 good successes -> assassination if a living Assassin exists | yes | standard 5 rounds |
| `casualty_aware` | same as classic plus explicit inability-to-field terminal | yes | standard 5 rounds |
| `no_assassination` | 3 good successes -> good immediately; Assassin is inert | no | standard 5 rounds |
| `short_2_of_5` | 2 good successes -> assassination if alive; otherwise good | yes | after round 5, if no winner: good iff `goodWins >= 2`, else evil |

Inability-to-field (research-only terminal rule):

- Checked at the start of a proposing phase.
- If fieldable seats (not eliminated, not currently injured under the regime)
  are fewer than the configured mission size, evil wins with
  `endReason = 'unable_to_field'`.
- No auto-resurrection and no silent team-size change.
- `classic` victory without this rule is not run for `lasting`/`elimination`,
  because those cells are incoherent (the table can deadlock). This is an
  explicit omission, not a fake elimination result.

Role-holder death:

- Dead/eliminated Assassin: no assassination phase.
- Dead/eliminated Merlin: no immediate role-death win; Merlin cannot be
  targeted; if no legal Assassin target remains, good wins.
- Eliminated seats are never legal assassination or Lake targets.

## 5. Policy layer and R0 reproduction

Policy fixes are harness-only (`scripts/balance-sim.mjs`):

- `chooseAssassinationTarget(snapshot, context, policyName)`:
  - `random_legal` chooses uniformly among legal non-allies with the seeded
    per-seat RNG.
  - heuristic evil uses mission fails, vote/claim suspicion and a seeded
    tie-break; ties never fall back to seat id.
- Good accusations use bounded seeded bluff/noise; no role claim, no hidden
  information. Merlin's private knowledge is not a deterministic accusation
  tell.
- Policies still receive only their own `RoomSnapshot`; no `allRoles`, token,
  store or true player records.

R0 reproduction receipts:

- `stage0-r0-before-clean.json`: 120 matches (seeds 9001–9010 × 6 mixes × 2
  modes) from a clean `git archive` of `0d603fd` with `node_modules` symlinked;
  status counts good 31 / evil 89 / invalid 0 / stuck 0.
- `stage0-r0-after.json`: same seeds after the policy fix; good 21 / evil 99 /
  invalid 0 / stuck 0. Roles and initial leaders are identical; 18/120 public
  outcomes changed.
- Exact outcome reproduction is therefore impossible after the policy fix, by
  design. The receipts separate the intended policy effect from engine
  regressions: role assignment and leader assignment are unchanged.

## 6. Staged matrix (frozen)

All runs use the actual `src/server/room.ts` + `src/server/expedition.ts` +
`src/engine/*` through per-seat `RoomSnapshot` policies. All seats are human
policies (no internal AI) so every decision is observed; the two-human + AI fill
path is tested separately.

### Stage A — population pilot

- Populations: `r0-5`, `classic-6`, `classic-7`, `classic-8`, `classic-9`,
  `research-7g5e2`, `research-8g6e2`.
- Modes: `classic`, `expedition`.
- Casualty: `temporary`; victory: `classic`; Lake on.
- Mixes: all 6 (`all_cooperative`, `all_cautious`, `all_random`,
  `mixed_covert`, `mixed_early`, `role_targeted`).
- Seeds: discovery `1..60` (60 per cell).
- Size: 7 × 2 × 6 × 60 = 5,040 matches.
- Optional `classic-10`: 25 seeds, reported separately, never pooled.

### Stage B — casualty × victory

- Sizes: `5`, `7`, `8` (9 only if budget; otherwise reported as omitted).
- Composition: classic for those sizes.
- Mode: `expedition`.
- Casualty/victory cells:
  - `temporary`: `classic`, `casualty_aware`, `no_assassination`,
    `short_2_of_5`
  - `lasting`: `casualty_aware`, `no_assassination`, `short_2_of_5`
  - `elimination`: `casualty_aware`, `no_assassination`, `short_2_of_5`
- Mixes: `all_cooperative`, `all_cautious`, `mixed_covert`, `mixed_early`.
- Seeds: discovery `1..50` (50 per cell).
- Size: 3 sizes × 10 cells × 4 mixes × 50 = 6,000 expedition matches.
- Classic-mode controls: `temporary + classic` at each size × 4 mixes × 50 =
  600 matches, to keep mode effects separate from population/victory effects.

### Stage C — held-out paired evaluation

- Selected configs only; selected after Stage A/B using the predeclared rule
  below. The selected list is frozen in an amendment before any held-out run.
- Held-out seeds: `100001..100500` (500 per cell), disjoint from discovery.
- Mixes: the four Stage B mixes.
- Paired by seed and mix; cluster bootstrap by seed (all mixes for a seed move
  together), not independent rows.
- Minimum 500 seeds per selected config, or the maximum that fits the budget;
  the shortfall is reported.

### Selection rule (predeclared)

1. Eligible: valid rate ≥ 98 %, zero invalid/stuck/timeout matches.
2. Primary: good-win rate closest to 50 % on discovery, with Wilson 95 %
   interval reported; ties favour higher completion.
3. Secondary: lower forced-spectator burden (elimination), fewer
   `unable_to_field` terminals (lasting/elimination), and smaller rule change.
4. Preserve at least one negative/null cell.
5. Never pool classic and variant claims. No human-fun claim.

## 7. Analysis plan

Per config report:

- valid / invalid / stuck / timeout counts;
- good/evil wins split by terminal path: mission, assassination,
  assassination missed, rejects, inability, short fallback, other;
- conditional good success after 3 good-win credits, and good-win rate after
  three missions;
- remaining active/eligible seats by round;
- P(3 departed / 1 returned) and expedition injury/return profile;
- active-seat actions, eliminated-seat attempted actions (must be 0), forced
  spectator steps and rounds;
- accusation/defense counts, correct vs false accusations by evaluator truth,
  and actor-side breakdown;
- policy sensitivity by mix; leader-side and seat action bias;
- failure/recovery examples and public-only replays.

Uncertainty:

- Wilson intervals for single proportions.
- Paired differences use cluster bootstrap by seed; exact McNemar is reported
  only as a secondary unclustered diagnostic.
- Discovery and held-out seeds are disjoint.

## 8. Stop rules and preservation

- No unlimited sweep. Stage A 60 seeds; Stage B 50 seeds; Stage C 500 seeds.
- Scale only selected configs; every candidate, including negative/null, is
  written to JSON and summarized.
- Abort a cell and report it as invalid/stuck rather than dropping it.
- No live default changes. No merge/Ready/deploy/push.

## 9. Amendments

(none at freeze time)

### Amendment 1 — held-out selection frozen (2026-12-08)

Discovery completed at 11,640 matches (Stage A 5,040; Stage B 6,600), all
valid, zero invalid/stuck/timeout. The predeclared selection rule selected:

- `held-research-7g5e2` — 7 seats 5G2E, temporary, classic (highest good-win
  discovery cell, 42.8 % expedition).
- `held-research-8g6e2` — 8 seats 6G2E, temporary, classic (37.8 %).
- `held-classic-6` — 6 seats 4G2E, temporary, classic (36.1 %).
- `held-classic-7` — 7 seats 4G3E, temporary, classic (32.8 %).
- `held-classic-8` — 8 seats 5G3E, temporary, classic (23.1 %, negative
  population cell).
- `held-elimination-short-5` — 5 seats, elimination, short 2-of-5 (39.0 %,
  best casualty/victory cell).
- `held-elimination-short-7` — 7 seats, elimination, short 2-of-5 (37.5 %).
- `held-elimination-casualty-7` — 7 seats, elimination, casualty-aware
  (33.0 %).
- `held-no-assassination-7` — 7 seats, temporary, no assassination (86.0 %,
  upper-bound isolation cell).

Reference is R0 5 seats, temporary, classic, expedition. Held-out seeds are
`100001..100500` with the four Stage B mixes. The selection is frozen in
`selection-frozen.json` before the held-out run.

### Data location

Raw results, markdown summaries, policy receipts and public replays were written
outside the repository to
`/home/mysti/shared-ma-delivery-20261207/avalon-variant/results/`.
The code, tests and this frozen matrix are committed locally on the PR branch.
