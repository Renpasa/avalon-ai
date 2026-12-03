import type { GameConfig, Player } from '../types/avalon';
import type { GameState, PublicSnapshot } from '../types/game';
import { RulesError } from './errors';
import { createPublicSnapshot } from './context';
import { executeMission, submitVotes } from './gameLoop';

/**
 * A frozen, simultaneous secret ballot. Every voter sees the same immutable
 * public snapshot; nothing is published until every seat has submitted.
 */
export interface SecretBallot {
  readonly round: number;
  readonly leaderId: number;
  readonly seats: readonly number[];
  readonly snapshot: PublicSnapshot;
  readonly submissions: Readonly<Record<number, boolean>>;
  readonly closed: boolean;
}

export function openBallot(
  state: GameState,
  players: Player[],
  snapshot: PublicSnapshot = createPublicSnapshot(state, players)
): SecretBallot {
  if (state.phase !== 'voting') {
    throw new RulesError('PHASE', `Cannot open a ballot during ${state.phase}`);
  }
  return Object.freeze({
    round: state.round,
    leaderId: state.leaderIndex,
    seats: Object.freeze(players.map((p) => p.id).sort((a, b) => a - b)),
    snapshot,
    submissions: Object.freeze({}),
    closed: false,
  });
}

export function castVote(ballot: SecretBallot, seatId: number, approve: boolean): SecretBallot {
  if (ballot.closed) {
    throw new RulesError('BALLOT_CLOSED', 'Ballot already closed; late votes are rejected');
  }
  if (!ballot.seats.includes(seatId)) {
    throw new RulesError('VOTE_UNKNOWN', `Seat ${seatId} is not voting in this ballot`);
  }
  if (typeof approve !== 'boolean') {
    throw new RulesError('VOTE_INVALID', `Vote for seat ${seatId} must be boolean`);
  }
  if (seatId in ballot.submissions) {
    throw new RulesError('VOTE_DUPLICATE', `Seat ${seatId} already voted`);
  }

  return Object.freeze({
    ...ballot,
    submissions: Object.freeze({ ...ballot.submissions, [seatId]: approve }),
  });
}

export function missingVotes(ballot: SecretBallot): number[] {
  return ballot.seats.filter((seatId) => !(seatId in ballot.submissions));
}

export function ballotComplete(ballot: SecretBallot): boolean {
  return missingVotes(ballot).length === 0;
}

export function closeBallot(
  ballot: SecretBallot,
  state: GameState,
  config: GameConfig,
  players: Player[]
): GameState {
  if (ballot.closed) {
    throw new RulesError('BALLOT_CLOSED', 'Ballot already closed');
  }
  if (state.phase !== 'voting' || state.round !== ballot.round) {
    throw new RulesError('PHASE', 'Ballot does not match the live voting phase');
  }
  const missing = missingVotes(ballot);
  if (missing.length > 0) {
    throw new RulesError('VOTE_MISSING', `Missing votes from seats ${missing.join(', ')}`);
  }

  return submitVotes(state, { ...ballot.submissions }, config, players);
}

/**
 * A frozen, simultaneous secret mission. Cards stay unpublished until every
 * team member has submitted; the deterministic engine then resolves them.
 */
export interface SecretMissionRound {
  readonly round: number;
  readonly team: readonly number[];
  readonly snapshot: PublicSnapshot;
  readonly submissions: Readonly<Record<number, 'success' | 'fail'>>;
  readonly closed: boolean;
}

export function openMissionRound(
  state: GameState,
  players: Player[],
  snapshot: PublicSnapshot = createPublicSnapshot(state, players)
): SecretMissionRound {
  if (state.phase !== 'mission') {
    throw new RulesError('PHASE', `Cannot open a mission during ${state.phase}`);
  }
  if (state.proposedTeam.length === 0) {
    throw new RulesError('PHASE', 'No approved team to run a mission');
  }
  return Object.freeze({
    round: state.round,
    team: Object.freeze([...state.proposedTeam]),
    snapshot,
    submissions: Object.freeze({}),
    closed: false,
  });
}

export function playSecretCard(
  mission: SecretMissionRound,
  seatId: number,
  card: 'success' | 'fail',
  players: Player[]
): SecretMissionRound {
  if (mission.closed) {
    throw new RulesError('BALLOT_CLOSED', 'Mission already resolved; late cards are rejected');
  }
  if (!mission.team.includes(seatId)) {
    throw new RulesError('CARD_UNKNOWN', `Seat ${seatId} is not on this mission`);
  }
  if (card !== 'success' && card !== 'fail') {
    throw new RulesError('CARD_INVALID', `Invalid mission card: ${String(card)}`);
  }
  if (seatId in mission.submissions) {
    throw new RulesError('CARD_DUPLICATE', `Seat ${seatId} already played a card`);
  }

  const player = players.find((p) => p.id === seatId);
  if (!player) {
    throw new RulesError('CARD_UNKNOWN', `Seat ${seatId} is not at this table`);
  }
  if (player.side === 'good' && card === 'fail') {
    throw new RulesError('GOOD_ONLY_SUCCESS', `Good seat ${seatId} cannot play fail`);
  }

  return Object.freeze({
    ...mission,
    submissions: Object.freeze({ ...mission.submissions, [seatId]: card }),
  });
}

export function missingCards(mission: SecretMissionRound): number[] {
  return mission.team.filter((seatId) => !(seatId in mission.submissions));
}

export function missionRoundComplete(mission: SecretMissionRound): boolean {
  return missingCards(mission).length === 0;
}

export function closeMissionRound(
  mission: SecretMissionRound,
  state: GameState,
  config: GameConfig,
  players: Player[]
): GameState {
  if (mission.closed) {
    throw new RulesError('BALLOT_CLOSED', 'Mission already resolved');
  }
  if (state.phase !== 'mission' || state.round !== mission.round) {
    throw new RulesError('PHASE', 'Mission round does not match the live phase');
  }
  const missing = missingCards(mission);
  if (missing.length > 0) {
    throw new RulesError('CARD_MISSING', `Missing cards from seats ${missing.join(', ')}`);
  }

  const cards = mission.team.map((seatId) => mission.submissions[seatId]);
  return executeMission(state, cards, config, players);
}
