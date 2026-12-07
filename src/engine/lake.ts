import type { Player, Side } from '../types/avalon';
import { ROLE_SIDE } from '../types/avalon';
import type { GameState, GameActionEvent, PrivateFact } from '../types/game';
import { RulesError } from './errors';

/**
 * The Lake of Avalon can be used after round 2, 3, and 4.
 * Internally, rounds are 0-indexed (0=R1, 1=R2, 2=R3, 3=R4, 4=R5).
 * So after round 1, round 2, and round 3.
 */
export function shouldTriggerLake(finishedRoundIndex: number, hasLake: boolean): boolean {
  if (!hasLake) return false;
  // trigger after 2nd, 3rd, 4th rounds (indexes 1, 2, 3)
  return finishedRoundIndex === 2 || finishedRoundIndex === 3 || finishedRoundIndex === 4;
}

export function inspectPlayer(
  state: GameState,
  targetId: number,
  players: Player[],
  actorId: number
): { allegiance: Side; newState: GameState } {
  if (state.phase !== 'lake') {
    throw new RulesError('PHASE', 'Not in lake phase');
  }

  if (state.lakeHolder !== actorId) {
    throw new RulesError('ACTOR', 'Not the lake holder');
  }

  if (state.lakeHistory.includes(targetId) || targetId === state.lakeHolder) {
    throw new RulesError('TARGET_INVALID', 'Invalid lake target'); // already inspected or self
  }
  if ((state.eliminatedSeats ?? []).includes(targetId)) {
    throw new RulesError('TARGET_INVALID', 'Eliminated seats cannot be inspected');
  }
  if ((state.eliminatedSeats ?? []).includes(actorId)) {
    throw new RulesError('ACTOR', 'Eliminated seats cannot hold the Lake');
  }

  const target = players.find((p) => p.id === targetId);
  if (!target) throw new RulesError('TARGET_INVALID', 'Player not found');

  const holder = players.find((p) => p.id === actorId);
  if (!holder) throw new RulesError('TARGET_INVALID', 'Player not found');

  // Standard Avalon: the Lake reveals the target's true side to the holder.
  const allegiance: Side = ROLE_SIDE[target.role];

  // The holder privately learns the target's side; only their own trust row is
  // updated, and the confirmed fact is stored only for the holder's seat.
  const holderSide = ROLE_SIDE[holder.role];
  const trustMatrix = state.trustMatrix.map((row, viewerId) =>
    viewerId === actorId
      ? row.map((score, id) => (id === targetId ? (allegiance === holderSide ? 1 : 0) : score))
      : [...row]
  );

  const previousFacts = state.privateFacts?.[actorId] ?? [];
  const fact: PrivateFact = { kind: 'lake', targetId, allegiance, round: state.round };
  const privateFacts = {
    ...(state.privateFacts ?? {}),
    [actorId]: [...previousFacts, fact],
  };

  const action: GameActionEvent = {
    type: 'lake',
    round: state.round,
    holderId: state.lakeHolder!,
    targetId,
  };

  // Update state: new holder, add to history, back to proposing
  const newState: GameState = {
    ...state,
    lakeHistory: [...state.lakeHistory, targetId],
    lakeHolder: targetId,
    phase: 'proposing',
    gameHistory: [...state.gameHistory, action],
    trustMatrix,
    privateFacts,
  };

  return { allegiance, newState };
}
