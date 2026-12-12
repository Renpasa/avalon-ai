# Avalon Sprint 03 sandbox rulebook — revised 2026-12-06

**Authority:** Human Product Revision, AE Goal #202 comment `7444506582`; revised spec `docs/specs/sprint03-friends-mvp.md` @ `0126dd8`; WDev v1.24.
**Scope:** local mock-only 2D expedition variant; classic mode unchanged. This is a testable sandbox interpretation, not a claim of final balance or fun.

## Rule table

| Rule | Frozen sandbox behavior | Evidence / boundary |
|---|---|---|
| Mode | Classic rooms never enter the expedition. Expedition rooms enter the map only after an approved team vote. | `sprint03-expedition.test.mjs` classic path |
| Board | 7×5 orthogonal grid; team spawns on the left; objective at `(6,2)`; 20-turn limit; HP 3; AP 3 per turn; attack cooldown 1 turn. | server tests + real browser |
| First leader | Existing room/engine leader; visible before discussion. No new host role visibility. | room tests |
| Team entry | Only the approved team receives the map; non-team seats see council waiting only. No map, HP, AP, coordinates, events or private facts in their snapshot. | project tests + browser |
| Ambush | Deterministic: if the approved team contains at least one evil seat, a guardian ambush exists at `(4,2)`; if the team is all-good, there is **no guardian and no forced combat**. | pure paired tests + real run |
| Ambush clue | Witnessing the ambush/guardian implies an evil participant is present. This is an intentional clue to the team, not a defect. It must not reveal which seat is evil, and no private encounter fact is automatically published to council. | privacy projection tests |
| Guardian | If present, HP 3; attacks the nearest living team member within Manhattan distance 2 for 1 damage at end of turn; adjacent interact staggers it. If absent, all guardian actions are no-ops and cannot be targeted. | paired tests |
| Sabotage | Evil seat at the objective may sabotage; expedition fails without a fake classic fail card. | pure test |
| Teammate attack | Evil may attack any adjacent living teammate. Good may attack an adjacent teammate **only if that target has a witnessed hostile attack event** (retaliation). Good cannot preemptively attack based on hidden side. No target-side oracle. | retaliation tests |
| Retaliation evidence | `hostileSeatIds` is derived only from visible `attack` events targeting a teammate. It names behavior, not alignment; a good retaliator also becomes a witnessed hostile actor. | projection tests |
| Objective | A team member standing on the objective may interact for success; evil may sabotage instead. | pure test |
| Failure | All team members down, guardian/hazard, sabotage, or timeout ends the expedition in fail. | pure tests |
| Return | Public result: outcome, turn count, injured seat names, neutral "private events are not public proof" note. No attacker/betrayer identity, events, side or reason. | return tests |
| Injury | Downed seats miss the next expedition only; they keep council chat/claim/vote agency. At the next expedition boundary, restore the smallest injured seat ids until the required team size is legal. No permanent elimination. | return tests |
| 3-out/1-return | Three down/one return scenario must restore eligibility, keep council agency, and allow the next expedition to start. | return tests |
| Victory | Variant result resolves through the engine's public mission event/round resolver; classic win thresholds unchanged. | return tests |

## Paired scenario matrix (must be reproducible)

| Group | Team composition | Expected |
|---|---|---|
| P1 | all-good, same seed | no ambush, no guardian, objective/return playable |
| P2 | same seats, one evil | ambush exists, guardian present |
| P3 | P1/P2 with swapped seat roles | ambush follows evil presence, not seat id |
| P4 | evil attacks a good teammate | attack visible to team; hostile behavior recorded |
| P5 | good adjacent to hostile evil | retaliation legal |
| P6 | good adjacent to non-hostile teammate (good or evil) | preemptive teammate attack rejected |
| P7 | evil sabotage at objective | fail, no fake classic fail card |
| P8 | guardian downs a seat | injury, return, council agency |
| P9 | 3 out / 1 return | eligibility restored, no deadlock |
| P10 | leader/seat swap | same rules, no hidden alignment leak |

## Fairness / deduction risks to report

- A guaranteed ambush reveals "at least one evil is on this team" to the team. If that clue collapses deduction or creates a runaway council advantage, report it; do not silently change the rule.
- Good retaliation is behavior-based, so a good seat that retaliates can itself become a witnessed hostile actor; this may create a retaliation chain. Report whether this is confusing or snowballs.
- A no-ambush all-good expedition is intentionally low-combat; report whether it is too easy or makes the variant feel pointless.
- No statistical balance, optimality, or fun claim. Report denominators, outcomes, deadlocks and observed choices separately from simulations.
