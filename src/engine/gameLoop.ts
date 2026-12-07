import type { GameConfig, Player, Side } from '../types/avalon';
import type { GameState, GameActionEvent, PublicClaim, PublicClaimKind } from '../types/game';
import { MISSION_SIZES, requiresTwoFails } from '../types/game';
import { RulesError } from './errors';
import { shouldTriggerLake } from './lake';
import {
  initializeTrustMatrix,
  applyActionToTrustMatrix,
  applyPublicClaimToTrustMatrix,
} from './ai';

let matchSequence = 0;

function nextMatchId(): string {
  matchSequence += 1;
  return `match-${Date.now().toString(36)}-${matchSequence}`;
}

const CANONICAL_SEAT_KEY = /^(0|[1-9]\d*)$/;

/** A canonical decimal seat key, or null for aliases such as "00"/"04". */
export function canonicalSeatId(key: string): number | null {
  if (!CANONICAL_SEAT_KEY.test(key)) return null;
  const id = Number(key);
  return Number.isInteger(id) ? id : null;
}

export function sameSeats(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((seatId, index) => seatId === b[index]);
}

/** Active council seats: present in the match and not eliminated. */
export function activeSeatIds(
  playerCount: number,
  eliminatedSeats: readonly number[] = []
): number[] {
  const eliminated = new Set(eliminatedSeats);
  return Array.from({ length: playerCount }, (_, seatId) => seatId).filter(
    (seatId) => !eliminated.has(seatId)
  );
}

export function isEliminated(state: GameState, seatId: number): boolean {
  return (state.eliminatedSeats ?? []).includes(seatId);
}

function nextActiveLeader(
  playerCount: number,
  current: number,
  eliminatedSeats: readonly number[]
): number {
  const active = activeSeatIds(playerCount, eliminatedSeats);
  if (active.length === 0) return current;
  for (let offset = 1; offset <= playerCount; offset += 1) {
    const candidate = (current + offset) % playerCount;
    if (active.includes(candidate)) return candidate;
  }
  return active[0];
}

/** Research-only: mark seats as spectators without deleting their records. */
export function eliminateSeats(state: GameState, seatIds: readonly number[]): GameState {
  const next = new Set(state.eliminatedSeats ?? []);
  for (const seatId of seatIds) {
    if (Number.isInteger(seatId)) next.add(seatId);
  }
  return {
    ...state,
    eliminatedSeats: [...next].sort((left, right) => left - right),
  };
}

/** Research-only terminal reason, kept distinct from the winner. */
export function finishGame(state: GameState, winner: Side, reason: string): GameState {
  return { ...state, phase: 'finished', winner, endReason: reason };
}

/** Real matches always carry a non-empty identity; synthetic states must too. */
export function matchIdOf(state: GameState): string {
  if (typeof state.matchId !== 'string' || state.matchId.length === 0) {
    throw new RulesError('PHASE', 'A non-empty match identity is required');
  }
  return state.matchId;
}

export function createInitialGameState(
  config: GameConfig,
  players: Player[],
  random: () => number = Math.random
): GameState {
  const leaderIndex = Math.floor(random() * config.playerCount);

  return {
    matchId: nextMatchId(),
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
    eliminatedSeats: [],
    endReason: null,
    gameHistory: [],
    trustMatrix: initializeTrustMatrix(players),
    chatHistory: [],
    publicClaims: [],
    // Every new match starts with no seat-private knowledge.
    privateFacts: {},
  };
}

// ── Transitions ────────────────────────────────────────

export interface PublicClaimInput {
  kind: PublicClaimKind;
  actorId: number;
  targetId: number;
}

/** Public, role-free wording for a structured claim. */
export function formatPublicClaim(claim: PublicClaim, players: Player[]): string {
  const nameOf = (id: number) => players.find((player) => player.id === id)?.name ?? `玩家 ${id}`;
  return claim.kind === 'accuse'
    ? `${nameOf(claim.actorId)} 公開指控 ${nameOf(claim.targetId)}`
    : `${nameOf(claim.actorId)} 公開為 ${nameOf(claim.targetId)} 辯護`;
}

/**
 * Record one structured public accusation/defense. This is the only entry
 * point for table talk that moves AI trust. It validates seat names only and
 * never reads or writes roles, sides or private facts.
 */
