# PRODUCT — Avalon AI

## North Star

One person plays a complete game of Avalon against AI seats that act as
independent players, not as one model performing the whole table (#7).

## Who uses it

- A single human player at a desktop browser (README). Setup allows
  5–10 seats, so the human faces 4–9 AI seats (README; `src/types/avalon.ts`).
- The public demo is linked from the README (README).

## What problem it solves

- Most AI-player demos let one model see every seat's hidden information,
  so the social-deduction game has no real information boundaries (#7).
- This project keeps a deterministic rules engine separate from model
  calls, and builds each AI decision from one seat's own context (README).

## What "done well" means

- A full match runs in the real UI: setup, role reveal, team proposal,
  voting, missions, Lady of the Lake, assassination, win/loss (README).
- Each AI seat sees only its own role, legal night vision, private facts,
  trust row, compact memory and persona, plus one frozen public snapshot (#8).
- Players can tell how each action was produced: live, mock, heuristic
  fallback, or mixed, and a later live success never relabels an earlier
  fallback (#8).
- Hidden information never leaks across seats, and the Lake result is
  visible only to the holder (#5, #8).
- The Human judges whether play is fun by actually playing, not by test
  counts (#7, latest comment 2026-12-05).

## What we will NOT do

- No mobile layout work unless the Human changes that decision (#7).
- No copied IP art. Visual references are for experience principles only;
  art must be original (#7).
- No automatic rewrite to full 3D. 2D-first/2.5D is the incremental
  proposal; full 3D stays optional and undecided (#7).
- No claim that mock-mode matches prove live Gemini play quality or fun.
  Both remain unproven (#8, #9).

## Current focus

- Mechanism first, then make the game fun: validate core rules and
  role-specific information, keep confirmed facts separate from revisable
  beliefs, and give the human a complete desktop match against independent
  AI seats (#7, comment 2026-12-05).
- Meaningful pre-decision discussion (accusation, defence, deception,
  response, memory) is part of that prototype direction (#7).
- A draft experimental prototype (7/10/12-player variant, 30-second
  finale, friends match in two browsers) exists in PR #9 and is waiting
  at the Human trial/merge gate. It is not merged product direction (#9).

## Open questions

Open question for the Human: Should the multiplayer friends-match
prototype in draft PR #9 become the product direction, or does the
product stay one human against AI seats?

Open question for the Human: Which visual direction should be chosen —
2D top-down/isometric council, 2.5D seated round table, or staying with
the current screen layout (#7)?
