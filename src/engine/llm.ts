import type { Player } from '../types/avalon';
import { ROLE_LABELS } from '../types/avalon';
import type { GameState, LlmAction, SeatContext } from '../types/game';
import { MISSION_SIZES } from '../types/game';
import { createPublicSnapshot, createSeatContext } from './context';

export interface LLMResponse {
  thoughts: string;
  chat: string | null;
  action: {
    vote?: boolean;
    propose?: number[];
    mission?: 'success' | 'fail';
    assassinate?: number;
  };
}

/** The exact object handed to a provider transport for one seat. */
export interface LlmRequestPayload {
  seatId: number;
  action: LlmAction;
  model: string;
  prompt: string;
  route: 'live';
}

// Robust JSON parser to strip markdown wrappers like ```json
export function parseRobustJson<T>(text: string): T {
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  return JSON.parse(cleaned) as T;
}

const SIDE_LABEL = {
  good: '正義 (Good)',
  evil: '邪惡 (Evil)',
} as const;

const PHASE_LABEL: Record<string, string> = {
  proposing: '提名隊伍',
  voting: '投票',
  mission: '任務',
  lake: '湖中女神',
  assassination: '刺殺',
  finished: '結束',
};

function actionRequirement(context: SeatContext, action: LlmAction): string {
  const snapshot = context.public;
  const playerCount = snapshot.players.length;

  if (action === 'propose') {
    const required = MISSION_SIZES[playerCount]?.[snapshot.round] ?? 2;
    return `你的回合，必須提名 ${required} 名隊員。以 \`action.propose\` 回傳玩家 ID 陣列。合法 ID：${snapshot.players
      .map((p) => `${p.name}=${p.id}`)
      .join(', ')}。`;
  }

  if (action === 'vote') {
    const teamNames = snapshot.proposedTeam
      .map((id) => snapshot.players.find((p) => p.id === id)?.name ?? `玩家 ${id}`)
      .join(', ');
    return `目前提案隊伍：[${teamNames}]。你必須投票。以 \`action.vote\` 回傳 true（贊成）或 false（反對）。連續 5 次否決則邪惡獲勝；目前否決次數 ${snapshot.rejectCount}。`;
  }

  if (action === 'mission') {
    const forbidden = context.side === 'good' ? '你是正義陣營，只能打出 "success"。' : '你是邪惡陣營，可打 "success" 或 "fail"。';
    return `你在任務隊伍中，必須秘密打出一張任務卡。以 \`action.mission\` 回傳 "success" 或 "fail"。${forbidden}`;
  }

  const targets = snapshot.players
    .filter((p) => p.id !== context.seatId)
    .map((p) => `${p.name}=${p.id}`)
    .join(', ');
  return `正義即將完成第三次任務。你是刺客，必須指認梅林。以 \`action.assassinate\` 回傳一名玩家的 ID。合法目標：${targets}。`;
}

/**
 * Seat-scoped prompt. The provider sees exactly one seat's role, legal night
 * vision, private facts, trust beliefs, compact memory, persona and the frozen
 * public snapshot. No other seat's hidden data is present.
 */
