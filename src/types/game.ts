import type { Persona, Role, Side } from './avalon';

export type GamePhase = 'proposing' | 'voting' | 'mission' | 'roundEnd' | 'lake' | 'assassination' | 'finished';
export type MissionResult = 'success' | 'fail' | 'pending';

export interface VoteRecord {
  playerId: number;
  approve: boolean;
}

export type GameActionEvent = 
  | { type: 'propose'; round: number; leaderId: number; team: number[] }
  | { type: 'vote'; round: number; proposedTeam: number[]; votes: Record<number, boolean> }
  | { type: 'mission'; round: number; team: number[]; fails: number; successes: number }
  | { type: 'lake'; round: number; holderId: number; targetId: number };

export interface ChatMessage {
  id: string;
  senderId: number | 'system';
  text: string;
  timestamp: number;
}

export type PublicClaimKind = 'accuse' | 'defend';

/**
 * A structured public accusation or defense. It is public by construction:
 * it may only reference table names, never roles, sides or private facts.
 */
export interface PublicClaim {
  readonly id: string;
  readonly round: number;
  readonly actorId: number;
  readonly kind: PublicClaimKind;
  readonly targetId: number;
  readonly text: string;
}

export interface GameState {
  /** Opaque identity for one match. Secret ballots/missions never cross it. */
  matchId: string;

  // Turn ordering
  round: number; // 0 to 4 (representing 1st to 5th round)
  leaderIndex: number;
  rejectCount: number; // 0 to 5. 5 = evil auto-win current round

  // Proposal phase
  proposedTeam: number[];

  // Voting phase
  votes: Record<number, boolean>; // playerId -> approve

  // Mission phase
  missionCards: ('success' | 'fail')[];
  missionResults: MissionResult[]; // length 5
  
  // Game progression
  phase: GamePhase;
  goodWins: number;
  evilWins: number;

  // Lake of Avalon
  lakeHolder: number | null; // null if not enabled
  lakeHistory: number[]; // those who have been inspected

  // End game
  winner: Side | null;

  /** Research-only spectator seats. Empty on every live R0 path. */
  eliminatedSeats: number[];
  /** Research-only terminal cause, e.g. `unable_to_field`. Null on R0. */
  endReason: string | null;

  // Milestone 3: AI Memory & Logs
  gameHistory: GameActionEvent[];
  trustMatrix: number[][]; // [viewerId][targetId] -> 0.0 to 1.0

  // Milestone 4: Chat Integration
  chatHistory: ChatMessage[];

  // Goal #202 Sprint 02: structured public accusations/defenses. Append-only
  // public table events used by AI trust heuristics; never private knowledge.
  publicClaims?: PublicClaim[];

  // Goal #202: seat-private knowledge. Keyed by seat id, never rendered to
  // other seats and reset by createInitialGameState for every new match.
  privateFacts?: Record<number, PrivateFact[]>;
}

// ── Goal #202: seat-private facts ─────────────────────

/** A fact a seat privately confirmed at the table. */
export interface LakeFact {
  kind: 'lake';
  targetId: number;
  allegiance: Side;
  round: number;
}

export type PrivateFact = LakeFact;

// ── Goal #202: immutable public view ──────────────────

export interface PublicPlayer {
  readonly id: number;
  readonly name: string;
  readonly isAI: boolean;
}

/**
 * Everything every seat may know at a point in time. Deliberately excludes
 * roles, sides, visibility, trust rows, private facts, unannounced votes and
 * unpublished mission cards.
 */
export interface PublicSnapshot {
  readonly round: number;
  readonly leaderIndex: number;
  readonly rejectCount: number;
  readonly goodWins: number;
  readonly evilWins: number;
  readonly phase: GamePhase;
  readonly proposedTeam: readonly number[];
  readonly lakeHolder: number | null;
  readonly lakeHistory: readonly number[];
  readonly missionResults: readonly MissionResult[];
  readonly winner: Side | null;
  readonly eliminatedSeats: readonly number[];
  readonly endReason: string | null;
  readonly history: readonly GameActionEvent[];
  readonly chat: readonly { readonly senderId: number | 'system'; readonly text: string }[];
  readonly publicClaims: readonly PublicClaim[];
  readonly players: readonly PublicPlayer[];
}

// ── Goal #202: per-seat authorized context ────────────

export type LlmAction = 'propose' | 'vote' | 'mission' | 'assassinate';
export type LlmMode = 'live' | 'mock' | 'fallback';

export interface LlmReceipt {
  mode: LlmMode;
  model: string;
  seatId: number;
  action: LlmAction;
  transport: string;
}

export interface TrustView {
  readonly id: number;
  readonly name: string;
  readonly score: number;
}

export interface SeenPlayer {
  readonly id: number;
  readonly name: string;
  readonly label: string;
}

/** Exactly what one AI seat is allowed to know when it acts. */
export interface SeatContext {
  readonly seatId: number;
  readonly name: string;
  readonly role: Role;
  readonly side: Side;
  readonly persona: Persona;
  readonly visible: readonly SeenPlayer[];
  readonly trust: readonly TrustView[];
  readonly privateFacts: readonly PrivateFact[];
  readonly memory: readonly string[];
  readonly public: PublicSnapshot;
}

// ── Mission Sizes Table ──────────────────────────────
export const MISSION_SIZES: Record<number, number[]> = {
  5: [2, 3, 2, 3, 3],
  6: [2, 3, 4, 3, 4],
  7: [2, 3, 3, 4, 4],
  8: [3, 4, 4, 5, 5],
  9: [3, 4, 4, 5, 5],
  10: [3, 4, 4, 5, 5],
  12: [3, 4, 4, 5, 5],
};

// Returns whether the current mission requires 2 fails to actually fail
export function requiresTwoFails(playerCount: number, round: number): boolean {
  return playerCount >= 7 && round === 3; // round is 0-indexed, so 3 is the 4th round
}
