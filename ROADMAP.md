# ROADMAP — Avalon AI

The only index of ongoing work. One row per topic: what is true now in
one sentence, the one open issue, the open PRs, and the next step.
GitHub wins if this file disagrees.

| Done | Topic | What is true now | Open issue | Open PR | Next step |
|---|---|---|---|---|---|
| [x] | Independent AI seats (P0) | Each AI call gets only its own seat context and a frozen public snapshot; merged in #8. | #7 | — | Prove a real live-provider match; so far only mock/engine evidence exists (#8). |
| [x] | Lady of the Lake holder privacy | Only the holder inspects, and only the holder's trust row and private facts learn the result; merged in #6, issue #5 closed. | — | — | None. Regressions live in `tests/lake-holder.test.mjs` and `tests/lake-ai-knowledge.test.mjs`. |
| [x] | Assassination after third success | The code enters the assassination phase when an Assassin is alive instead of ending Good immediately (#4 merged; `src/engine/gameLoop.ts`). GitHub still shows #3 open. | #3 | #2 | Human: close #3 as done by #4, and close draft #2 as superseded by #4. |
| [ ] | Playable prototype, human vs AI | Mechanism first, then fun, is the current direction; a complete mock match exists but live play and fun are unproven (#7, #8). | #7 | — | Human decides the next playable step in #7. |
| [x] | Experimental variant and multiplayer | Not adopted: draft #9 (7/10/12 variant, 30-second finale, two-browser match) closed unmerged 2026-12-24, branch kept. | #7 | — | None. |
| [ ] | Visual direction | The shipped UI follows [docs/DESIGN.md](docs/DESIGN.md); no new 2D/2.5D direction has been chosen (#7). | #7 | — | Human Triage: choose the visual direction before any scene implementation (#7). |
| [ ] | TS6133 build-fix draft | Draft PR #1 (2026-11-02) fixes unused-variable build errors and adds a vitest suite that is not in the current tree; later merged PRs report passing builds (#8). | — | #1 | Verify `pnpm build` at HEAD, then the Human closes #1 as superseded if the build passes. |
| [x] | Documents and clean-up | A small document set, fewer comments and safer code; the game rules are unchanged (#13 merged 2026-12-24). | — | — | None. |
| [ ] | CI | No check ran on a change before. Build and tests now run; `pnpm lint` still has 4 errors (setState inside an effect) and is not part of it. | — | #CI | Human merges; then fix the 4 lint errors. |