export function buildSeatPrompt(context: SeatContext, action: LlmAction): string {
  const snapshot = context.public;

  const vision = context.visible.length
    ? context.visible.map((seen) => `- ${seen.name}: ${seen.label}`).join('\n')
    : '你在夜晚沒有看到任何人，只能靠推理。';

  const privateFacts = context.privateFacts.length
    ? context.privateFacts
        .map(
          (fact) =>
            `- 湖中女神查驗：${snapshot.players.find((p) => p.id === fact.targetId)?.name ?? fact.targetId} 是${
              fact.allegiance === 'good' ? '正義' : '邪惡'
            }（第 ${fact.round + 1} 回合）`
        )
        .join('\n')
    : '（無額外私下確認的事實）';

  const trust = context.trust
    .map((entry) => `${entry.name}: ${entry.score.toFixed(2)} (0=敵視, 0.5=中立, 1=信任)`)
    .join('\n');

  const memory = context.memory.length ? context.memory.map((line) => `- ${line}`).join('\n') : '（尚無）';

  const history = snapshot.history
    .slice(-5)
    .map((event) => `- ${JSON.stringify(event)}`)
    .join('\n');

  const chat = snapshot.chat.length
    ? snapshot.chat
        .map((message) => {
          const sender =
            message.senderId === 'system'
              ? 'System'
              : snapshot.players.find((p) => p.id === message.senderId)?.name ?? `玩家 ${message.senderId}`;
          return `[${sender}]: ${message.text}`;
        })
        .join('\n')
    : '（尚無對話）';

  const publicClaimLines = snapshot.publicClaims.length
    ? snapshot.publicClaims
        .map((claim) => {
          const actor = context.public.players.find((p) => p.id === claim.actorId)?.name ?? `玩家 ${claim.actorId}`;
          const target = context.public.players.find((p) => p.id === claim.targetId)?.name ?? `玩家 ${claim.targetId}`;
          const verb = claim.kind === 'accuse' ? '公開指控' : '公開辯護';
          return `- 第 ${claim.round + 1} 回合：${actor} ${verb} ${target}（公開表態，不是已證實事實）`;
        })
        .join('\n')
    : '（尚無公開指控或辯護）';

  return `
You are playing the social deduction game Avalon as ONE seat.
You only receive your own hidden information plus the public table. You do not know any other seat's role, side, private facts or memory, and you must not assume them.

SEAT: ${context.seatId} (${context.name})
YOUR ROLE: ${ROLE_LABELS[context.role]}
YOUR FACTION: ${SIDE_LABEL[context.side]}
YOUR PERSONA: ${context.persona.name} — ${context.persona.speech}. Persona only changes voice and preference, never what you are allowed to know.

LEGAL NIGHT VISION:
${vision}

YOUR PRIVATE FACTS:
${privateFacts}

YOUR TRUST BELIEFS:
${trust}

YOUR COMPACT MEMORY:
${memory}

PUBLIC TABLE (frozen snapshot):
Phase: ${snapshot.phase} (${PHASE_LABEL[snapshot.phase] ?? snapshot.phase})
Round: ${snapshot.round + 1}
Good Wins: ${snapshot.goodWins}, Evil Wins: ${snapshot.evilWins}
Consecutive Rejects: ${snapshot.rejectCount}/5
Current Team: [${snapshot.proposedTeam
    .map((id) => snapshot.players.find((p) => p.id === id)?.name ?? id)
    .join(', ')}]
Mission Results: ${snapshot.missionResults.join(', ')}
Lake Holder: ${snapshot.lakeHolder ?? 'disabled'}; Inspected: [${snapshot.lakeHistory.join(', ')}]

PUBLIC CLAIMS (table statements, not confirmed facts):
${publicClaimLines}

PUBLIC LOG:
${history || '（尚無）'}

RECENT CHAT:
${chat}

CHAT RULES:
1. Speak in Traditional Chinese (繁體中文), 1-2 sentences, like a player at a table.
2. Stay inside the persona voice. Never claim knowledge you were not given.
3. Evil seats may bluff; Good seats reason from their legal view only.
4. Return null for chat if staying silent is better.

ACTION REQUIRED:
${actionRequirement(context, action)}

OUTPUT FORMAT:
Return strictly JSON with no markdown:
{
  "thoughts": "your private reasoning",
  "chat": "public line or null",
  "action": { "vote": boolean | "propose": [number] | "mission": "success" | "fail" | "assassinate": number }
}
`;
}

/**
 * Backwards-compatible single-seat builder used by existing engine tests. It
 * now routes through the authorized seat context, so it cannot leak other
 * seats' hidden data either.
 */
export function buildSinglePrompt(
  player: Player,
  state: GameState,
  actionRequired: LlmAction,
  allPlayers: Player[]
): string {
  const snapshot = createPublicSnapshot(state, allPlayers);
  const context = createSeatContext(player.id, state, allPlayers, snapshot);
  return buildSeatPrompt(context, actionRequired);
}
