import type { GameConfig, Player, Side } from '../types/avalon';
import type { GameState, GameActionEvent } from '../types/game';
import { MISSION_SIZES, requiresTwoFails } from '../types/game';
import { RulesError } from './errors';
import { shouldTriggerLake } from './lake';
import { initializeTrustMatrix, applyActionToTrustMatrix } from './ai';

export function createInitialGameState(config: GameConfig, players: Player[]): GameState {
  const leaderIndex = Math.floor(Math.random() * config.playerCount);

  return {
    round: 0,
    leaderIndex,
    rejectCount: 0,
    proposedTeam: [],
    votes: {},
    missionCards: [],
    missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
    phase: 'proposing',
    goodWins: 0,
    evilWins: 0,
    lakeHolder: config.useLakeOfAvalon ? (leaderIndex + 1) % config.playerCount : null,
    lakeHistory: [], // The holder is NOT inspected yet
    winner: null,
    gameHistory: [],
    trustMatrix: initializeTrustMatrix(players),
    chatHistory: [],
    // Every new match starts with no seat-private knowledge.
    privateFacts: {},
  };
}

// ── Transitions ────────────────────────────────────────

// 1. Propose team -> Voting phase
export function proposeTeam(
  state: GameState,
  teamIds: number[],
  players: Player[],
  actorId?: number
): GameState {
  if (state.phase !== 'proposing') {
    throw new RulesError('PHASE', `Cannot propose during ${state.phase}`);
  }
  if (actorId !== undefined && actorId !== state.leaderIndex) {
    throw new RulesError('ACTOR', `Seat ${actorId} is not the leader (${state.leaderIndex})`);
  }

  const required = MISSION_SIZES[players.length]?.[state.round];
  if (!required) {
    throw new RulesError('PHASE', `No mission size for ${players.length} players at round ${state.round}`);
  }
  if (!Array.isArray(teamIds) || teamIds.length !== required) {
    throw new RulesError('TEAM_SIZE', `Team must contain exactly ${required} seats`);
  }
  if (new Set(teamIds).size !== teamIds.length) {
    throw new RulesError('TEAM_DUPLICATE', 'Team contains duplicate seat ids');
  }
  for (const id of teamIds) {
    if (!Number.isInteger(id) || !players.some((p) => p.id === id)) {
      throw new RulesError('TEAM_UNKNOWN', `Seat ${id} is not at this table`);
    }
  }

  const action: GameActionEvent = {
    type: 'propose',
    round: state.round,
    leaderId: state.leaderIndex,
    team: [...teamIds],
  };
  const trustMatrix = applyActionToTrustMatrix(
    state.trustMatrix,
    action,
    players,
    state.privateFacts
  );

  return {
    ...state,
    proposedTeam: [...teamIds],
    phase: 'voting',
    votes: {},
    gameHistory: [...state.gameHistory, action],
    trustMatrix,
  };
}

// 2. Submit votes -> Mission phase OR next proposal
export function submitVotes(
  state: GameState,
  votes: Record<number, boolean>,
  config: GameConfig,
  players: Player[]
): GameState {
  if (state.phase !== 'voting') {
    throw new RulesError('PHASE', `Cannot vote during ${state.phase}`);
  }

  const seats = players.map((p) => p.id);
  for (const seatId of seats) {
    if (!(seatId in votes)) {
      throw new RulesError('VOTE_MISSING', `Seat ${seatId} has not voted`);
    }
  }
  for (const [key, value] of Object.entries(votes)) {
    const seatId = Number(key);
    if (!Number.isInteger(seatId) || !seats.includes(seatId)) {
      throw new RulesError('VOTE_UNKNOWN', `Seat ${key} is not at this table`);
    }
    if (typeof value !== 'boolean') {
      throw new RulesError('VOTE_INVALID', `Vote for seat ${key} must be boolean`);
    }
  }

  const action: GameActionEvent = {
    type: 'vote',
    round: state.round,
    proposedTeam: [...state.proposedTeam],
    votes: { ...votes },
  };
  const trustMatrix = applyActionToTrustMatrix(
    state.trustMatrix,
    action,
    players,
    state.privateFacts
  );
  const gameHistory = [...state.gameHistory, action];

  const approveCount = Object.values(votes).filter((v) => v).length;
  const rejectCount = Object.values(votes).filter((v) => !v).length;
  const isApproved = approveCount > rejectCount;

  if (isApproved) {
    // Mission approved, go to mission phase
    return { ...state, votes, phase: 'mission', missionCards: [], gameHistory, trustMatrix };
  }

  // Mission rejected
  const newRejectCount = state.rejectCount + 1;

  // Check auto-lose condition (5 rejects)
  if (newRejectCount >= 5) {
    const newResults = [...state.missionResults];
    newResults[state.round] = 'fail';

    const evilWins = state.evilWins + 1;

    const nextState: GameState = {
      ...state,
      votes,
      rejectCount: newRejectCount,
      missionResults: newResults,
      evilWins,
      gameHistory,
      trustMatrix,
    };

    if (nextState.rejectCount >= 5) {
      nextState.phase = 'finished';
      nextState.winner = 'evil';
    }
    return nextState;
  }

  // Advance leader, stay in proposing
  return {
    ...state,
    votes,
    rejectCount: newRejectCount,
    leaderIndex: (state.leaderIndex + 1) % config.playerCount,
    phase: 'proposing',
    proposedTeam: [],
    gameHistory,
    trustMatrix,
  };
}

