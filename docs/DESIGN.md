# DESIGN — Avalon AI

This file records only visual rules the shipped code actually uses.
The future visual direction is undecided (#7); see
[PRODUCT.md](PRODUCT.md).

## Sources in code

`src/index.css` (theme classes), `index.html` (font loading),
`src/App.tsx` (page frame), `src/components/` (Tailwind classes).

## Colour

- Page base: `bg-zinc-950` with `text-stone-300` body text (`src/index.css`).
- Panels: `bg-zinc-900`, 2px `border-zinc-800`, gold glow shadow
  `shadow-[0_0_20px_rgba(212,175,55,0.4)]` (`.medieval-panel`).
- Iron borders: `.border-iron` = `border-zinc-800` plus a black ring.
- Accents: gold/amber for primary actions and highlights
  (`text-amber-500`, `border-amber-900/50`), royal red `.bg-royal-red`
  (`bg-red-950`/`border-red-900`), mystic purple `.bg-mystic-purple`
  (`bg-indigo-950`/`border-indigo-900`).
- Text gradients: `.text-gradient-gold` (amber-200 to amber-700) and
  `.text-gradient-silver` (slate-200 to slate-600) for display text.
- Components also use plain Tailwind slate/red/emerald classes in places
  (for example the save button and focus rings in `ApiKeyInput.tsx`).
  There is no separate token file; `index.css` is the token home.

## Type

- Headings and buttons: Cinzel, loaded in `index.html`.
- Body: Playfair Display, loaded in `index.html`; set on `body` in
  `src/index.css`.
- Buttons are uppercase with wide tracking (`tracking-widest`) and bold
  weight (`.btn-primary`, `.btn-secondary`).
- Small caps-style labels use `uppercase` + `tracking-widest`/`tracking-[0.5em]`
  at tiny sizes, for example the page footer in `App.tsx`.

## Layout and components

- Content column: `max-w-7xl`, centred, `px-4 py-10` (`App.tsx`).
- Fixed full-screen background image (`/assets/epic_bg.png`, cover,
  centred) under a `bg-black/50` overlay (`App.tsx`).
- `.medieval-panel` clips overflow and holds most screens: setup, API key
  panel, board panels.
- `.btn-primary`: dark gold-bordered button, Cinzel, inset shadow,
  `active:scale-95`. `.btn-secondary`: quieter stone-on-zinc variant.
- Shape: mostly square panels and small radii (`rounded-sm`/`rounded-lg`);
  `rounded-full` is used for avatars/seat markers and toggles.
- Cards use the existing `card-perspective` helper (1500px perspective)
  for the tarot-style role cards.

## Motion

- `animate-flicker`: 4s infinite flicker (opacity/scale) for candle-like
  emphasis (`src/index.css`).
- `animate-magical-float`: 6s infinite gentle float for floating elements.
- Phase changes fade/slide in over 1000ms (`animate-in ... duration-1000`
  in `App.tsx`).

## Text tone

- Role and side names keep Chinese first with English in parentheses,
  for example 梅林 (Merlin), 忠臣 (Loyal Servant) (`ROLE_LABELS` in
  `src/types/avalon.ts`).
- Game events are announced in Traditional Chinese, for example the
  mission settlement line `任務結算完畢！成功 N / 失敗 N（隊伍 [...]）`
  (`src/engine/context.ts`).
- Provenance labels mix English and Chinese, for example
  `MOCK · 無 API 呼叫` and `FALLBACK · 啟發式` (`src/engine/provenance.ts`).
- The page footer reads `Camelot AI Engine v2.0 • Eternal Shadow vs Sacred Light` (`App.tsx`).

## Known gaps in the current code

- The API key panel uses slate/indigo/emerald utility classes instead of
  the medieval classes above (`src/components/ApiKeyInput.tsx`).
- A decorative external noise overlay is loaded from a third-party URL in
  `App.tsx`; it is cosmetic only.
- No mobile layout rules are defined; desktop browser play is the
  evidenced target (#7).
