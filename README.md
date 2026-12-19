# Avalon AI

A browser game of Avalon (The Resistance: Avalon) with Gemini-powered AI seats. One person plays against 4–9 AI players that propose teams, vote, play mission cards, use the Lady of the Lake, and attempt the final assassination.

Live demo: https://avalon-ai-two.vercel.app

## What it does

- Runs the full Avalon phase loop: team proposal, voting, missions, Lady of the Lake, assassination, and win/loss resolution.
- Runs each AI seat through a **seat-scoped context**. The prompt contains only that seat's role, legal night vision, private facts, trust row, compact memory, persona, and a frozen public snapshot. Other seats' hidden data never enters the payload.
- Treats the TypeScript rules engine as the final authority. Illegal actions return `RulesError` codes instead of being silently coerced; Good seats cannot play fail cards.
- Supports three visible modes: live Gemini calls, deterministic mock mode with no network calls, and heuristic fallback when a model call fails. The provenance label stays `mixed` if a match used more than one mode.
- Keeps the Gemini API key in `sessionStorage`; it is sent to Google only for live model calls.

## Stack

React 19, TypeScript, Vite, Tailwind CSS 4, `@google/generative-ai`, `lucide-react`.

## Run locally

Prerequisites: Node.js 22+, pnpm.

```sh
pnpm install
pnpm dev
```

Open the local Vite URL. On the setup screen you can either:

- paste a Google Gemini API key and play with live model calls, or
- enable **Mock Mode** to play against deterministic AI without an API key or provider calls.

## Checks

```sh
pnpm lint
pnpm build
node --test tests/*.test.mjs
```

The test suite uses Node's built-in test runner. It loads the engine modules through Vite and covers seat-scoped context, simultaneous ballots, mission cards, Lady of the Lake, assassination, match identity, and fallback provenance (36 tests in 6 files).

## Project layout

- `src/engine/` — rules engine, seat context, prompts, LLM manager, Gemini transport, AI heuristics, provenance.
- `src/components/` — setup screen, role reveal, game board, voting/mission/lake/assassination panels, chat and logs.
- `src/types/` — game state and Avalon role types.
- `tests/` — engine and context regression tests.

Default live model: `gemini-2.5-flash` in `src/engine/transport.ts`.

## Limits

- The game runs entirely in the browser; there is no multiplayer server or persisted match history.
- The API key is entered by the player and kept only for the browser session. Do not use a production key in a shared browser.
- AI behavior still depends on the model. The engine blocks illegal moves, but it does not verify the quality of the AI's reasoning.
- No `LICENSE` file is present in this repository; add one before reusing the code outside personal/portfolio use.