// 3. Execute mission -> RoundEnd phase
export function executeMission(
  state: GameState,
  cards: ('success' | 'fail')[],
  config: GameConfig,
  players: Player[]
): GameState {
  if (state.phase !== 'mission') {
    throw new RulesError('PHASE', `Cannot execute a mission during ${state.phase}`);
  }
  if (!Array.isArray(cards) || cards.length !== state.proposedTeam.length) {
    throw new RulesError(
      'CARD_MISSING',
      `Expected ${state.proposedTeam.length} mission cards, received ${Array.isArray(cards) ? cards.length : 0}`
    );
  }
  for (const card of cards) {
    if (card !== 'success' && card !== 'fail') {
      throw new RulesError('CARD_INVALID', `Invalid mission card: ${String(card)}`);
    }
  }

  const failCount = cards.filter((c) => c === 'fail').length;
  const successCount = cards.length - failCount;
  const needsTwo = requiresTwoFails(config.playerCount, state.round);

  const action: GameActionEvent = {
    type: 'mission',
    round: state.round,
    team: [...state.proposedTeam],
    fails: failCount,
    successes: successCount,
  };
  const trustMatrix = applyActionToTrustMatrix(
    state.trustMatrix,
    action,
    players,
    state.privateFacts
  );
  const gameHistory = [...state.gameHistory, action];

  const isSuccess = needsTwo ? failCount < 2 : failCount === 0;

  const newResults = [...state.missionResults];
  newResults[state.round] = isSuccess ? 'success' : 'fail';

  const goodWins = isSuccess ? state.goodWins + 1 : state.goodWins;
  const evilWins = isSuccess ? state.evilWins : state.evilWins + 1;

  const nextState: GameState = {
    ...state,
    missionCards: [...cards],
    missionResults: newResults,
    goodWins,
    evilWins,
    gameHistory,
    trustMatrix,
  };

  const winner = checkWinCondition(nextState);
  // Evil's third mission fail is terminal. A third Good success is not:
  // resolveRound() opens the Assassin's final attempt when one is alive.
  if (winner === 'evil') {
    return { ...nextState, winner, phase: 'finished' };
  }

  return resolveRound(nextState, config, players);
}

// 4. Resolve round -> Lake OR next Proposing phase
export function resolveRound(state: GameState, config: GameConfig, players: Player[]): GameState {
  const nextRound = state.round + 1;
  const nextLeader = (state.leaderIndex + 1) % config.playerCount;

  const nextState: GameState = {
    ...state,
    round: nextRound,
    leaderIndex: nextLeader,
    rejectCount: 0,
    proposedTeam: [],
    votes: {},
    missionCards: [],
  };

  nextState.phase = shouldTriggerLake(nextState.round, nextState.lakeHolder !== null)
    ? 'lake'
    : 'proposing';

  if (nextState.evilWins >= 3) {
    nextState.phase = 'finished';
    nextState.winner = 'evil';
  } else if (nextState.goodWins >= 3) {
    const hasAssassin = players.some((p) => p.role === 'assassin');
    if (hasAssassin) {
      nextState.phase = 'assassination';
    } else {
      nextState.phase = 'finished';
      nextState.winner = 'good';
    }
  }

  return nextState;
}

// 5. Assassination Phase Resolution
export function resolveAssassination(
  state: GameState,
  targetId: number,
  players: Player[],
  actorId?: number
): GameState {
  if (state.phase !== 'assassination') {
    throw new RulesError('PHASE', `Cannot assassinate during ${state.phase}`);
  }

  const assassin = players.find((p) => p.role === 'assassin');
  if (!assassin) {
    throw new RulesError('TARGET_INVALID', 'No Assassin is alive at this table');
  }
  if (actorId !== undefined && actorId !== assassin.id) {
    throw new RulesError('ACTOR', `Seat ${actorId} is not the Assassin (${assassin.id})`);
  }
  if (targetId === assassin.id) {
    throw new RulesError('TARGET_SELF', 'The Assassin cannot target itself');
  }
  const target = players.find((p) => p.id === targetId);
  if (!target) {
    throw new RulesError('TARGET_INVALID', `Seat ${targetId} is not at this table`);
  }

  const isMerlin = target.role === 'merlin';

  return {
    ...state,
    phase: 'finished',
    winner: isMerlin ? 'evil' : 'good',
  };
}

// ── Utils ──────────────────────────────────────────────
export function checkWinCondition(state: GameState): Side | null {
  if (state.goodWins >= 3) return 'good';
  if (state.evilWins >= 3) return 'evil';
  return null;
}
