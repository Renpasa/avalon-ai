# Avalon AI

[![React](https://img.shields.io/badge/React-19-61dafb?logo=react&logoColor=black)](https://react.dev/)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646cff?logo=vite&logoColor=white)
[![Live demo](https://img.shields.io/badge/demo-live-brightgreen)](https://avalon-ai-two.vercel.app)

A browser game of Avalon (*The Resistance: Avalon*) with Gemini-powered AI seats. One person plays against 4–9 AI players that propose teams, vote, play mission cards, use the Lady of the Lake, and attempt the final assassination.

**Live demo:** https://avalon-ai-two.vercel.app

## Table of Contents

- [Overview](#overview)
- [Features](#features)
- [Architecture](#architecture)
- [Game Modes and Provenance](#game-modes-and-provenance)
- [Tech Stack](#tech-stack)
- [Run Locally](#run-locally)
- [Available Commands](#available-commands)
- [Testing](#testing)
- [Project Structure](#project-structure)
- [Security and Privacy](#security-and-privacy)
- [Limits and License](#limits-and-license)

## Overview

The project separates game rules from model calls. A deterministic TypeScript rules engine owns every legal action, while an AI layer builds a seat-scoped context and asks Gemini—or a deterministic mock/heuristic player—for a decision. Illegal choices are rejected with typed `RulesError` codes instead of being silently coerced.

## Features

- Full Avalon phase loop: setup, team proposal, voting, missions, Lady of the Lake, assassination, and win/loss resolution.
- One human player against 4–9 AI-controlled seats.
- Seat-scoped prompts: each AI sees only its own role, legal night vision, private facts, trust row, compact memory, persona, and a frozen public snapshot.
- Simultaneous ballot handling and engine validation for proposals, votes, missions, and assassination actions.
- Three visible modes: live Gemini calls, deterministic mock mode without network calls, and heuristic fallback when a live model call fails.
- Provenance labels that keep live, mock, and mixed play visibly distinct.
- Setup screen, role reveal, game board, voting/mission/lake/assassination panels, chat, and logs.

## Architecture

```mermaid
flowchart TD
    UI["React UI<br/>setup, role reveal, board, panels"] --> Loop["Game loop<br/>src/engine/gameLoop.ts"]
    Loop --> Rules["TypeScript rules engine<br/>setup, ballot, lake, errors"]
    Loop --> Ctx["Seat-scoped context builder<br/>src/engine/context.ts"]
    Ctx --> Persona["Persona + compact memory"]
    Ctx --> LLM["LLM manager / AI players"]
    LLM -->|Live mode| Gemini["Gemini API"]
    LLM -->|Mock mode| Mock["Deterministic mock"]
    LLM -->|Call fails| Heuristic["Heuristic fallback"]
    Rules --> Loop
    Loop --> UI
```

Key design points:

- `src/engine/` contains the rules engine, context construction, AI heuristics, transport, and provenance tracking.
- `src/components/` contains the setup screen, role reveal, game board, voting/mission/lake/assassination panels, chat, and logs.
- `src/types/` defines game state and Avalon role types.
- `tests/` contains engine and context regression tests.

## Game Modes and Provenance

| Mode | Network calls | Behavior |
| --- | --- | --- |
| Live | Gemini API | AI seats request decisions from the configured Gemini model |
| Mock | None | Deterministic AI seats for local development or offline play |
| Fallback | Live call attempted, then fallback | Heuristic response if a model call fails |

The engine blocks illegal moves in every mode. Provenance stays `mixed` when a match used more than one mode.

## Tech Stack

| Layer | Tools |
| --- | --- |
| Frontend | React 19, TypeScript, Vite, Tailwind CSS 4, `lucide-react` |
| AI | `@google/generative-ai`; default live model `gemini-2.5-flash` in `src/engine/transport.ts` |
| Testing | Node.js built-in test runner with Vite-loaded engine modules |
| Tooling | ESLint, pnpm, Vercel |

## Run Locally

Prerequisites: Node.js 22 or newer and pnpm.

```sh
git clone https://github.com/Renpasa/avalon-ai.git
cd avalon-ai
pnpm install
pnpm dev
```

Open the Vite URL shown in the terminal. On the setup screen you can either:

- enter a Google Gemini API key to play with live model calls, or
- enable **Mock Mode** to play against deterministic AI without an API key or provider calls.

## Available Commands

```sh
pnpm dev       # Start the Vite development server
pnpm build     # Type-check and build the production bundle
pnpm lint      # Run ESLint
pnpm preview   # Preview the production build locally
node --test tests/*.test.mjs   # Run the engine and context test suite
```

## Testing

The test suite uses Node's built-in test runner and covers:

- seat-scoped context and secret-action isolation
- simultaneous ballots, voting, and mission resolution
- Lady of the Lake knowledge and endgame behavior
- match identity and player setup
- mock/live distinction and fallback provenance

Current local check: **6 test files, 36 tests passing**.

## Project Structure

```text
avalon-ai/
├── public/assets/           # Background and role artwork
├── src/
│   ├── components/          # Setup, role reveal, board, voting, mission, lake, assassination, chat
│   ├── engine/              # Rules engine, seat context, prompts, LLM manager, fallback, provenance
│   ├── types/               # Avalon role and game-state types
│   ├── App.tsx
│   └── main.tsx
├── tests/                   # Node test runner regression suite
├── index.html
└── package.json
```

## Security and Privacy

- The game runs entirely in the browser; there is no multiplayer server or persisted match history.
- The Gemini API key is entered by the player and kept in `sessionStorage`; it is sent to Google only for live model calls.
- Do not use a production API key in a shared browser profile.
- Each AI request is built from a seat-scoped context so hidden role and night-action data from other seats is not included in the payload.

## Project documents

This README is the human visitor front page. Working details live in:

- [AGENTS.md](AGENTS.md) — agent map and commands
- [docs/PRODUCT.md](docs/PRODUCT.md) — product goal and scope
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — code organisation and state
- [docs/DESIGN.md](docs/DESIGN.md) — visual rules used by the current UI
- [docs/SECURITY.md](docs/SECURITY.md) — hidden-information and API-key rules
- [ROADMAP.md](ROADMAP.md) — current work index

## Limits and License

- AI behavior depends on the model. The rules engine blocks illegal moves, but it does not verify the quality of the AI's reasoning.
- This repository is licensed under the MIT License. See `LICENSE` for the full text.
