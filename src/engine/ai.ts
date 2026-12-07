import type { Persona, Player } from '../types/avalon';
import { ROLE_SIDE } from '../types/avalon';
import type { GameActionEvent, GameState, PrivateFact } from '../types/game';
import { personaForSeat } from './persona';

// ── 1. Initialization ─────────────────────────────────────

/**
 * Trust is a value from 0.0 (enemy) to 1.0 (ally). 0.5 is neutral.
 *
 * The matrix is a belief derived only from legal private knowledge (own role,
 * own night vision). It never consults another seat's true role.
 */
export function initializeTrustMatrix(players: Player[]): number[][] {
  const count = players.length;
  const matrix: number[][] = Array(count)
    .fill(0)
    .map(() => Array(count).fill(0.5));

  for (const viewer of players) {
    matrix[viewer.id][viewer.id] = 1.0; // Trust self fully

    for (const target of players) {
      if (target.id === viewer.id) continue;

      const label = viewer.visibleLabels[target.id];

      if (viewer.role === 'merlin') {
        if (label === '邪惡 (Evil)') {
          matrix[viewer.id][target.id] = 0.0; // Merlin legally saw this evil
        }
      } else if (viewer.role === 'percival') {
        if (label === '梅林？ (Merlin?)') {
          matrix[viewer.id][target.id] = 0.8; // Merlin or Morgana
        }
      } else if (ROLE_SIDE[viewer.role] === 'evil') {
        // Evil seats legally see their allies (except Oberon/Mordred cases).
        matrix[viewer.id][target.id] = label === '同伴 (Ally)' ? 1.0 : 0.0;
      }
    }
  }

  return matrix;
}

// ── 2. Dynamics (Updates) ────────────────────────────────

function hasConfirmedFact(
  privateFacts: Record<number, PrivateFact[]> | undefined,
  viewerId: number,
  targetId: number
): boolean {
  return (privateFacts?.[viewerId] ?? []).some(
    (fact) => fact.kind === 'lake' && fact.targetId === targetId
  );
}

/**
 * Update beliefs from public mission outcomes only. Never reads another seat's
 * role; a viewer's own side decides whether the viewer reasons about the
 * mission at all. Confirmed Lake facts are locked and survive later updates.
 */
export function applyActionToTrustMatrix(
  matrix: number[][],
  action: GameActionEvent,
  players: Player[],
  privateFacts?: Record<number, PrivateFact[]>
): number[][] {
  const newMatrix = matrix.map((row) => [...row]);

  if (action.type !== 'mission') return newMatrix;

  const { team, fails } = action;

  for (const viewer of players) {
    if (ROLE_SIDE[viewer.role] === 'evil') continue; // own side only

    const amIOnTeam = team.includes(viewer.id);

    for (const memberId of team) {
      if (memberId === viewer.id) continue;
      if (hasConfirmedFact(privateFacts, viewer.id, memberId)) continue;

      const current = newMatrix[viewer.id][memberId] ?? 0.5;

      if (fails > 0) {
        newMatrix[viewer.id][memberId] =
          amIOnTeam && team.length === 2 && fails === 1
            ? 0.0 // Two-person mission with one fail: the partner must be evil.
            : Math.max(0.0, current - 0.3);
      } else {
        newMatrix[viewer.id][memberId] = Math.min(1.0, current + 0.15);
      }
    }
  }

  return newMatrix;
}

// ── 3. Behaviors ─────────────────────────────────────────
/**
 * How much one public claim moves a viewer's public trust belief. Cautious
 * personas take an accusation more seriously; bold personas discount it.
 */
function publicClaimWeight(viewerId: number, players: Player[]): number {
  const viewer = players.find((player) => player.id === viewerId);
  const persona = viewer?.persona ?? personaForSeat(viewerId);
  const raw = 0.2 + 0.1 * persona.caution - 0.12 * persona.boldness;
  return Math.min(0.3, Math.max(0.05, raw));
}

/**
 * Apply a structured public accusation/defense to public trust beliefs only.
 * Roles, sides and private facts are never consulted. The actor, the target
 * and viewers with a locked legal belief (0 or 1) or a confirmed Lake fact do
 * not move, so legal knowledge cannot be overridden by table talk.
 */
