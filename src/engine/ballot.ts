import type { GameConfig, Player } from '../types/avalon';
import type { GameState, PublicSnapshot } from '../types/game';
import { RulesError } from './errors';
import { createPublicSnapshot } from './context';
import { canonicalSeatId, executeMission, matchIdOf, sameSeats, submitVotes } from './gameLoop';

/**
 * A frozen, simultaneous secret ballot. Every voter sees the same immutable
 * public snapshot; nothing is published until every seat has submitted.
 */
export interface SecretBallot {
  readonly matchId: string;
  readonly round: number;
  readonly leaderId: number;
  readonly rejectCount: number;
  readonly proposedTeam: readonly number[];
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
  if (!Array.isArray(state.proposedTeam) || state.proposedTeam.length === 0) {
    throw new RulesError('PHASE', 'No proposed team to put to a vote');
  }
  if (new Set(state.proposedTeam).size !== state.proposedTeam.length) {
    throw new RulesError('TEAM_DUPLICATE', 'Proposed team contains duplicate seat ids');
  }
  const eliminated = new Set(state.eliminatedSeats ?? []);
  if (state.proposedTeam.some((seatId) => eliminated.has(seatId))) {
    throw new RulesError('TEAM_UNKNOWN', 'A spectator cannot join a ballot team');
  }
  const matchId = matchIdOf(state);
  return Object.freeze({
    matchId,
    round: state.round,
    leaderId: state.leaderIndex,
    rejectCount: state.rejectCount,
    proposedTeam: Object.freeze([...state.proposedTeam]),
    seats: Object.freeze(
      players
        .map((p) => p.id)
        .filter((seatId) => !eliminated.has(seatId))
        .sort((a, b) => a - b)
    ),
    snapshot,
    submissions: Object.freeze({}),
    closed: false,
  });
}

export function castVote(ballot: SecretBallot, seatId: number, approve: boolean): SecretBallot {
  if (ballot.closed) {
    throw new RulesError('BALLOT_CLOSED', 'Ballot already closed; late votes are rejected');
  }
  if (!Number.isInteger(seatId)) {
    throw new RulesError('VOTE_UNKNOWN', `Seat ${String(seatId)} is not a canonical voter`);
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
  if (
    typeof ballot.matchId !== 'string' ||
    ballot.matchId.length === 0 ||
    matchIdOf(state) !== ballot.matchId ||
    state.leaderIndex !== ballot.leaderId ||
    state.rejectCount !== ballot.rejectCount ||
    !sameSeats(state.proposedTeam, ballot.proposedTeam)
  ) {
    throw new RulesError('PHASE', 'Ballot belongs to another match or proposal');
  }

  const seats = [...ballot.seats];
  const seatSet = new Set(seats);
  const submissions: Record<number, boolean> = {};
  const seen = new Set<number>();
  for (const [key, value] of Object.entries(ballot.submissions)) {
    const seatId = canonicalSeatId(key);
    if (seatId === null || !seatSet.has(seatId)) {
      throw new RulesError('VOTE_UNKNOWN', `Seat ${key} is not a canonical voter`);
    }
    if (seen.has(seatId)) {
      throw new RulesError('VOTE_DUPLICATE', `Seat ${seatId} voted more than once`);
    }
    if (typeof value !== 'boolean') {
      throw new RulesError('VOTE_INVALID', `Vote for seat ${key} must be boolean`);
    }
    seen.add(seatId);
    submissions[seatId] = value;
  }
  const missing = seats.filter((seatId) => !seen.has(seatId));
  if (missing.length > 0) {
    throw new RulesError('VOTE_MISSING', `Missing votes from seats ${missing.join(', ')}`);
  }

  return submitVotes(state, submissions, config, players);
}

/**
 * A frozen, simultaneous secret mission. Cards stay unpublished until every
 * team member has submitted; the deterministic engine then resolves them.
 */
export interface SecretMissionRound {
  readonly matchId: string;
  readonly round: number;
  readonly leaderId: number;
  readonly rejectCount: number;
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
  if (!Array.isArray(state.proposedTeam) || state.proposedTeam.length === 0) {
    throw new RulesError('PHASE', 'No approved team to run a mission');
  }
  if (new Set(state.proposedTeam).size !== state.proposedTeam.length) {
    throw new RulesError('TEAM_DUPLICATE', 'Approved team contains duplicate seat ids');
  }
  for (const seatId of state.proposedTeam) {
    if (!Number.isInteger(seatId) || !players.some((p) => p.id === seatId)) {
      throw new RulesError('TEAM_UNKNOWN', `Seat ${seatId} is not at this table`);
    }
    if ((state.eliminatedSeats ?? []).includes(seatId)) {
      throw new RulesError('TEAM_UNKNOWN', `Seat ${seatId} is a spectator`);
    }
  }
  const matchId = matchIdOf(state);
  return Object.freeze({
    matchId,
    round: state.round,
    leaderId: state.leaderIndex,
    rejectCount: state.rejectCount,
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
  if (!Number.isInteger(seatId)) {
    throw new RulesError('CARD_UNKNOWN', `Seat ${String(seatId)} is not a canonical mission member`);
  }
  if (!mission.team.includes(seatId)) {
    throw new RulesError('CARD_UNKNOWN', `Seat ${seatId} is not on this mission`);
  }
  if (card !== 'success' && card !== 'fail') {
    throw new RulesError('CARD_INVALID', `Invalid mission card: ${String(card)}`);
  }
  if (Object.prototype.hasOwnProperty.call(mission.submissions, String(seatId))) {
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
  return mission.team.filter(
    (seatId) => !Object.prototype.hasOwnProperty.call(mission.submissions, String(seatId))
  );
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
  if (
    typeof mission.matchId !== 'string' ||
    mission.matchId.length === 0 ||
    matchIdOf(state) !== mission.matchId ||
    state.leaderIndex !== mission.leaderId ||
    state.rejectCount !== mission.rejectCount ||
    !sameSeats(state.proposedTeam, mission.team)
  ) {
    throw new RulesError('PHASE', 'Mission belongs to another match or proposal');
  }

  const teamSet = new Set(mission.team);
  const submissions: Record<number, 'success' | 'fail'> = {};
  const seen = new Set<number>();
  for (const [key, card] of Object.entries(mission.submissions)) {
    const seatId = canonicalSeatId(key);
    if (seatId === null || !teamSet.has(seatId)) {
      throw new RulesError('CARD_UNKNOWN', `Seat ${key} is not a canonical mission member`);
    }
    if (seen.has(seatId)) {
      throw new RulesError('CARD_DUPLICATE', `Seat ${seatId} played more than one card`);
    }
    if (card !== 'success' && card !== 'fail') {
      throw new RulesError('CARD_INVALID', `Invalid mission card: ${String(card)}`);
    }
    const player = players.find((p) => p.id === seatId);
    if (!player) {
      throw new RulesError('CARD_UNKNOWN', `Seat ${seatId} is not at this table`);
    }
    if (player.side === 'good' && card === 'fail') {
      throw new RulesError('GOOD_ONLY_SUCCESS', `Good seat ${seatId} cannot play fail`);
    }
    seen.add(seatId);
    submissions[seatId] = card;
  }
  const missing = mission.team.filter((seatId) => !seen.has(seatId));
  if (missing.length > 0) {
    throw new RulesError('CARD_MISSING', `Missing cards from seats ${missing.join(', ')}`);
  }

  return executeMission(state, submissions, config, players);
}
