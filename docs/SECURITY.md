# SECURITY — Avalon AI

## Hidden game information must not cross seats

- No AI request may contain another seat's role, side, legal night
  vision, private facts, trust row, memory or reasoning. Each request is
  built from one `SeatContext` plus one frozen public snapshot
  (`src/engine/context.ts`, `src/engine/llm.ts`) (#8).
- The public snapshot omits roles, sides, visibility, trust rows, private
  facts, unannounced votes and unpublished mission cards
  (`createPublicSnapshot()` in `src/engine/context.ts`).
- Legal night vision stays legal only: Merlin sees evil except Mordred;
  Percival sees Merlin and Morgana without labels; evil seats see each
  other except Oberon, who sees nobody (`calculateVisibility()` in
  `src/engine/setup.ts`).
- Simultaneous votes and mission cards stay secret until every seat has
  submitted; late or duplicate submissions are rejected
  (`src/engine/ballot.ts`).
- Public mission results are aggregates only. The player-facing log
  shows success/fail counts and the team, never which seat played which
  card (`formatPublicMissionLog()` in `src/engine/context.ts`) (#8).
- Boundary of this protection: the single browser holds the full
  `players` array (`src/App.tsx`). Seat scoping protects AI payloads and
  public/UI projections; it is not secrecy from the device owner.

## Lady of the Lake results are holder-private

- Only the current holder may inspect, and only a legal target. Other
  actors get a typed `RulesError` and no state change
  (`inspectPlayer()` in `src/engine/lake.ts`) (#5).
- The result is written only to the holder's trust row and the holder's
  `privateFacts` entry. The public history records holder and target
  only, never the allegiance (`src/engine/lake.ts`) (#5, #6).

## API key and provider calls

- The Gemini API key is entered by the player in the browser and kept in
  `sessionStorage` under `avalon_gemini_api_key`. It is sent to Google
  only for live model calls (`src/engine/transport.ts`, `src/engine/LlmManager.ts`) (README).
- The key input is masked by default and shows at most the first and
  last four characters (`src/components/ApiKeyInput.tsx`).
- Never commit a real API key, and do not use a production key in a
  shared browser profile (README).
- Mock mode makes no provider calls. Use mock mode or `SpyTransport`
  for tests and evidence; `SpyTransport` records the exact payload per
  seat without network access (`src/engine/transport.ts`).
- There is no game server and no persisted match history in the current
  product code (README). Draft PR #9 prototypes multiplayer rooms; it is
  not merged and adds no current security boundary (see [ROADMAP.md](../ROADMAP.md)).

## How to check

- Run the engine/context suite: `node --test tests/*.test.mjs`.
  It covers seat-scoped context, secret actions, ballots, Lake privacy
  and provenance (README; `tests/`).
- Before shipping prompt or ballot changes, assert with `SpyTransport`
  that no other seat's role, side or private fact appears in a payload
  (`src/engine/transport.ts`).
- Open question for the Human: Should anything besides the API key ever
  be persisted (for example match history), and if so, under what
  retention rule? Nothing is persisted today (README).