export function applyPublicClaimToTrustMatrix(
  matrix: number[][],
  claim: { actorId: number; targetId: number; kind: 'accuse' | 'defend' },
  players: Player[],
  privateFacts?: Record<number, PrivateFact[]>
): number[][] {
  const newMatrix = matrix.map((row) => [...row]);

  for (const viewer of players) {
    if (viewer.id === claim.actorId || viewer.id === claim.targetId) continue;
    if (hasConfirmedFact(privateFacts, viewer.id, claim.targetId)) continue;

    const current = newMatrix[viewer.id]?.[claim.targetId];
    if (current === undefined) continue;
    // 0 or 1 is legal knowledge (own side vision or a Lake confirmation).
    if (current <= 0 || current >= 1) continue;

    const delta = publicClaimWeight(viewer.id, players);
    const next = claim.kind === 'accuse' ? current - delta : current + delta;
    // Exact 0 and 1 are reserved for authorized legal knowledge. Public
    // belief is probabilistic and always stays inside the open interval.
    newMatrix[viewer.id][claim.targetId] = Math.min(0.99, Math.max(0.01, next));
  }

  return newMatrix;
}

// ── 3. Behaviors ─────────────────────────────────────────

export function aiProposeTeam(state: GameState, leaderId: number, countToPick: number): number[] {
  const viewerTrust = state.trustMatrix?.[leaderId] ?? [];
  const eliminated = new Set(state.eliminatedSeats ?? []);

  const sortedByTrust = viewerTrust
    .map((score, id) => ({ id, score: score ?? 0.5 }))
    .filter((entry) => !eliminated.has(entry.id))
    .sort((a, b) => b.score - a.score || a.id - b.id);

  return sortedByTrust.slice(0, countToPick).map((entry) => entry.id);
}

export function aiVote(
  state: GameState,
  voter: Player,
  proposedTeam: number[],
  persona: Persona = personaForSeat(voter.id)
): boolean {
  if (state.rejectCount === 4 && ROLE_SIDE[voter.role] === 'good') {
    return true; // Auto-approve to prevent game loss for Good
  }

  const row = state.trustMatrix?.[voter.id] ?? [];

  if (ROLE_SIDE[voter.role] === 'good') {
    const trustSum = proposedTeam.reduce((sum, id) => sum + (row[id] ?? 0.5), 0);
    const avgTrust = proposedTeam.length > 0 ? trustSum / proposedTeam.length : 0.5;
    // Cautious personas demand more evidence; bold personas take more risk.
    const threshold = 0.5 + persona.caution * 0.1;
    return avgTrust >= threshold;
  }

  // Evil seats approve when a legally known ally (including self) is on it.
  return proposedTeam.some((id) => id === voter.id || (row[id] ?? 0.5) >= 1.0);
}

export function aiPlayCard(
  state: GameState,
  aiPlayer: Player,
  persona: Persona = personaForSeat(aiPlayer.id)
): 'success' | 'fail' {
  if (ROLE_SIDE[aiPlayer.role] === 'good') return 'success';

  if (state.evilWins >= 2) return 'fail';

  const row = state.trustMatrix?.[aiPlayer.id] ?? [];
  const alliesOnTeam = state.proposedTeam.filter(
    (id) => id !== aiPlayer.id && (row[id] ?? 0.5) >= 1.0
  );

  // Alone on an early mission: a cautious schemer lays low with a success.
  if (alliesOnTeam.length === 0 && state.round < 2 && persona.caution >= 0.5) {
    return 'success';
  }

  return 'fail';
}

/**
 * Assassination fallback using only legal information: the assassin's own
 * identity and the allies it legally sees. It never reads true roles.
 */
export function aiAssassinate(
  _state: GameState,
  assassin: Player,
  players: Player[],
  persona: Persona = personaForSeat(assassin.id)
): number {
  const knownAllies = new Set(
    Object.entries(assassin.visibleLabels)
      .filter(([, label]) => label === '同伴 (Ally)')
      .map(([id]) => Number(id))
  );

  const candidates = players
    .filter(
      (p) =>
        p.id !== assassin.id &&
        !knownAllies.has(p.id) &&
        !(_state.eliminatedSeats ?? []).includes(p.id)
    )
    .map((p) => p.id)
    .sort((a, b) => a - b);

  if (candidates.length === 0) {
    // Every other seat is a known ally: any non-self target is still legal.
    return players
      .filter(
        (p) => p.id !== assassin.id && !(_state.eliminatedSeats ?? []).includes(p.id)
      )
      .map((p) => p.id)
      .sort((a, b) => a - b)[0] ?? -1;
  }

  const index = Math.min(candidates.length - 1, Math.floor(persona.boldness * candidates.length));
  return candidates[index];
}
