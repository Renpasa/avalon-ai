# 0001 — Independent seat-scoped AI players

Status: accepted (#8 merged; #7 P0)

## Context

One model prompt once saw every seat's role, faction, night vision and
trust rows together, so a single simulated table could act with
knowledge no single player should have (#7). A shared or batch prompt
also risks leaking unannounced simultaneous decisions.

## Decision

- One AI invocation serves exactly one seat. Its payload is that seat's
  `SeatContext`: own role, legal night vision, private facts, own trust
  row, compact memory, persona, and one frozen public snapshot
  (`src/engine/context.ts`, `src/engine/llm.ts`).
- Simultaneous secret actions (votes, mission cards) are collected
  seat by seat and published only after every seat has submitted
  (`src/engine/ballot.ts`).
- One model/provider may serve all seats, but only through separate
  seat-scoped requests (#7, #8).
- Public mission output is aggregate-only; no seat-to-card mapping is
  exposed (`formatPublicMissionLog()` in `src/engine/context.ts`) (#8).

## Consequences

- Persona changes voice and risk hints only; it grants no role
  visibility or extra facts (`src/types/avalon.ts`).
- Tests can assert payload independence with `SpyTransport` and no
  network (`src/engine/transport.ts`).
- Live-provider play quality and fun remain unproven; mock evidence
  does not prove them (#8).
