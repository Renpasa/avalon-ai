export type RandomFn = () => number;
export type VariantMode = 'A' | 'B';

/**
 * Deterministic 32-bit Mulberry32 PRNG.
 * Returns floats in [0, 1).
 */
export function createMulberry32(seed: number): RandomFn {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let activePrng: RandomFn | null = null;
let overrideSeed: number | null | undefined = undefined;
let overrideVariant: VariantMode | undefined = undefined;

export function parseSeedParam(search: string): number | null {
  const params = new URLSearchParams(search);
  const raw = params.get('seed');
  if (raw === null || raw.trim() === '') return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isNaN(parsed) ? null : parsed;
}

export function parseVariantParam(search: string): VariantMode {
  const params = new URLSearchParams(search);
  return params.get('variant') === 'B' ? 'B' : 'A';
}

export function getUrlSeed(): number | null {
  if (overrideSeed !== undefined) return overrideSeed;
  if (typeof window === 'undefined') return null;
  return parseSeedParam(window.location.search);
}

export function getVariant(): VariantMode {
  if (overrideVariant !== undefined) return overrideVariant;
  if (typeof window === 'undefined') return 'A';
  return parseVariantParam(window.location.search);
}

export function setRuntimeConfigForTesting(opts: {
  seed?: number | null;
  variant?: VariantMode;
}): void {
  overrideSeed = opts.seed;
  overrideVariant = opts.variant;
  initGameRandom(opts.seed);
}

export function clearRuntimeConfigForTesting(): void {
  overrideSeed = undefined;
  overrideVariant = undefined;
  activePrng = null;
}

/**
 * Initializes (or resets) the session PRNG stream when a seed is active.
 * Without a seed, clears `activePrng` so `nextRandom()` uses `Math.random()`.
 */
export function initGameRandom(explicitSeed?: number | null): void {
  const seed = explicitSeed !== undefined ? explicitSeed : getUrlSeed();
  if (seed !== null && seed !== undefined) {
    activePrng = createMulberry32(seed);
  } else {
    activePrng = null;
  }
}

/**
 * Returns the next random float in [0, 1).
 * Uses `rng` if passed, else the active seeded PRNG if `?seed=<int>` is present,
 * else `Math.random()`.
 */
export function nextRandom(rng?: RandomFn): number {
  if (rng) return rng();
  if (activePrng) return activePrng();
  return Math.random();
}