export function recordPublicClaim(
  state: GameState,
  input: PublicClaimInput,
  players: Player[]
): GameState {
  if (!input || typeof input !== 'object') {
    throw new RulesError('CLAIM_INVALID', 'A public claim must be an object');
  }
  const { kind, actorId, targetId } = input;
  if (kind !== 'accuse' && kind !== 'defend') {
    throw new RulesError('CLAIM_INVALID', `Invalid public claim kind: ${String(kind)}`);
  }
  if (!Number.isInteger(actorId) || !players.some((player) => player.id === actorId)) {
    throw new RulesError('CLAIM_UNKNOWN', `Seat ${String(actorId)} is not at this table`);
  }
  if (!Number.isInteger(targetId) || !players.some((player) => player.id === targetId)) {
    throw new RulesError('CLAIM_UNKNOWN', `Seat ${String(targetId)} is not at this table`);
  }
  if (targetId === actorId) {
    throw new RulesError('CLAIM_SELF', 'A seat cannot accuse or defend itself');
  }

  const claim: PublicClaim = Object.freeze({
    id: `claim-${state.matchId || 'match'}-${(state.publicClaims?.length ?? 0) + 1}`,
    round: state.round,
    actorId,
    kind,
    targetId,
    text: '',
  });
  const withText: PublicClaim = Object.freeze({
    ...claim,
    text: formatPublicClaim(claim, players),
  });

  const trustMatrix = applyPublicClaimToTrustMatrix(
    state.trustMatrix,
    withText,
    players,
    state.privateFacts
  );

  return {
    ...state,
    publicClaims: [...(state.publicClaims ?? []), withText],
    trustMatrix,
  };
}

