# 0003 — Lady of the Lake inspection is holder-private

Status: accepted (#6 merged; #5 closed)

## Context

With the Lake enabled, the human could see an inspection panel even
when an AI seat held the Lake, while the AI holder had no acting path.
Private allegiance results also risked leaking through public history,
chat or other seats' prompts (#5).

## Decision

- `inspectPlayer()` requires `actorId` to be the current lake holder
  and the target to be legal; otherwise it throws a typed `RulesError`
  and changes no state (`src/engine/lake.ts`) (#6).
- The inspected allegiance is stored only in the holder's own trust
  row and the holder's own `privateFacts` entry, so later proposals,
  votes and prompts for that seat can use it (#6).
- The public history records only holder and target for a Lake action;
  it never contains the allegiance (`src/engine/lake.ts`).

## Consequences

- An AI holder inspects through its own seat context; non-holders learn
  nothing from the UI, public log or their own prompts (#5, #6).
- Regressions are pinned in `tests/lake-holder.test.mjs`,
  `tests/lake-ai-knowledge.test.mjs` and `tests/lake-endgame.test.mjs`.
- Provider-level isolation of any bundled prompt is not claimed by
  this decision; current prompts are seat-scoped under decision 0001.
