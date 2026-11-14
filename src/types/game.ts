import type { Side } from './avalon';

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
  | { type: 'lake'; round: number; holderId: number; targetId: number }
  | {
      type: 'table_talk_reply';
      round: number;
      seatId: number;
      stance: 'support' | 'challenge' | 'quiet';
      targetSeatId?: number;
      text: string;
    };

export interface ChatMessage {
  id: string;
  senderId: number | 'system';
  text: string;
  timestamp: number;
  providerId?: string;
  providerLabel?: string;
  stage?: 'proposal' | 'opener' | 'accusation' | 'defense' | 'human-reply' | 'reaction';
}

export interface SeatMemory {
  statements: string[];
  suspicions: Record<number, number>;
  notes: string[];
}

export interface QuickReplyOption {
  stance: 'support' | 'challenge' | 'quiet';
  label: string;
  text: string;
  targetSeatId?: number;
}

export interface Round1TableTalkState {
  exchangeDone: boolean;
  accuserSeatId: number;
  accusedSeatId: number;
  accusationReason: string;
  quickReplies: QuickReplyOption[];
  selectedReply?: QuickReplyOption;
  preparedVotes?: Record<number, boolean>;
}

export interface GameState {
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

  // Milestone 3: AI Memory & Logs
  gameHistory: GameActionEvent[];
  trustMatrix: number[][]; // [viewerId][targetId] -> 0.0 to 1.0

  // Milestone 4: Chat Integration
  chatHistory: ChatMessage[];

  // Variant B: Per-seat isolated memories, provider assignments, and Round 1 table talk
  seatMemories?: Record<number, SeatMemory>;
  seatAdapters?: Record<number, 'mock-cedar' | 'mock-ember'>;
  round1TableTalk?: Round1TableTalkState;
}

// ── Mission Sizes Table ──────────────────────────────
export const MISSION_SIZES: Record<number, number[]> = {
  5: [2, 3, 2, 3, 3],
  6: [2, 3, 4, 3, 4],
  7: [2, 3, 3, 4, 4],
  8: [3, 4, 4, 5, 5],
  9: [3, 4, 4, 5, 5],
  10: [3, 4, 4, 5, 5],
};

// Returns whether the current mission requires 2 fails to actually fail
export function requiresTwoFails(playerCount: number, round: number): boolean {
  return playerCount >= 7 && round === 3; // round is 0-indexed, so 3 is the 4th round
}
