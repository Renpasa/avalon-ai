# 0002 — Per-action provenance, never relabelled

Status: accepted (#8 merged)

## Context

A match can contain live Gemini actions, deterministic mock actions and
heuristic fallbacks in the same game. A single end-of-match label would
hide which actions the model actually produced (#8).

## Decision

-- Provenance is recorded per action as `live`, `mock` or
  `fallback` (`src/engine/provenance.ts`, `src/components/GameBoard.tsx`).
- A match summary is `live`, `mock` or `fallback` only when every
  recorded action had that origin; any mixture stays `mixed`.
- A later live success never erases or relabels an earlier fallback.
- The UI shows the summary (`LIVE` / `MOCK` / `FALLBACK` / `MIXED`) via
  `modeLabel()` in `src/engine/provenance.ts` (#8).

## Consequences

- Players and reviewers can see when evidence came from mock mode
  instead of a live provider.
- Known cosmetic gap at merge time: the no-key UI could briefly show
  configured `LIVE` before the first failed request becomes
  `FALLBACK` (#8). This does not relabel a past fallback as live.
