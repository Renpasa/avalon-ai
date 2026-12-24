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

export interface GameState {
  /** Opaque identity for one match. Secret ballots/missions never cross it. */
  matchId: string;

  round: number; // 0 to 4 (representing 1st to 5th round)
  leaderIndex: number;
  rejectCount: number; // 0 to 5. 5 = evil auto-win current round

  proposedTeam: number[];

  votes: Record<number, boolean>; // playerId -> approve

  missionCards: ('success' | 'fail')[];
  missionResults: MissionResult[]; // length 5
  
  phase: GamePhase;
  goodWins: number;
  evilWins: number;

  lakeHolder: number | null; // null if not enabled
  lakeHistory: number[]; // those who have been inspected

  winner: Side | null;

  gameHistory: GameActionEvent[];
  trustMatrix: number[][]; // [viewerId][targetId] -> 0.0 to 1.0

  chatHistory: ChatMessage[];

  // Seat-private knowledge, keyed by seat id; reset for every new match.
  privateFacts?: Record<number, PrivateFact[]>;
}


/** A fact a seat privately confirmed at the table. */
export interface LakeFact {
  kind: 'lake';
  targetId: number;
  allegiance: Side;
  round: number;
}

export type PrivateFact = LakeFact;


export interface PublicPlayer {
  readonly id: number;
  readonly name: string;
  readonly isAI: boolean;
}

/** Everything every seat may know; hidden fields (roles, votes, cards) excluded. */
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
  readonly history: readonly GameActionEvent[];
  readonly chat: readonly { readonly senderId: number | 'system'; readonly text: string }[];
  readonly players: readonly PublicPlayer[];
}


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


export const MISSION_SIZES: Record<number, number[]> = {
  5: [2, 3, 2, 3, 3],
  6: [2, 3, 4, 3, 4],
  7: [2, 3, 3, 4, 4],
  8: [3, 4, 4, 5, 5],
  9: [3, 4, 4, 5, 5],
  10: [3, 4, 4, 5, 5],
};

export function requiresTwoFails(playerCount: number, round: number): boolean {
  return playerCount >= 7 && round === 3; // round is 0-indexed, so 3 is the 4th round
}
