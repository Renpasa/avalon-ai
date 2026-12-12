# Avalon Sprint 03 sandbox evidence — revised rules

**Branch:** `goal-202/avalon-p1-playable-prototype`
**Product head:** `405855f99dc9e7471f96f10108489dbd9bcf4a60`
**Spec:** `docs/specs/sprint03-friends-mvp.md` @ `0126dd8`
**Rulebook:** `.hermes/reports/avalon-sandbox-rulebook.md`
**Mode:** local mock-only room server `127.0.0.1:3101`; browser UI `127.0.0.1:5174`; no live provider, no PAYG.

## Automated checks

| Check | Result |
|---|---|
| `node --test tests/sprint03-sandbox-rules.test.mjs` | 8/8 pass |
| `node --test tests/sprint03-expedition.test.mjs tests/sprint03-return.test.mjs` | 18/18 pass |
| `node --test tests/*.mjs` | 100/100 pass |
| `pnpm lint` | 0 errors; one pre-existing `GameBoard.tsx` exhaustive-deps warning |
| `pnpm build` | pass |
| `git diff --check` | clean |

## Actual browser rooms

Both rooms were created through the local HTTP room API with five human seats. One Chromium tab was a real seat (`Guest1` / `EvilHost`); the other four seats were driven through the same local HTTP API so the browser could be recorded without background-tab frame drops. This is not a claim of five human players.

### A. All-good team — no ambush

- Room `71D9D7`; roles: seats 0 evil, 1 good, 2 good, 3 good, 4 evil; leader seat 3.
- Approved team: seats 1 and 2; both good.
- Browser host: seat 1 (`Guest1`), loyal servant.
- Browser UI showed `無埋伏：只有目標，沒有守衛或強制戰鬥`; no guardian cell, no guardian attack button.
- The host performed the first map move through the UI (`friends-expedition-move-right`); the remaining team actions were API-driven for a complete run.
- Result: **success**, 3 turns, no injuries; returned to `proposing` with goodWins 1.
- Evidence: `avalon-sandbox-no-ambush.png`, `avalon-sandbox-no-ambush-return.png`.

### B. Evil-present team — ambush, retaliation, injury, fail

- Room `8C72C1`; roles: seats 0 good, 1 good, 2 evil, 3 good, 4 evil; leader seat 1.
- Approved team: seat 0 (good browser host) and seat 2 (evil).
- Browser UI showed `埋伏：有守衛` and guardian HP 3/3.
- Evil seat 2 attacked good seat 0 through the API. The browser then showed `反擊 EvilGuest2（目擊敵對行為）`; the host clicked that retaliation through the UI. The server accepted it, reduced evil HP to 2, and marked both seats as witnessed hostile actors.
- The evil seat attacked again over two turns and downed the good host. The evil then moved to `(3,2)`, the guardian downed it, and the expedition ended in **fail**, 5 turns, injured seats `[0,2]`.
- Public return: outcome, turn count and injured names only; no attacker/betrayer identity, no private events, no ambush flag, no guardian details. Browser showed `Injured — council only` and the injured seats retained council chat/claim surfaces.
- Evidence: `avalon-sandbox-ambush.png`, `avalon-sandbox-retaliation-ready.png`, `avalon-sandbox-down.png`, `avalon-sandbox-ambush-return.png`, `avalon-ambush.mp4` (47.865s, 1440x900, H.264, actual UI recording).

## Paired observations

| Question | Observation |
|---|---|
| Does ambush follow evil presence, not seat id? | Yes: all-good team 1+2 had no guardian; evil-present team 0+2 had guardian. Different leaders (3 vs 1) and different seat mixes. |
| Can good preemptively attack? | No. Before the evil attack, no teammate attack button was exposed; only after the witnessed attack did the retaliation button appear. |
| Does the clue leak exact evil identity? | No exact identity. The team sees a guardian/ambush; the public council result contains only outcome/turns/injuries. The fact "an ambush occurred" is intentionally available to witnesses. |
| Does retaliation create an oracle? | No target-side alignment field is exposed. The legal target is derived from the visible teammate-attack event. The good retaliator also becomes a hostile actor. |
| Injury deadlock? | The host was down but retained council chat/claim; the automatic boundary restoration tests cover eligibility for the next expedition. No permanent elimination. |
| Is it too easy / too swingy? | Unknown and not claimed. The all-good run was low-combat and finished in 3 turns; the evil-present run produced a strong clue plus retaliation. A human playtest is still required before any balance/fun claim. |

## Limits / non-claims

- No human subjective fun or balance result; no optimality claim.
- Four of five seats per room were API-driven; the browser host was a real client and performed the first move and retaliation through the UI.
- No live AI/provider call, no public deployment, no production data, no merge/Ready.
- The deliberate "ambush implies evil present" clue may make deduction easier; this is reported as an intentional tradeoff, not silently rebalanced.

## Bounded Muse synthetic review

- Route `opencode-go/muse-spark-1.3-contributor`, session `ses_db80a3a28ffePHixBLJW4lIdpC`, cost 0; input 8,976 / output 233 / reasoning 1,331 / cache read 497. Synthetic prompt only; no source, repository data, secrets or private context disclosed.
- Muse risks noted: the deterministic guardian can act as an alignment oracle; evil has first-strike/positioning tempo; witness-gated retaliation may be hard to adjudicate publicly; the public return's anonymity can make injury framable; all-good expeditions can generate little information.
- Muse's bounded alternative (fixed-probability guardian even for all-good teams) conflicts with the binding Human condition and was **not** adopted. The Human rule remains deterministic ambush iff evil is present. The risks are recorded for the next Human rule decision; this revision does not silently change the rule.
