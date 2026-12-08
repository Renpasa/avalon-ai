# Avalon interactive-finale research — frozen rules (2026-12-08)

**Status:** FROZEN before the main runs. Do not silently change a parameter.
Any post-freeze amendment must be appended under “Amendments” with its
timestamp and reason.

**Authority:** Shared MA Goal #202, human-approved 2026-12-08
(https://github.com/Renpasa/ag-environment-config/issues/202#issuecomment-7511043533).
**Worktree:** `/home/mysti/worktrees/avalon-p1-playable-20261205`
**Branch:** `goal-202/avalon-p1-playable-prototype`
**Start HEAD:** `7b1098ebff9b706c725f358f64974fcca01ea4de`
**Scope:** research-only post-hoc model over actual-engine match rows. No live
rule, default, UI, network, provider, 3D or infrastructure change. No
merge/Ready/deploy/push.

## 1. Non-negotiable preservation

The live path remains behaviourally unchanged when no research variant is
supplied:

- 5 seats, `TEAM_COMPOSITION[5] = 3 good / 2 evil`;
- `specialRoles = ['merlin', 'assassin']`;
- Lake of Avalon on;
- temporary injury;
- 5-seat mission sizes `[2, 3, 2, 3, 3]`;
- classic victory: 3 evil mission fails → evil; 3 good mission successes →
  binary assassination (Merlin hit → evil, otherwise good); 5 rejected
  proposals → evil;
- UI, 3D, network, provider and PR state untouched.

The existing 31,640-match R0/variant evidence is preserved. This study only
adds an evaluator-only assassination record and an evaluator-only elimination
round map to `scripts/balance-sim.mjs`.

## 2. Frozen research question

Compare the existing binary assassination step with a bounded interactive
research finale after good reaches 3 mission credits, using actual-engine
matches:

| ID | Seats | Good/Evil | Role composition | Label |
| --- | ---: | --- | --- | --- |
| `r0-5` | 5 | 3/2 (classic) | merlin + assassin | R0 reference |
| `research-7g5e2` | 7 | 5/2 (custom) | merlin + assassin | primary candidate |
| `classic-7` | 7 | 4/3 (classic) | merlin + assassin | ratio control |

All runs use `mode = expedition`, `casualty = temporary`, `victory = classic`,
Lake on, and the four Stage B mixes:

`all_cooperative`, `all_cautious`, `mixed_covert`, `mixed_early`.

No broad HP/AP/player-count sweep. No live default or UI change.

## 3. Hidden expedition event overlay (research-only)

The overlay consumes the actual `expeditions` rows produced by the engine. It
never changes the actual mission outcome, actual injuries, public engine state
or any live rule.

### 3.1 Eligibility

An event is possible only for an actual expedition whose team contains at least
one evil seat **and** at least one good seat. No evil on the team → no
ambush/event. No good on the team → no legal victim → no event.

### 3.2 Frozen probabilities

All draws use a deterministic seeded RNG (`hashSeed('finale-overlay', seed,
mix, mode, playerCount, expeditionRound)` + `mulberry32`).

| Parameter | Value | Condition |
| --- | ---: | --- |
| `pAmbush` | 0.35 | eligible expedition |
| `pDistraction` | 0.40 | ambush occurred |
| `pDowned` | 0.25 | ambush occurred |
| witnessed | 0.25 | no distraction, per non-attacker seat |
| ambiguous | 0.35 | no distraction, per non-attacker seat |
| unseen | 0.40 | no distraction, per non-attacker seat |
| witnessed | 0.10 | distraction, per non-attacker seat |
| ambiguous | 0.45 | distraction, per non-attacker seat |
| unseen | 0.45 | distraction, per non-attacker seat |

Draw order: ambush, attacker, victim, distraction, downed, per-seat
observations in ascending seat order.

Attacker: uniformly chosen from the evil team members.
Victim: uniformly chosen from the good team members.
Distraction: evil creates a visible distraction. The public knows a distraction
occurred, but not who caused it.
Downed: the victim is downed for the research finale.

### 3.3 Per-seat private observation

- `witnessed`: the seat knows an attack happened and knows the attacker id.
- `ambiguous`: the seat knows an attack happened; the attacker is unknown.
- `unseen`: the seat does not know an attack happened.
- Victim knowledge: the victim always knows they were attacked; the attacker is
  unknown unless the victim drew `witnessed`.
- The attacker is not given an observer row; the attacker's knowledge is their
  own action.

### 3.4 Public projection

The council/public may see only:

- expedition round, team, outcome and returned count;
- the public distraction flag (occurred / not occurred);
- voluntary public testimony claims.

The public projection must never contain attacker id, victim id, downed status,
private observations, or any evaluator truth. A attacked/downed role is not
published as such.

### 3.5 Downed role handling

If the downed victim is Merlin or the Assassin, the research finale records
`role_unavailable` and good wins. This is separate from actual engine
elimination. Actual elimination of Merlin or the Assassin has the same
`role_unavailable` research result.

## 4. Testimony and interactive finale

After good reaches 3 mission credits, if Merlin and the Assassin are available
(not actually eliminated and not overlay-downed), run two public testimony
rounds before target selection. This is an abstract research analogue; there is
no 3D, timer, network or live action system.

### 4.1 Testimony

- Every available seat may emit at most one public claim per round.
- A claim is `accuse(target)` or `defend(target)`.
- Claims are generated only from that seat's own observation, role knowledge
  and public history. No seat receives the evaluator role map.
- Evil seats may use their own ally knowledge.
- Merlin may use their own evil knowledge only outside `merlin_conceal`.
- Ordinary good seats use only their own private observation, public
  failed-mission evidence, or a bounded bluff.
- Public suspicion is computed only from public claims:
  `score = accusationsMade + 0.5 * accusationsReceived - 0.25 * defensesMade`,
  clamped at 0.
- Tie-breaks use the seeded RNG; never seat id.

### 4.2 Frozen policies

| Policy | Testimony | Target selection |
| --- | --- | --- |
| `binary_random` | none | uniform over available good seats |
| `interactive_heuristic` | two rounds | available good seat with highest public suspicion |
| `merlin_conceal` | two rounds; Merlin uses no role knowledge and behaves like an ordinary good seat | highest public suspicion |
| `ordinary_good_bluff` | two rounds; non-Merlin good seats may make a false/ordinary accusation | highest public suspicion |

`interactive_heuristic` is the one-variable treatment. `merlin_conceal` and
`ordinary_good_bluff` each change exactly one testimony behaviour relative to
it. Policies never see the true Merlin/Assassin ids or the evaluator role map.

### 4.3 Action budget and terminal outcomes

- Two testimony rounds + one target selection = 3 actions.
- Default action budget: 3. Hard cap: 4.
- If the required actions exceed the budget → `finale_timeout` / good.
- If no legal good target exists → `finale_timeout` / good.
- Hit Merlin → evil.
- Wrong target → good.
- Merlin or Assassin dead/downed → `role_unavailable` / good.
- Match did not reach 3 good credits → no research finale; the actual engine
  result stands.

## 5. Harness and data

- Use `scripts/balance-sim.mjs` / `simulateMatch` and the actual room store.
- Policies only see their own `RoomSnapshot`.
- Add only evaluator-only fields to match rows:
  - `assassination: { actor, target, targetRole, hit } | null`;
  - `eliminatedAtRound: Record<seatId, round>`.
  These do not change live behaviour.
- New pure research module: `research/finale-model.mjs`.
- New runner: `scripts/finale-study.mjs`.
- New tests: `tests/finale-model.test.mjs`.
- Reuse actual matches across all four policy variants; do not run redundant
  matches.
- Seeds: `200001..`, disjoint from the prior held-out `100001..100500`.
- Pilot: 100 seeds per config/mix. Scale selected configs to 500 seeds if the
  projected runtime fits the frozen budget of 600,000 ms.
- Output artifacts outside the repository:
  `/home/mysti/shared-ma-delivery-20261208/avalon-finale/results/`
  (`finale-study.json`, `summary.md`, `replays/*.json`, `method.md`).
- Keep raw result files out of git. Commit only the research spec, model,
  runner, tests and the minimal evaluator-only row fields.

## 6. Analysis plan

Per config and policy:

- actual conditional finale hit rate (denominator = matches reaching a resolved
  finale; role-unavailable and timeout reported separately);
- good/evil wins by terminal path;
- mission success rate;
- Assassin/Merlin survival by round;
- suspicion accuracy and false accusations (evaluator truth for reporting only);
- 3-departed/1-returning by mix and first-mission composition;
- observed/unobserved events, distractions, downed roles and observation
  classes;
- testimony contradictions: mutual accusations, retaliations, self-accusations,
  duplicate claims;
- meaningful active actions, waits, eliminated-spectator steps and attempted
  spectator actions;
- legal completion, invalid/stuck/timeout counts and deadlocks;
- representative full-match replays with public projections only.

Uncertainty:

- Wilson intervals for single proportions;
- seed-cluster bootstrap over seeds (all four mixes of a seed move together);
- paired policy comparisons by mix and seed;
- stratification by initial leader side and first-mission composition.

No fabricated human-fun or human-win claim. Scripted policies only.

## 7. Checks and stop rules

- `pnpm lint`
- `pnpm build`
- `node --test tests/*.test.mjs`
- `git diff --check`
- Local commit allowed after checks. No push, no Ready/merge/deploy.
- Final review status is `REVIEW_PENDING`.

## 8. Amendments

### Amendment 1 — distraction flag (2026-12-08)

The human contract’s “perception and distraction” wording is implemented as an
abstract `distraction` flag in the hidden event:

- `pDistraction = 0.40` conditional on an ambush;
- the public learns only that a distraction occurred, never who caused it;
- the flag shifts observation toward ambiguous/unseen (frozen distribution in
  §3.2);
- the evaluator truth records the flag, and the public return summary includes
  it;
- attacker and victim ids remain evaluator-only;
- one test covers the public flag, the observation shift and the absence of
  attacker/victim ids.

No live action system, UI, network or engine rule is added.

### Amendment 2 — evaluator-only elimination rounds (2026-12-08)

`simulateMatch` now also returns `eliminatedAtRound` (evaluator-only) so the
Assassin/Merlin survival-by-round metric is correct under the elimination
regime. The main study uses temporary classic, where the map is empty; the
field is still tested with an elimination fixture. No live behaviour changes.
