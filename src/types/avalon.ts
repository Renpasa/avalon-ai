// ── Sides ──────────────────────────────────────────────
export type Side = 'good' | 'evil';

// ── Roles ──────────────────────────────────────────────
export type Role =
  | 'merlin'
  | 'percival'
  | 'loyal_servant'
  | 'assassin'
  | 'morgana'
  | 'mordred'
  | 'oberon'
  | 'minion';

export const ROLE_LABELS: Record<Role, string> = {
  merlin: '梅林 (Merlin)',
  percival: '派西維爾 (Percival)',
  loyal_servant: '忠臣 (Loyal Servant)',
  assassin: '刺客 (Assassin)',
  morgana: '莫甘娜 (Morgana)',
  mordred: '莫德雷德 (Mordred)',
  oberon: '奧伯倫 (Oberon)',
  minion: '爪牙 (Minion)',
};

export const ROLE_SIDE: Record<Role, Side> = {
  merlin: 'good',
  percival: 'good',
  loyal_servant: 'good',
  assassin: 'evil',
  morgana: 'evil',
  mordred: 'evil',
  oberon: 'evil',
  minion: 'evil',
};

// Special roles the user can toggle on/off
export const SPECIAL_GOOD_ROLES: Role[] = ['merlin', 'percival'];
export const SPECIAL_EVIL_ROLES: Role[] = ['assassin', 'morgana', 'mordred', 'oberon'];

// ── Player ─────────────────────────────────────────────
/**
 * A persona only changes voice, preference and risk appetite. It is public
 * table flavour and must never grant role visibility or extra facts.
 */
export interface Persona {
  id: string;
  name: string;
  /** Traditional-Chinese speaking style hint. */
  speech: string;
  /** 0 = passive, 1 = reckless. */
  boldness: number;
  /** 0 = impulsive, 1 = guarded. */
  caution: number;
}

export interface Player {
  id: number;        // 0-indexed
  name: string;
  role: Role;
  side: Side;
  isAI: boolean;
  /** Public table persona; optional so engine fixtures stay valid. */
  persona?: Persona;
  /** IDs of players this player can "see" during the night phase */
  visibleTo: number[];
  /** Optional label hint for ambiguous visibility (e.g. Percival sees "Merlin?" ) */
  visibleLabels: Record<number, string>;
}

// ── Good / Evil Ratio per player count ─────────────────
export const TEAM_COMPOSITION: Record<number, { good: number; evil: number }> = {
  5:  { good: 3, evil: 2 },
  6:  { good: 4, evil: 2 },
  7:  { good: 4, evil: 3 },
  8:  { good: 5, evil: 3 },
  9:  { good: 6, evil: 3 },
  10: { good: 6, evil: 4 },
  12: { good: 8, evil: 4 },
};

/**
 * AV-08: the only user-selectable research seat counts. Five remains the R0
 * control and classic rooms keep TEAM_COMPOSITION; 7/10/12 expedition rooms
 * use this frozen split and the finale below.
 */
export const EXPERIMENTAL_SEATS: readonly number[] = [7, 10, 12];

export const EXPERIMENTAL_COMPOSITION: Record<number, RoleComposition> = {
  7: { good: 5, evil: 2 },
  10: { good: 7, evil: 3 },
  12: { good: 8, evil: 4 },
};

/**
 * Every supplied role fits its composition exactly. Twelve seats exercise the
 * complete supported role pool; smaller tables drop the surplus evil roles.
 */
export const EXPERIMENTAL_SPECIAL_ROLES: Record<number, readonly Role[]> = {
  7: ['merlin', 'percival', 'assassin', 'morgana'],
  10: ['merlin', 'percival', 'assassin', 'morgana', 'mordred'],
  12: [
    'merlin',
    'percival',
    'assassin',
    'morgana',
    'mordred',
    'oberon',
  ],
};

// ── Game Config ────────────────────────────────────────
/**
 * Research-only casualty handling. Omitted on every live path, so the R0
 * `temporary` default is unchanged.
 */
export type CasualtyRegime = 'temporary' | 'lasting' | 'elimination';

/**
 * Research-only victory candidates. `classic` plus the four bounded variants
 * described in `research/variant-rules-20261207.md`; omitted is R0 classic.
 */
export type VictoryRule =
  | 'classic'
  | 'casualty_aware'
  | 'no_assassination'
  | 'short_2_of_5';

/** Explicit research variant. Never inferred from live settings. */
export interface VariantRules {
  readonly casualty: CasualtyRegime;
  readonly victory: VictoryRule;
}

/** Research-only role split; classic tables still use TEAM_COMPOSITION. */
export interface RoleComposition {
  readonly good: number;
  readonly evil: number;
}

export interface GameConfig {
  playerCount: number;              // 5-10
  specialRoles: Role[];             // toggled special roles
  humanPlayerIndex: number;         // which seat is the human
  useLakeOfAvalon: boolean;         // 湖中女神
  /** Research-only override; omitted means TEAM_COMPOSITION[playerCount]. */
  roleComposition?: RoleComposition;
  /** Research-only rules; omitted means the live R0 rules. */
  variant?: VariantRules;
}

// ── Visibility result ──────────────────────────────────
export interface VisibilityInfo {
  canSee: number[];
  labels: Record<number, string>;
}
