# ARCHITECTURE — Avalon AI

## Shape

Browser-only React app. There is no game server and no persisted match
history on the current product code (README). All game state lives in the
page; the only storage writes are the API key and mock flag in
`sessionStorage` (`src/components/ApiKeyInput.tsx`).

```text
src/main.tsx -> src/App.tsx (setup | reveal | game phases)
  setup:    SetupScreen -> engine/setup.ts assignRoles()
  reveal:   RoleReveal (human's own role and legal night vision only)
  game:     GameBoard orchestrates turns and panels
Gemini (live) / deterministic mock / heuristic fallback
  -> engine/LlmManager.ts requestSeat() -> engine/llm.ts buildSeatPrompt()
  -> transport returns text -> GameBoard applies an engine transition
engine transitions -> new GameState -> React state -> panels/log
```

## Entry points

| File | Role |
|---|---|
| `src/main.tsx` | Creates the React root, imports `index.css`. |
| `src/App.tsx` | Top-level `setup`/`reveal`/`game` phases; owns `players` and `config`; renders `ApiKeyInput` during setup. |
| `src/components/SetupScreen.tsx` | Player count, special roles, Lake toggle, human seat. |
| `src/components/GameBoard.tsx` | Turn loop: proposal, votes, mission, Lake, assassination; records per-action provenance. |
| `vite.config.ts` | React + Tailwind plugins; dev server port 5175, strict port. |

## Rules engine (`src/engine/`)

| File | Owns |
|---|---|
| `setup.ts` | Role pools per seat count, shuffle, `assignRoles()`, night visibility (`calculateVisibility()`). |
| `gameLoop.ts` | State creation and pure transitions: `proposeTeam`, `submitVotes`, `executeMission`, `resolveRound`, `resolveAssassination`; win checks; match identity and canonical seat keys. |
| `ballot.ts` | Simultaneous secret ballots and mission cards. Nothing is published until every seat has submitted; `closeBallot`/`closeMissionRound` validate the frozen round. |
| `lake.ts` | Lady of the Lake trigger rounds and `inspectPlayer()` (holder-only private inspection). |
| `ai.ts` | Heuristic fallback players (`aiProposeTeam`, `aiVote`, `aiPlayCard`, `aiAssassinate`) and the trust matrix. |
| `errors.ts` | Typed `RulesError` codes for illegal moves. |
| `persona.ts` | The frozen persona list assigned per seat. Persona changes voice/risk hints only, never visibility (`src/types/avalon.ts`). |

Engine transitions return a new `GameState`; they do not call the network.
`GameBoard` is the caller that pairs an AI outcome with a transition and,
on any failure, falls back to the heuristic player in `ai.ts`.

## AI seats, context and transport

- `context.ts` builds two views: `createPublicSnapshot()` (the public
  table view with every hidden field omitted) and `createSeatContext()`
  (one seat's authorised view: own role, legal night facts, private
  facts, own trust row, compact memory, persona, frozen snapshot).
- `llm.ts` turns a `SeatContext` into exactly one prompt
  (`buildSeatPrompt()`). `buildSinglePrompt()` routes through the same
  seat context for older tests.
- `LlmManager.ts` decides per action: mock when mock mode is on,
  otherwise a live transport call; the board records `fallback` when the
  call fails. `GoogleTransport` (`transport.ts`) calls Gemini
  (`gemini-2.5-flash` default) with JSON output; `SpyTransport` records
  exact payloads for tests with no network.
- `provenance.ts` summarises action modes. A match is `live`, `mock` or
  `fallback` only if every action had that origin; any mixture stays
  `mixed`.

## Where state lives

| State | Home |
|---|---|
| Roles, sides, night visibility per seat | `Player[]` from `assignRoles()` (`src/types/avalon.ts`), held in `App.tsx`/`GameBoard`. |
| Phase, round, teams, votes, mission tally, winner | `GameState` (`src/types/game.ts`), advanced by `gameLoop.ts` transitions. |
| Trust beliefs | `trustMatrix` inside `GameState`, updated by `ai.ts` and Lake facts. |
| Private facts (Lake results) | `privateFacts` keyed by seat inside `GameState`; only the holding seat's context includes them. |
| Public events | `gameHistory` (`GameActionEvent[]`); mission events carry aggregates only. |
| API key, mock flag | `sessionStorage` (`avalon_gemini_api_key`, `USE_MOCK_LLM`). |
| Match provenance | Mode history in `GameBoard`, summarised by `provenance.ts`. |

## Types (`src/types/`)

- `avalon.ts`: `Role`, `Side`, `Player`, `Persona`, `GameConfig`, team
  composition (5–10 seats) and Chinese/English role labels.
- `game.ts`: `GameState`, phases, public snapshot, `SeatContext`,
  `PrivateFact`, mission sizes and the two-fails rule for 7+ seats.

## Tests

- `tests/*.test.mjs`: Node built-in runner; each file loads engine modules
  through a Vite dev server in middleware mode. Coverage: independent
  seats, secret actions, Lake holder/knowledge/endgame, repair regressions.
- `src/engine/__tests__/issue3-game-loop.test.cjs`: frozen Issue #3
  regression, driven by the contract next to it.
- `src/engine/__tests__/issue3-browser-acceptance.md`: frozen T0 browser
  acceptance contract for #3. It is evidence read by path; keep it in
  place and do not edit it as ordinary docs.

## Decisions

- [0001 Independent seat-scoped AI](decisions/0001-independent-seat-scoped-ai.md)
- [0002 Per-action provenance, never relabelled](decisions/0002-per-action-provenance.md)
- [0003 Lake inspection is holder-private](decisions/0003-lake-holder-private-inspection.md)
- [0004 Assassination runs before a Good victory](decisions/0004-assassination-before-good-victory.md)
