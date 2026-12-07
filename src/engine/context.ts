import type { Persona } from '../types/avalon';
import type {
  GameActionEvent,
  GameState,
  PrivateFact,
  PublicClaim,
  PublicPlayer,
  PublicSnapshot,
  SeatContext,
} from '../types/game';
import type { Player } from '../types/avalon';
import { personaForSeat } from './persona';

function freezeEvent(event: GameActionEvent): GameActionEvent {
  switch (event.type) {
    case 'propose':
      return Object.freeze({ ...event, team: Object.freeze([...event.team]) }) as GameActionEvent;
    case 'vote':
      return Object.freeze({
        ...event,
        proposedTeam: Object.freeze([...event.proposedTeam]),
        votes: Object.freeze({ ...event.votes }),
      }) as GameActionEvent;
    case 'mission':
      return Object.freeze({ ...event, team: Object.freeze([...event.team]) }) as GameActionEvent;
    case 'lake':
      return Object.freeze({ ...event }) as GameActionEvent;
  }

  throw new Error('Unhandled public event');
}

function describePublicEvent(event: GameActionEvent): string {
  switch (event.type) {
    case 'propose':
      return `第 ${event.round + 1} 回合：隊長 ${event.leaderId} 提名 [${event.team.join(', ')}]`;
    case 'vote':
      return `第 ${event.round + 1} 回合：投票結果 ${Object.entries(event.votes)
        .map(([id, yes]) => `${id}=${yes ? '贊成' : '反對'}`)
        .join('、')}`;
    case 'mission':
      return `第 ${event.round + 1} 回合：任務 ${event.successes} 成功 / ${event.fails} 失敗（隊伍 [${event.team.join(', ')}]）`;
    case 'lake':
      return `第 ${event.round + 1} 回合：湖中女神 ${event.holderId} 查驗 ${event.targetId}`;
    default:
      return '已記錄的公開事件';
  }
}

/** Player-facing mission line. Only the already-public aggregate is allowed. */
export function formatPublicMissionLog(
  event: Extract<GameActionEvent, { type: 'mission' }>
): string {
  return `任務結算完畢！成功 ${event.successes} / 失敗 ${event.fails}（隊伍 [${event.team.join(', ')}]）`;
}

/**
 * Build the immutable public table view. It intentionally omits every hidden
 * field (role, side, visibility, trust rows, private facts, unannounced votes,
 * unpublished mission cards).
 */
export function createPublicSnapshot(state: GameState, players: Player[]): PublicSnapshot {
  const publicPlayers: PublicPlayer[] = players
    .map((p) => Object.freeze({ id: p.id, name: p.name, isAI: p.isAI }))
    .sort((a, b) => a.id - b.id);

  const snapshot: PublicSnapshot = {
    round: state.round,
    leaderIndex: state.leaderIndex,
    rejectCount: state.rejectCount,
    goodWins: state.goodWins,
    evilWins: state.evilWins,
    phase: state.phase,
    proposedTeam: Object.freeze([...state.proposedTeam]),
    lakeHolder: state.lakeHolder,
    lakeHistory: Object.freeze([...state.lakeHistory]),
    missionResults: Object.freeze([...state.missionResults]),
    winner: state.winner,
    eliminatedSeats: Object.freeze([...(state.eliminatedSeats ?? [])]),
    endReason: state.endReason ?? null,
    history: Object.freeze(state.gameHistory.map(freezeEvent)),
    chat: Object.freeze(
      state.chatHistory.slice(-8).map((message) =>
        Object.freeze({ senderId: message.senderId, text: message.text })
      )
    ),
    publicClaims: Object.freeze(
      (state.publicClaims ?? [])
        .slice(-8)
        .map((claim) => Object.freeze({ ...claim }) as PublicClaim)
    ),
    players: Object.freeze(publicPlayers),
  };

  return Object.freeze(snapshot);
}

function memoryLines(snapshot: PublicSnapshot, facts: readonly PrivateFact[]): string[] {
  const publicLines = snapshot.history.slice(-4).map(describePublicEvent);
  const privateLines = facts.map(
    (fact) =>
      `湖中女神（第 ${fact.round + 1} 回合，僅你得知）：玩家 ${fact.targetId} 是${
        fact.allegiance === 'good' ? '正義' : '邪惡'
      }`
  );
  return [...publicLines, ...privateLines].slice(-6);
}

/**
 * Assemble only the information this seat is authorized to use. Other seats'
 * roles, sides, visibility, private facts and memories never enter this object.
 */
export function createSeatContext(
  seatId: number,
  state: GameState,
  players: Player[],
  snapshot?: PublicSnapshot,
  personaOverride?: Persona
): SeatContext {
  const player = players.find((p) => p.id === seatId);
  if (!player) throw new Error(`Unknown seat ${seatId}`);

  const publicView = snapshot ?? createPublicSnapshot(state, players);
  const nameById = new Map(publicView.players.map((p) => [p.id, p.name]));
  const facts = Object.freeze([...(state.privateFacts?.[seatId] ?? [])]);

  const visible = Object.freeze(
    Object.entries(player.visibleLabels)
      .filter(([, label]) => label !== '未知 (Unknown)')
      .map(([id, label]) => {
        const numericId = Number(id);
        return Object.freeze({
          id: numericId,
          name: nameById.get(numericId) ?? `玩家 ${numericId}`,
          label,
        });
      })
      .sort((a, b) => a.id - b.id)
  );

  const trustRow = state.trustMatrix?.[seatId] ?? [];
  const trust = Object.freeze(
    publicView.players
      .filter((p) => p.id !== seatId)
      .map((p) => Object.freeze({ id: p.id, name: p.name, score: trustRow[p.id] ?? 0.5 }))
  );

  return Object.freeze({
    seatId,
    name: player.name,
    role: player.role,
    side: player.side,
    persona: personaOverride ?? player.persona ?? personaForSeat(seatId),
    visible,
    trust,
    privateFacts: facts,
    memory: Object.freeze(memoryLines(publicView, facts)),
    public: publicView,
  });
}
