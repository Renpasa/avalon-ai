import type { Player, Role, Side } from '../../types/avalon';
import { ROLE_LABELS } from '../../types/avalon';
import type {
  ChatMessage,
  GameActionEvent,
  GamePhase,
  GameState,
  MissionResult,
  SeatMemory,
} from '../../types/game';
import { calculateVisibility } from '../setup';

export interface VisibleSeatInfo {
  seatId: number;
  name: string;
  label: string;
  roleNote?: string;
}

export interface PublicSeatSummary {
  seatId: number;
  name: string;
  isAI: boolean;
}

export interface PlayerPrivateView {
  seatId: number;
  name: string;
  ownRole: Role;
  ownSide: Side;
  ownRoleLabel: string;
  ownRoleNote?: string;
  knownSeats: VisibleSeatInfo[];
  publicPlayers: PublicSeatSummary[];
  publicState: {
    round: number;
    leaderIndex: number;
    rejectCount: number;
    proposedTeam: number[];
    votes: Record<number, boolean>;
    missionResults: MissionResult[];
    phase: GamePhase;
    goodWins: number;
    evilWins: number;
    lakeHolder: number | null;
    lakeHistory: number[];
    gameHistory: GameActionEvent[];
    chatHistory: ChatMessage[];
  };
  ownMemory: SeatMemory;
}

/**
 * Computes initial per-seat suspicion scores for a single seat using ONLY
 * that seat's own role and Avalon night-phase visibility (`calculateVisibility`).
 *
 * Suspicion scale: 0.0 = trusted ally/self, 0.5 = unknown neutral, 1.0 = known evil / maximum suspicion.
 */
export function createSeatInitialMemory(viewer: Player, allPlayers: Player[]): SeatMemory {
  const vis = calculateVisibility(viewer, allPlayers);
  const suspicions: Record<number, number> = {};

  for (const target of allPlayers) {
    if (target.id === viewer.id) {
      suspicions[target.id] = 0.0;
      continue;
    }

    const canSeeTarget = vis.canSee.includes(target.id);
    const label = vis.labels[target.id];

    if (viewer.role === 'merlin') {
      // Merlin sees evil (except Mordred); unseen seats have lower baseline suspicion
      suspicions[target.id] = canSeeTarget && label === '邪惡 (Evil)' ? 0.95 : 0.35;
    } else if (viewer.role === 'percival') {
      // Percival sees Merlin and Morgana as ambiguous '梅林？ (Merlin?)'
      suspicions[target.id] = canSeeTarget ? 0.35 : 0.5;
    } else if (viewer.side === 'evil') {
      // Evil seats recognize visible evil comrades ('同伴 (Ally)') as 0.0 suspicion
      suspicions[target.id] = canSeeTarget && label === '同伴 (Ally)' ? 0.0 : 0.5;
    } else {
      // Loyal Servant / Oberon have no night-sight knowledge
      suspicions[target.id] = 0.5;
    }
  }

  return {
    statements: [],
    suspicions,
    notes: [],
  };
}

/**
 * Initializes isolated memories for all seats at game start.
 */
export function createInitialSeatMemories(players: Player[]): Record<number, SeatMemory> {
  const memories: Record<number, SeatMemory> = {};
  for (const p of players) {
    memories[p.id] = createSeatInitialMemory(p, players);
  }
  return memories;
}

/**
 * Builds an isolated view for `seatId` containing ONLY what `seatId` legally knows:
 * - its own role, side, and own private role note
 * - night-phase visibility granted by Avalon rules (`calculateVisibility`)
 * - public table state (proposals, votes, mission outcomes, public chat)
 * - its OWN memory (its own statements, suspicions, and notes)
 *
 * Never includes other players' roles, sides, unseen role notes, global trustMatrix,
 * secret missionCards, or other seats' memories.
 */
export function buildPlayerView(
  state: GameState,
  players: Player[],
  seatId: number
): PlayerPrivateView {
  const viewer = players.find((p) => p.id === seatId);
  if (!viewer) {
    throw new Error(`Seat ${seatId} not found in players list`);
  }

  // Recompute legal night-phase visibility strictly via Avalon rules
  const vis = calculateVisibility(viewer, players);

  const knownSeats: VisibleSeatInfo[] = vis.canSee.map((targetId) => {
    const target = players.find((p) => p.id === targetId);
    if (!target) {
      throw new Error(`Visible target seat ${targetId} not found`);
    }
    const entry: VisibleSeatInfo = {
      seatId: target.id,
      name: target.name,
      label: vis.labels[targetId],
    };
    if (target.privateRoleNote !== undefined) {
      entry.roleNote = target.privateRoleNote;
    }
    return entry;
  });

  const publicPlayers: PublicSeatSummary[] = players.map((p) => ({
    seatId: p.id,
    name: p.name,
    isAI: p.isAI,
  }));

  const rawOwnMemory = state.seatMemories?.[seatId] ?? createSeatInitialMemory(viewer, players);
  const ownMemory: SeatMemory = {
    statements: [...rawOwnMemory.statements],
    suspicions: { ...rawOwnMemory.suspicions },
    notes: [...rawOwnMemory.notes],
  };

  const view: PlayerPrivateView = {
    seatId: viewer.id,
    name: viewer.name,
    ownRole: viewer.role,
    ownSide: viewer.side,
    ownRoleLabel: ROLE_LABELS[viewer.role],
    knownSeats,
    publicPlayers,
    publicState: {
      round: state.round,
      leaderIndex: state.leaderIndex,
      rejectCount: state.rejectCount,
      proposedTeam: [...state.proposedTeam],
      votes: { ...state.votes },
      missionResults: [...state.missionResults],
      phase: state.phase,
      goodWins: state.goodWins,
      evilWins: state.evilWins,
      lakeHolder: state.lakeHolder,
      lakeHistory: [...state.lakeHistory],
      gameHistory: state.gameHistory.map((e) => ({ ...e })),
      chatHistory: state.chatHistory.map((c) => ({ ...c })),
    },
    ownMemory,
  };

  if (viewer.privateRoleNote !== undefined) {
    view.ownRoleNote = viewer.privateRoleNote;
  }

  return view;
}