// 1. Propose team -> Voting phase
export function proposeTeam(
  state: GameState,
  teamIds: number[],
  players: Player[],
  actorId: number
): GameState {
  if (state.phase !== 'proposing') {
    throw new RulesError('PHASE', `Cannot propose during ${state.phase}`);
  }
  if (!Number.isInteger(actorId) || actorId !== state.leaderIndex) {
    throw new RulesError('ACTOR', `Seat ${actorId} is not the leader (${state.leaderIndex})`);
  }
  if (isEliminated(state, actorId)) {
    throw new RulesError('ACTOR', `Seat ${actorId} is a spectator`);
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
    if (isEliminated(state, id)) {
      throw new RulesError('TEAM_UNKNOWN', `Seat ${id} is a spectator`);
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

  if (!votes || typeof votes !== 'object') {
    throw new RulesError('VOTE_INVALID', 'Votes must be a seat-keyed object');
  }

  const seats = activeSeatIds(config.playerCount, state.eliminatedSeats);
  const seatSet = new Set(seats);
  const normalized: Record<number, boolean> = {};
  const seen = new Set<number>();
  for (const [key, value] of Object.entries(votes)) {
    const seatId = canonicalSeatId(key);
    if (seatId === null) {
      const alias = Number(key);
      if (Number.isInteger(alias) && seen.has(alias)) {
        throw new RulesError('VOTE_DUPLICATE', `Seat ${alias} voted more than once`);
      }
      throw new RulesError('VOTE_UNKNOWN', `Seat ${key} is not a canonical seat at this table`);
    }
    if (!seatSet.has(seatId)) {
      throw new RulesError('VOTE_UNKNOWN', `Seat ${key} is not a canonical seat at this table`);
    }
    if (seen.has(seatId)) {
      throw new RulesError('VOTE_DUPLICATE', `Seat ${seatId} voted more than once`);
    }
    if (typeof value !== 'boolean') {
      throw new RulesError('VOTE_INVALID', `Vote for seat ${key} must be boolean`);
    }
    seen.add(seatId);
    normalized[seatId] = value;
  }
  for (const seatId of seats) {
    if (!seen.has(seatId)) {
      throw new RulesError('VOTE_MISSING', `Seat ${seatId} has not voted`);
    }
  }

  const action: GameActionEvent = {
    type: 'vote',
    round: state.round,
    proposedTeam: [...state.proposedTeam],
    votes: { ...normalized },
  };
  const trustMatrix = applyActionToTrustMatrix(
    state.trustMatrix,
    action,
    players,
    state.privateFacts
  );
  const gameHistory = [...state.gameHistory, action];

  const approveCount = Object.values(normalized).filter((v) => v).length;
  const rejectCount = Object.values(normalized).filter((v) => !v).length;
  const isApproved = approveCount > rejectCount;

  if (isApproved) {
    // Mission approved, go to mission phase
    return { ...state, votes: normalized, phase: 'mission', missionCards: [], gameHistory, trustMatrix };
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
      votes: normalized,
      rejectCount: newRejectCount,
      missionResults: newResults,
      evilWins,
      gameHistory,
      trustMatrix,
    };

    if (nextState.rejectCount >= 5) {
      nextState.phase = 'finished';
      nextState.winner = 'evil';
      nextState.endReason = 'rejects';
    }
    return nextState;
  }

  // Advance leader, stay in proposing
  return {
    ...state,
    votes: normalized,
    rejectCount: newRejectCount,
    leaderIndex: nextActiveLeader(
      config.playerCount,
      state.leaderIndex,
      state.eliminatedSeats
    ),
    phase: 'proposing',
    proposedTeam: [],
    gameHistory,
    trustMatrix,
  };
}

// 3. Execute mission -> RoundEnd phase
export function executeMission(
  state: GameState,
  submissions: Record<number, 'success' | 'fail'>,
  config: GameConfig,
  players: Player[]
): GameState {
  if (state.phase !== 'mission') {
    throw new RulesError('PHASE', `Cannot execute a mission during ${state.phase}`);
  }
  const team = state.proposedTeam;
  if (!Array.isArray(team) || team.length === 0) {
    throw new RulesError('PHASE', 'No approved team to execute');
  }
  if (new Set(team).size !== team.length) {
    throw new RulesError('TEAM_DUPLICATE', 'Approved team contains duplicate seat ids');
  }
  for (const seatId of team) {
    if (!Number.isInteger(seatId) || !players.some((p) => p.id === seatId)) {
      throw new RulesError('TEAM_UNKNOWN', `Seat ${seatId} is not at this table`);
    }
  }
  if (!submissions || typeof submissions !== 'object' || Array.isArray(submissions)) {
    throw new RulesError('CARD_INVALID', 'Mission cards must be keyed by seat');
  }

  const teamSet = new Set(team);
  const normalized: Record<number, 'success' | 'fail'> = {};
  const seen = new Set<number>();
  for (const [key, card] of Object.entries(submissions)) {
    const seatId = canonicalSeatId(key);
    if (seatId === null) {
      const alias = Number(key);
      if (Number.isInteger(alias) && seen.has(alias)) {
        throw new RulesError('CARD_DUPLICATE', `Seat ${alias} played more than one card`);
      }
      throw new RulesError('CARD_UNKNOWN', `Seat ${key} is not a canonical mission member`);
    }
    if (!teamSet.has(seatId)) {
      throw new RulesError('CARD_UNKNOWN', `Seat ${seatId} is not on this mission`);
    }
    if (seen.has(seatId)) {
      throw new RulesError('CARD_DUPLICATE', `Seat ${seatId} played more than one card`);
    }
    if (card !== 'success' && card !== 'fail') {
      throw new RulesError('CARD_INVALID', `Invalid mission card: ${String(card)}`);
    }
    const player = players.find((p) => p.id === seatId);
    if (!player) {
      throw new RulesError('TEAM_UNKNOWN', `Seat ${seatId} is not at this table`);
    }
    if (player.side === 'good' && card === 'fail') {
      throw new RulesError('GOOD_ONLY_SUCCESS', `Good seat ${player.id} cannot play fail`);
    }
    seen.add(seatId);
    normalized[seatId] = card;
  }
  const missing = team.filter((seatId) => !seen.has(seatId));
  if (missing.length > 0) {
    throw new RulesError('CARD_MISSING', `Missing cards from seats ${missing.join(', ')}`);
  }

  const cards = team.map((seatId) => normalized[seatId]);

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

  const winner = checkWinCondition(nextState, config);
  // Evil's third mission fail is terminal. A third Good success is not:
  // resolveRound() opens the Assassin's final attempt when one is alive.
  if (winner === 'evil') {
    return finishGame(nextState, 'evil', 'evil_missions');
  }

  return resolveRound(nextState, config, players);
}

// 4. Resolve round -> Lake OR next Proposing phase
export function resolveRound(state: GameState, config: GameConfig, players: Player[]): GameState {
  const nextRound = state.round + 1;
  const nextLeader = nextActiveLeader(
    config.playerCount,
    state.leaderIndex,
    state.eliminatedSeats
  );
  const eliminated = new Set(state.eliminatedSeats ?? []);
  const active = activeSeatIds(config.playerCount, state.eliminatedSeats);
  const victory = config.variant?.victory ?? 'classic';
  const goodTarget = victory === 'short_2_of_5' ? 2 : 3;

  // A dead Lake holder cannot act. Pass the token to the next active seat that
  // has not been inspected; when none is left the Lake simply stops.
  let lakeHolder = state.lakeHolder;
  if (lakeHolder !== null && eliminated.has(lakeHolder)) {
    const ordered = [
      ...active.filter((seatId) => seatId > lakeHolder!),
      ...active.filter((seatId) => seatId <= lakeHolder!),
    ];
    lakeHolder = ordered.find((seatId) => !state.lakeHistory.includes(seatId)) ?? null;
  }
  const lakeTargetExists =
    lakeHolder !== null &&
    active.some(
      (seatId) => seatId !== lakeHolder && !state.lakeHistory.includes(seatId)
    );

  const nextState: GameState = {
    ...state,
    round: nextRound,
    leaderIndex: nextLeader,
    lakeHolder,
    rejectCount: 0,
    proposedTeam: [],
    votes: {},
    missionCards: [],
  };

  if (nextState.evilWins >= 3) {
    nextState.phase = 'finished';
    nextState.winner = 'evil';
    nextState.endReason = 'evil_missions';
  } else if (nextState.goodWins >= goodTarget) {
    const assassinAlive = players.some(
      (p) => p.role === 'assassin' && !eliminated.has(p.id)
    );
    const legalTargets = legalAssassinationTargets(nextState, players);
    if (victory === 'no_assassination') {
      nextState.phase = 'finished';
      nextState.winner = 'good';
      nextState.endReason = 'good_missions';
    } else if (assassinAlive && legalTargets.length > 0) {
      nextState.phase = 'assassination';
    } else {
      nextState.phase = 'finished';
      nextState.winner = 'good';
      nextState.endReason = assassinAlive ? 'no_assassination_target' : 'assassin_dead';
    }
  } else if (
    victory === 'short_2_of_5' &&
    nextRound >= (MISSION_SIZES[config.playerCount]?.length ?? 5)
  ) {
    nextState.phase = 'finished';
    nextState.winner = nextState.goodWins >= 2 ? 'good' : 'evil';
    nextState.endReason = 'short_final';
  } else if (lakeTargetExists && shouldTriggerLake(nextState.round, true)) {
    nextState.phase = 'lake';
  } else {
    nextState.phase = 'proposing';
  }

  return nextState;
}

/** Living, non-eliminated seats the Assassin may legally target. */
export function legalAssassinationTargets(state: GameState, players: Player[]): number[] {
  const eliminated = new Set(state.eliminatedSeats ?? []);
  const assassin = players.find((player) => player.role === 'assassin');
  return players
    .filter(
      (player) =>
        player.id !== assassin?.id && !eliminated.has(player.id)
    )
    .map((player) => player.id)
    .sort((left, right) => left - right);
}

// 5. Assassination Phase Resolution
export function resolveAssassination(
  state: GameState,
  targetId: number,
  players: Player[],
  actorId: number
): GameState {
  if (state.phase !== 'assassination') {
    throw new RulesError('PHASE', `Cannot assassinate during ${state.phase}`);
  }

  const assassin = players.find((p) => p.role === 'assassin');
  if (!assassin) {
    throw new RulesError('TARGET_INVALID', 'No Assassin is alive at this table');
  }
  if (!Number.isInteger(actorId) || actorId !== assassin.id) {
    throw new RulesError('ACTOR', `Seat ${actorId} is not the Assassin (${assassin.id})`);
  }
  if (!Number.isInteger(targetId)) {
    throw new RulesError('TARGET_INVALID', `Seat ${String(targetId)} is not a canonical target`);
  }
  if (targetId === assassin.id) {
    throw new RulesError('TARGET_SELF', 'The Assassin cannot target itself');
  }
  const target = players.find((p) => p.id === targetId);
  if (!target) {
    throw new RulesError('TARGET_INVALID', `Seat ${targetId} is not at this table`);
  }
  if ((state.eliminatedSeats ?? []).includes(targetId)) {
    throw new RulesError('TARGET_INVALID', `Seat ${targetId} is already out of the game`);
  }
  if ((state.eliminatedSeats ?? []).includes(assassin.id)) {
    throw new RulesError('TARGET_INVALID', 'The Assassin is already out of the game');
  }

  const isMerlin = target.role === 'merlin';

  return {
    ...state,
    phase: 'finished',
    winner: isMerlin ? 'evil' : 'good',
    endReason: isMerlin ? 'assassination' : 'assassination_missed',
  };
}

// ── Utils ──────────────────────────────────────────────
export function checkWinCondition(state: GameState, config?: GameConfig): Side | null {
  const goodTarget = config?.variant?.victory === 'short_2_of_5' ? 2 : 3;
  if (state.goodWins >= goodTarget) return 'good';
  if (state.evilWins >= 3) return 'evil';
  return null;
}
