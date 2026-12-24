# 0004 — Assassination runs before a Good victory

Status: accepted (#4 merged; #3 fix)

## Context

`executeMission()` ended the game as a Good win as soon as Good
reached three successful missions. With a living Assassin, the final
Merlin-identification challenge never happened and the existing
assassination branch was unreachable on that path (#3).

## Decision

- Good's third successful mission falls through to the existing round
  resolution: if an Assassin is alive, the game enters the
  `assassination` phase with no winner yet; with no Assassin, Good
  wins immediately (`src/engine/gameLoop.ts`) (#4).
- Evil's third failed mission still ends the game immediately, and the
  five-rejected-proposals rule is unchanged (#3, #4).
- `resolveAssassination()` decides the winner: hitting Merlin gives
  Evil the win, any other legal target gives Good the win (#3, #4).

## Consequences

- The frozen Issue #3 regression
  (`src/engine/__tests__/issue3-game-loop.test.cjs`) pins RED on the
  old base and GREEN after this change; its browser contract stays in
  place as evidence (`src/engine/__tests__/issue3-browser-acceptance.md`).
- Draft PR #2 proposed the same fix with extra UI changes. PR #4
  merged only the minimal engine delta and reused #2's necessary part,
  so #2 is superseded as an implementation (#4).
- Issue #3 is still shown open on GitHub; closing it is a Human action
  tracked in [ROADMAP.md](../../ROADMAP.md).
