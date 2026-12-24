# AGENTS.md — Avalon AI

Browser game of Avalon with AI seats. One human plays against AI players.
Read this file first, then the one document your question needs.
For a human-facing overview, commands and demo link, see [README.md](README.md).

## Map: question -> file

| Question | File |
|---|---|
| What is this product, for whom, and what is out of scope? | [docs/PRODUCT.md](docs/PRODUCT.md) |
| How is the code organised? Where does state live? | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| Which colours, fonts and components does the UI use? | [docs/DESIGN.md](docs/DESIGN.md) |
| What must never leak (roles, Lake results, API key)? | [docs/SECURITY.md](docs/SECURITY.md) |
| What work is ongoing, and what is the next step? | [ROADMAP.md](ROADMAP.md) |
| Why was a rule built this way? | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), "Decisions" section |
| Issue #3 frozen browser-acceptance contract (evidence file, keep in place) | [src/engine/__tests__/issue3-browser-acceptance.md](src/engine/__tests__/issue3-browser-acceptance.md) |
| Human visitor front page (features, demo, limits) | [README.md](README.md) |

## Commands

Prerequisites: Node.js 22 or newer and pnpm (README).
Install dependencies first, as in README "Run Locally".

```sh
pnpm dev       # Vite dev server on port 5175 (vite.config.ts)
pnpm build     # tsc -b && vite build
pnpm lint      # eslint .
pnpm preview   # preview the production build
```

All `pnpm` commands above are scripts in `package.json`.

Tests use the Node.js built-in test runner, not a test script in
`package.json` (README, "Testing"):

```sh
node --test tests/*.test.mjs
node --test src/engine/__tests__/issue3-game-loop.test.cjs
```

## Working rules

- The TypeScript rules engine owns legality. Illegal moves are rejected
  with typed `RulesError` codes, never silently coerced (README).
- Every AI decision is built from one seat's own context only. Never put
  another seat's role, side, night vision, private facts or trust row into
  a prompt. See [docs/SECURITY.md](docs/SECURITY.md) before touching
  prompts, ballots or the Lake.
- Mock mode needs no API key and makes no provider calls. Use it for local
  work and evidence unless a task explicitly needs the live model.
- A fact has one home. Put it in the file in the map above and link to it
  elsewhere; do not copy it.
- When work state changes, update the matching row in [ROADMAP.md](ROADMAP.md)
  in the same PR. GitHub wins if ROADMAP and GitHub disagree.
- Keep Chinese product terms (role labels, 湖中女神, 正義/邪惡) in Chinese.
- Do not delete documents. Replaced documents move to `docs/archive/`
  with `git mv` and one line in `docs/archive/README.md`.
- Files read by path by scripts or tests stay where they are. The Issue #3
  contract and its CJS test above are frozen evidence for #3.
