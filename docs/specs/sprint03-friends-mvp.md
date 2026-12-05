---
status: APPROVED_FOR_IMPLEMENTATION
owner: Human / Shared MA Web Main
module: Avalon friends-party MVP
created: 2026-12-05
updated: 2026-12-05
supersedes: AE Goal 202 comment 7439246757 (Avalon portion)
tickets: .hermes/tasks/ (compile approved table below before Worker start)
---

# Avalon — Friends at the Round Table / Sprint 03

Authority: Human correction in [Goal #202](https://github.com/Renpasa/ag-environment-config/issues/202#issuecomment-7439705521); WDev v1.24, AE master playbook blob abbd4f31815708ffb35519047dbc27ab3653470c; shared [North Star](https://docs.google.com/document/d/1EIwXGV4FgiEvr4bF9lfOYb-veGGrbj0HTInHNfJJQJY/edit). Human approved this Sprint03 scope on 2026-12-05; finite execution grant recorded in AE Goal #202. No Ready/Merge, public deployment or live inference authorized. Preserve Sprint02 exact b362e5f34b4fcdcae98cae77e65dd05384d8f012 and its verdict/evidence in PR #9; this document-only commit does not repair that candidate.

## 1. User problem and outcome

Friends want to play a social deduction party game together without needing a full group. AI fills missing seats as fictional medieval characters, not as the central user. First prove friends can play a complete ordinary Avalon match together; observe where waiting, dominance by talkative players and repetitive card resolution make it boring. Then test a separate, small, playable expedition variant. Do not optimize an imaginary game before experiencing its whole loop. Fun is a Human observation, not CI.

## 2. Current state
React/Vite/TS single-client game; #9 draft has independent per-seat mock contexts and structured claims; Main verdict #7438936929 found trust endpoint lock and public acknowledgement of private certainty. No shared authoritative room, real multi-human play or live game-provider proof. Reuse engine, UI and tests. Existing master 1c9f8a4e773ea0e78c5363e788da2377b022def0; existing #9 is the single integration candidate, revised contract approved by Human, subject to finite campaign gates. No unrelated refactor.

## 3. Proposed architecture delta
Minimal same-repository Node server, using built-in HTTP and an in-memory room store for local MVP (no cloud DB, new network service/provider, public bind or paid hosting). Reuse deterministic engine; the server is the only match-state/action authority. Client sends commands; polling versioned seat-specific snapshots is sufficient for round-based baseline, optional bounded faster polling for 2D expedition, no new framework. Separate room/player capability tokens; random unguessable tokens, join code alone cannot recover another seat. Server retains game secrets, hidden AI inputs and role/card data; client receives allowed projection only. Expiry/room capacity/poll rate bounded; no logs containing tokens or secret payloads. Start/reconnect within same process; process restart persistence not required, communicate room loss. Loopback multi-browser tests; trusted LAN only with already approved access, otherwise deployment/network is separate Human gate. Mock AI in same process, explicit label; no Gemini/paid calls. Server-side local-only authority is approved within this bounded contract; no public network or new service authority.

## 4. Screen & interaction contract (wireframes, not finished design)

| Screen | What user sees | Primary action | Required alternate state |
|---|---|---|---|
| AV-S1 Entry | Game title, Create room / Join code, display name, mode label | Create or join | Invalid/expired/full room, retry |
| AV-S2 Lobby | 5 numbered seats, real friend or AI, host, join code, ready | Copy code, ready, host starts | Friend leaves/rejoins, host departure safe |
| AV-S3 Private role | Own character, allowed knowledge, ready | Confirm | Other players cannot inspect |
| AV-S4 Council | 2D round table, phase, leader, public discussion, selected seats, past votes/results | Discuss, choose team, vote | Waiting, invalid action, reconnect |
| AV-S5 Mission | Assigned seats, own legal action, public pending indicator | Submit secret card | Not selected waits; no unpublished results |
| AV-S6 End | Winner, role reveal, timeline, reason, replay | Play again | Leave to lobby, fresh secret state |
| AV-X1 Expedition (variant) | Tiny original 2D encounter map, teammates, simple move/interact/attack controls and objective | Complete/escape/betray | Non-expedition seats remain in council |
| AV-X2 Return (variant) | Public outcome, returning participants, testimonies, next phase | Discuss / vote | Absent/injured participant still has meaningful council role |

Desktop first, readable labels, no 3D or visual overhaul. Existing dark medieval design retained. Arthur first leader proposal: host-independent random/designated first leader visible before discussion, thereafter rotation; this is a prototype rule, not canonical Avalon rule change. Host not privileged to see roles. Classic mode remains comparison/control, optional variant separate.

User journey:
Create room → friend joins from independent browser → fill empty seats with AI → start → private role → propose/discuss/vote → secret mission → repeat/Lake/assassination as applicable → reveal → replay. Classic rules before experimental mechanics.
Variant after baseline: select team → only those seats enter map → cooperate or betray → return with different accounts → council revises deductions. Observe actual friend play before claiming improvement. Local can prepare variant after mechanical baseline acceptance, but human subjective fun remains UNKNOWN until playtest.

## 5. Scope and non-goals
5-seat desktop, minimum two real-human-controlled seats and AI remainder, support additional human seats up to five. Core lobby/room/action isolation/replay, preserve relevant classic role rules, trust defect repair, basic local mock character personalities. One optional experimental encounter with movement, cooperation, attack/defense, escape/return, simple AI legal actions, bounded resolution. Proposed test rules: nonzero encounter risk with good-only team and higher risk with evil; evil may secretly sabotage/attack; injury/absence from next expedition (not permanent player elimination), remain able to discuss/vote; if insufficient eligible seats, restore injury at next round boundary to avoid deadlock; classic win thresholds untouched in baseline. Treat all these as experimental, not final balance. 3-out/1-return scene may be tested with temporary absence and public outcome; no claim that injury, death or probabilities are balanced. No commercial multiplayer service, real account system, public deployment, matchmaking, 3D, asset pipeline, advanced free-text LLM reasoning, external voice chat, mobile, network security exception or new paid services. Full elimination and permanent casualties deferred to observed play.

## 6. Interfaces / data contracts
Room {id, joinCode, revision, phase, seats, hostSeat, mode}; Seat {id, name, kind, ready, connected}; private server state includes tokens, secrets, player facts/beliefs and pending submissions, never serialized wholesale. Commands {room, seat capability, expected revision or phase id, actionId, type, payload}; reject actor mismatch, wrong phase, illegal target, duplicates, stale round, full/expired room; idempotent retry. Snapshot {revision, public state, own allowed view, permitted actions}; unauthenticated room join cannot get existing seat private view. Simultaneous secret submissions collected before publication, no timing/content oracle. Replay new match id and secrets. Proposed minimal REST surface create/join/ready/start/snapshot/action/rejoin/replay/leave, exact names can follow repo conventions. For variant, server owns positions/tick/encounter state and legal target/actions; only in-mission seats see allowed encounter events, public result limited to permitted facts. Time/range/cooldown bounded; AI same legal action model; no secret team inference from mandatory event. No hidden truth revealed through public log, errors or automatic mock dialogue.

## 7–8. Acceptance criteria and verification matrix (freeze before Worker)
| ID | Observable pass | Proof / falsifier |
|---|---|---|
| AC-A01 | Existing classic rules and #9 trust correction: legal roles/visibility, 5-seat team size, majority/tie, five rejections, good-only success, secret ballots, endgame/Lake/assassination as applicable; facts immutable only if authorized, beliefs revisable; repeated claims cannot create immutable certainty; public acknowledgements do not expose secrets | Existing tests + RED regression repeated accusation then defense; counterfactual same allowed/public state and different hidden facts/cards; invalid/stale commands; named deterministic node tests, lint/build |
| AC-A02 | Two independent real browser clients join same room, names/seats visible, AI fills remaining seats; only host starts when ready; invalid code/full/duplicate seat handled | Actual localhost browser two contexts, network/API trace; wrong token cannot recover seat or start |
| AC-A03 | Server-authoritative synchronization; clients agree on public revision/phase; roles and unpublished actions only visible to authorized seat; forged/wrong/stale/duplicate commands fail safely; replay/reconnect never impersonates another seat | Automated API/negative tests, compare exact responses for different private roles, concurrent vote/card and reconnect; no secrets in unauthorized payloads; real browser |
| AC-A04 | Complete classic friends match from lobby to winner, including human proposal/vote/mission when relevant, AI as separate fictional seats, waiting status, public log and fresh replay; disconnect/rejoin resolves or clearly parks | Two real independent browser contexts operated by testers/automation, full uncut journey plus failure cases; two contrasting seeds (good/evil) and role branch tests; actual humans not proven by scripted browser |
| AC-A05 | Baseline playability recorded: phase duration/wait time, human actions and opportunities, confusion/dead ends, actual AI mode; no fabricated fun rating | Same-scenario observation sheet; independent reviewer tests two clients; real friend playtest separately records subjective feedback or UNKNOWN |
| AC-A06 | Variant: Arthur first-team assignment, selected seats leave council into one simple 2D map, nonselected cannot see secret events; cooperation/encounter, evil betrayal allowed, legal good defense/attack and simple AI actions; both possible encounter/no encounter | Controlled real multi-browser runs including all-good encounter and evil encounter/nonencounter, server action validation, no leak/oracle, range/cooldown rules |
| AC-A07 | Variant ends and returns to council, public return outcomes influence actual discussion, injury/absence cannot permanently lock match or remove friend participation; 3-out/1-return test with continued agency, no irreversible snowball assumed balanced | Deterministic scenarios plus two actual browser journeys, classic unchanged; compare baseline vs variant times and behaviors, record failures |
| AC-A08 | Human-ready integrated candidate: exact head, CI/lint/build, independent different-family review of secret boundaries, actual reviewer-accessible evidence, Portal with same-state before/after, 3–5 steps, short video + uncut; mock and local-only explicit | Reviewer exact-head rerun/challenge A01/A03/A06, actual rendered paths; unresolved critical defects block promotion. Human fun/live provider/production not claimed |

Automatable negative cases freeze exact filenames/commands in candidate before corresponding Worker (Parent may author); observations remain UNKNOWN until observed. Existing checks: pnpm lint/build, node --test tests/*.mjs, existing issue3 game-loop suite; new server test commands documented before coding. No changing frozen AC/check without approval.

## 9. Compatibility
Preserve #9 previous commit/evidence; new docs-only head invalidates any old exact-head approval, previous defect remains. Keep classic mode as default comparison, no change to existing core win rules. Existing mock/no-key single-client path may remain as practice mode, not multiplayer proof. New room protocol local-only, no migration. Document how to start both client/server and known limitations; after acceptance update README architecture, not before.

## 10. Risk / Human gates
G0 Human approved this spec + finite Go route + server/local test architecture; refer Goal #202 approval receipt. G1 internal mechanical A01-A05 gate before variant, no routine Human relay. G2 playtest: Human/actual friends decide fun and balance; can prepare/run bounded variant after internal baseline, mark human feedback UNKNOWN if unavailable. G3 exact-head independent review and Human Ready/Merge; public hosting/live provider separate. If risk requires executed different-family review and unavailable, park REVIEW_PENDING. Stop affected lane for architecture conflicts, secret/privacy defect, exhausted repair/route/quota/time, or actual completed AC; no unapproved fallback. No paid services or credentials.

## 11. Approved ordered ticket form
G0 approved; Parent compiles exact tests and canonical ticket files before marking eligible tickets READY under the approved scope. One integration PR #9, no new per-ticket PR. Parent compiles .hermes/tasks/<id>.md with exact checks/ownership before dispatch; no duplicate full ticket text in issue. Use existing wdev-route, implement-spec, test-first and modern web guidance only when relevant (Parent resolves installed skill names).
| Ticket | Owns AC | Depends | Allowed seam | Completion |
|---|---|---|---|---|
| AV-01 Mechanism | A01 | G0 | existing engine/tests | [ ] negative case + rules pass |
| AV-02 Lobby | A02 | AV-01 | room server, lobby UI/tests | [ ] 2 clients + AI fill |
| AV-03 Authority | A03 | AV-02 | room protocol/projection/action tests | [ ] no secret leak + concurrent action proof |
| AV-04 Classic journey | A04,A05 | AV-03 | council/game UI + mock orchestration/tests | [ ] complete match/replay + measured friction |
| AV-05 Encounter | A06 | AV-04 internal gate | isolated variant scene/server action seam | [ ] map, cooperation/betrayal, isolation |
| AV-06 Return | A07 | AV-05 | variant result/injury/council integration | [ ] 3-out/1-return, no deadlock |
| AV-07 Evidence | A08 | eligible prior tickets | tests/docs/report, existing Portal | [ ] independent review + actual video + handback |

Allowed repo code under existing src/tests plus smallest server module and run scripts; forbidden AE runtime, CI/security config, credentials, public network, new dependencies without justified approved scope, unrelated source and default branch. One writer per tree, Worker-first, no nested dispatch; see campaign cap on Goal #202. Each AC exactly one owning ticket. Parent runs bounded light checks and integrated review at final HEAD. No artificial waiting between routine stages.

## 12. Closeout
Record before/after, exact heads, completed/attempted/parked AC, actual real clients vs automation, player observation (not invented), route receipts, time, token/allowance units, review/repair, no PAYG, reason stop. Local-only prototype is not public deployment. Preserve all prior evidence, one Portal report and one coherent Draft. Human-only Ready/Merge.