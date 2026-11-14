import type { GameConfig, Player } from '../../types/avalon';
import type {
  ChatMessage,
  GameActionEvent,
  GameState,
  QuickReplyOption,
  SeatMemory,
} from '../../types/game';
import { MISSION_SIZES } from '../../types/game';
import { buildPlayerView, createInitialSeatMemories, type PlayerPrivateView } from './privateView';
import { createMulberry32 } from './rng';

export type ProviderId = 'mock-cedar' | 'mock-ember';

export type AgentTaskType =
  | 'propose'
  | 'r1_opener'
  | 'r1_accuse'
  | 'r1_defend'
  | 'r1_vote'
  | 'vote'
  | 'mission'
  | 'assassinate';

export interface AgentTask {
  type: AgentTaskType;
  requiredTeamSize?: number;
  accuserSeatId?: number;
  accusedSeatId?: number;
  accusationReason?: string;
  humanReply?: QuickReplyOption;
}

export interface AgentResponse {
  providerId: ProviderId;
  providerLabel: string;
  seatId: number;
  thoughts: string;
  chat: string | null;
  memoryUpdate?: {
    statement?: string;
    suspicionDelta?: Record<number, number>;
    note?: string;
  };
  action: {
    propose?: number[];
    accuseTargetId?: number;
    accuseReason?: string;
    vote?: boolean;
    mission?: 'success' | 'fail';
    assassinate?: number;
  };
}

export interface AgentProviderAdapter {
  id: ProviderId;
  label: string;
  persona: string;
  respond(view: PlayerPrivateView, task: AgentTask): AgentResponse;
}

function clampSuspicion(val: number): number {
  return Math.max(0.0, Math.min(1.0, Number(val.toFixed(3))));
}

function assertSingleSeatView(view: PlayerPrivateView): void {
  if (!view || typeof view.seatId !== 'number' || typeof view.ownRole !== 'string') {
    throw new Error('Adapter received invalid or non-isolated view');
  }
}

function seatName(view: PlayerPrivateView, seatId: number): string {
  return view.publicPlayers.find((p) => p.seatId === seatId)?.name ?? `Seat-${seatId}`;
}

function formatTeamNames(view: PlayerPrivateView, teamIds: number[]): string {
  return teamIds.map((id) => seatName(view, id)).join('、');
}

function selectLowestSuspicionSeats(
  view: PlayerPrivateView,
  count: number,
  tieBreakOffset: number
): number[] {
  const n = view.publicPlayers.length;
  const candidates = view.publicPlayers.map((p) => ({
    seatId: p.seatId,
    suspicion: p.seatId === view.seatId ? -1 : (view.ownMemory.suspicions[p.seatId] ?? 0.5),
    tieKey: (p.seatId + tieBreakOffset) % n,
  }));

  candidates.sort((a, b) => {
    if (Math.abs(a.suspicion - b.suspicion) > 1e-6) {
      return a.suspicion - b.suspicion;
    }
    return a.tieKey - b.tieKey;
  });

  return candidates.slice(0, count).map((c) => c.seatId);
}

function chooseAccusationTarget(view: PlayerPrivateView): {
  targetSeatId: number;
  reason: string;
} {
  const { leaderIndex, proposedTeam } = view.publicState;
  const leaderName = seatName(view, leaderIndex);
  const teamNames = formatTeamNames(view, proposedTeam);

  // 1. If viewer is Merlin and sees a known evil AI on the proposed team, target that seat using a public framing reason
  if (view.ownRole === 'merlin') {
    const evilOnTeam = proposedTeam.find(
      (id) =>
        id !== view.seatId &&
        view.publicPlayers.find((p) => p.seatId === id)?.isAI &&
        view.knownSeats.some((k) => k.seatId === id && k.label === '邪惡 (Evil)')
    );
    if (evilOnTeam !== undefined) {
      const targetName = seatName(view, evilOnTeam);
      return {
        targetSeatId: evilOnTeam,
        reason: `${leaderName} 在第一輪未經討論就把 ${targetName} 放進 [${teamNames}]，這個入隊位置缺乏公開依據`,
      };
    }
  }

  // 2. Prefer an AI seat on the proposed team (other than self)
  const aiOnTeam = proposedTeam.find(
    (id) => id !== view.seatId && view.publicPlayers.find((p) => p.seatId === id)?.isAI
  );
  if (aiOnTeam !== undefined) {
    const targetName = seatName(view, aiOnTeam);
    if (aiOnTeam === leaderIndex) {
      return {
        targetSeatId: aiOnTeam,
        reason: `隊長 ${targetName} 在首輪直接鎖定 [${teamNames}] 自帶出隊，完全沒有先聽圓桌其他座位的意見`,
      };
    }
    return {
      targetSeatId: aiOnTeam,
      reason: `${targetName} 被隊長 ${leaderName} 直接排進首輪隊伍 [${teamNames}]，但開場發言沒有交代憑什麼值得信任`,
    };
  }

  // 3. Fallback: pick another AI seat off the team
  const otherAi = view.publicPlayers.find((p) => p.isAI && p.seatId !== view.seatId);
  const fallbackId = otherAi ? otherAi.seatId : (view.seatId + 1) % view.publicPlayers.length;
  const targetName = seatName(view, fallbackId);
  return {
    targetSeatId: fallbackId,
    reason: `${targetName} 對首輪提案 [${teamNames}] 的表態太過模糊，像是在刻意迴避責任`,
  };
}

function evaluateVoteFromSuspicion(
  view: PlayerPrivateView,
  extraDelta: Record<number, number>,
  threshold: number
): { approve: boolean; avgSuspicion: number; updatedSuspicions: Record<number, number> } {
  const updated: Record<number, number> = { ...view.ownMemory.suspicions };
  for (const [seatKey, delta] of Object.entries(extraDelta)) {
    const id = Number(seatKey);
    if (id !== view.seatId && updated[id] !== undefined) {
      updated[id] = clampSuspicion(updated[id] + delta);
    }
  }

  const team = view.publicState.proposedTeam;
  if (view.publicState.rejectCount >= 4 && view.ownSide === 'good') {
    return { approve: true, avgSuspicion: 0, updatedSuspicions: updated };
  }

  // Merlin rejects if a known evil seat is on the proposed team
  if (view.ownRole === 'merlin') {
    const hasKnownEvil = team.some((id) =>
      view.knownSeats.some((k) => k.seatId === id && k.label === '邪惡 (Evil)')
    );
    const sum = team.reduce((acc, id) => acc + (updated[id] ?? 0.5), 0);
    const avg = team.length > 0 ? sum / team.length : 0.5;
    return {
      approve: !hasKnownEvil && avg <= threshold,
      avgSuspicion: avg,
      updatedSuspicions: updated,
    };
  }

  // Evil approves in Round 1 if self or known evil ally is on the mission team
  if (view.ownSide === 'evil') {
    const evilOnTeam = team.some(
      (id) =>
        id === view.seatId ||
        view.knownSeats.some((k) => k.seatId === id && k.label === '同伴 (Ally)')
    );
    const sum = team.reduce((acc, id) => acc + (updated[id] ?? 0.5), 0);
    const avg = team.length > 0 ? sum / team.length : 0.5;
    return {
      approve: evilOnTeam,
      avgSuspicion: avg,
      updatedSuspicions: updated,
    };
  }

  const sum = team.reduce((acc, id) => acc + (updated[id] ?? 0.5), 0);
  const avg = team.length > 0 ? sum / team.length : 0.5;
  return {
    approve: avg <= threshold,
    avgSuspicion: avg,
    updatedSuspicions: updated,
  };
}

/**
 * Adapter 1: `mock-cedar` — Cautious, analytical, reasons from proposal structure and vote incentives.
 */
export const mockCedarAdapter: AgentProviderAdapter = {
  id: 'mock-cedar',
  label: 'mock-cedar',
  persona: 'cautious, analytical, reasons from votes and team structure',
  respond(view: PlayerPrivateView, task: AgentTask): AgentResponse {
    assertSingleSeatView(view);
    const { leaderIndex, proposedTeam, round } = view.publicState;
    const leaderName = seatName(view, leaderIndex);
    const teamNames = formatTeamNames(view, proposedTeam);

    if (task.type === 'propose') {
      const size = task.requiredTeamSize ?? 2;
      const team = selectLowestSuspicionSeats(view, size, view.seatId + round);
      const proposedNames = formatTeamNames(view, team);
      const chat = `【謹慎提案】我是 ${view.name}，首輪需要穩定樣本，我提議 [${proposedNames}] 先行測試並觀察各座位的投票分布。`;
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-cedar] 依據個人懷疑度矩陣選出最低風險隊伍: ${ team.join(',') }`,
        chat,
        memoryUpdate: {
          statement: chat,
          note: `R${round + 1} proposed [${team.join(',')}]`,
        },
        action: { propose: team },
      };
    }

    if (task.type === 'r1_opener') {
      const delta: Record<number, number> = {};
      let chat: string;

      if (view.ownRole === 'merlin') {
        const flagged = proposedTeam.find((id) =>
          view.knownSeats.some((k) => k.seatId === id && k.label === '邪惡 (Evil)')
        );
        if (flagged !== undefined) {
          delta[flagged] = 0.1;
          delta[leaderIndex] = 0.08;
          chat = `從結構上看，${leaderName} 提議的 [${teamNames}] 之中，我對 ${seatName(view, flagged)} 的首輪入隊保留懷疑，建議大家謹慎評估。`;
        } else {
          for (const id of proposedTeam) delta[id] = -0.05;
          chat = `就首輪資訊而言，${leaderName} 提出的 [${teamNames}] 配置尚稱平衡，我們可以透過這輪票型檢驗各座位的立場。`;
        }
      } else if (view.ownRole === 'percival') {
        chat = `${leaderName} 排出了 [${teamNames}]，我會仔細觀察誰在第一輪給出有邏輯的引導，再決定是否放行。`;
      } else if (view.ownSide === 'evil') {
        const evilInTeam = proposedTeam.some(
          (id) =>
            id === view.seatId ||
            view.knownSeats.some((k) => k.seatId === id && k.label === '同伴 (Ally)')
        );
        if (evilInTeam) {
          chat = `我認為 ${leaderName} 提議的 [${teamNames}] 作為第一輪測試算是合理，過度否決只會消耗好人的容錯空間。`;
        } else {
          delta[leaderIndex] = 0.08;
          chat = `${leaderName} 的首輪名單 [${teamNames}] 範圍偏窄，未入隊的座位缺乏被驗證的機會，我傾向保守審視。`;
        }
      } else {
        const onTeam = proposedTeam.includes(view.seatId);
        if (onTeam) {
          chat = `感謝 ${leaderName} 將我納入 [${teamNames}]，我是好人陣營，願意在第一輪用任務結果接受全場檢驗。`;
        } else {
          delta[leaderIndex] = 0.05;
          chat = `${leaderName} 提議了 [${teamNames}]，我目前沒有夜視資訊，會根據接下來的詰問與表態決定贊成或反對。`;
        }
      }

      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-cedar] R1 opener for seat ${view.seatId} (${view.ownRole})`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: delta,
          note: `R1 opener delivered on team [${proposedTeam.join(',')}]`,
        },
        action: {},
      };
    }

    if (task.type === 'r1_accuse') {
      const { targetSeatId, reason } = chooseAccusationTarget(view);
      const targetName = seatName(view, targetSeatId);
      const chat = `【點名詰問】我想請教 ${targetName}：${reason}。請在投票前給出合理解釋。`;
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-cedar] Accusing seat ${targetSeatId}: ${reason}`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: { [targetSeatId]: 0.12 },
          note: `Accused seat ${targetSeatId} (${reason})`,
        },
        action: {
          accuseTargetId: targetSeatId,
          accuseReason: reason,
        },
      };
    }

    if (task.type === 'r1_defend') {
      const accuserId = task.accuserSeatId ?? leaderIndex;
      const accuserName = seatName(view, accuserId);
      const chat = `【回應質疑】回應 ${accuserName}：第一輪僅有 2 個名額（[${teamNames}]），現在就用推論定罪言之過早，請看我的投票與任務表現。`;
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-cedar] Defending against seat ${accuserId}`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: { [accuserId]: 0.08 },
          note: `Defended against seat ${accuserId}`,
        },
        action: {},
      };
    }

    if (task.type === 'r1_vote') {
      const reply = task.humanReply;
      const delta: Record<number, number> = {};
      let reactionNote = '';

      if (reply) {
        if (reply.stance === 'support') {
          for (const id of proposedTeam) {
            if (view.ownSide === 'good') delta[id] = -0.06;
          }
          reactionNote = `你 (You) 公開支持了 [${teamNames}]`;
        } else if (reply.stance === 'challenge') {
          const challengedId = reply.targetSeatId ?? leaderIndex;
          if (view.ownSide === 'good') {
            delta[challengedId] = 0.14;
          }
          reactionNote = `你 (You) 點名質疑了 ${seatName(view, challengedId)}`;
        } else {
          delta[0] = 0.06;
          reactionNote = `你 (You) 選擇保持沉默`;
        }
      }

      const { approve, avgSuspicion } = evaluateVoteFromSuspicion(view, delta, 0.51);
      const verdictText = approve ? '投下贊成票' : '投下反對票';
      const chat = `${reactionNote ? `考量到${reactionNote}，` : ''}我對 [${teamNames}] 的平均風險評估為 ${(avgSuspicion * 100).toFixed(0)}%，本輪我決定${verdictText}。`;

      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-cedar] R1 vote=${approve}, avgSuspicion=${avgSuspicion.toFixed(2)}`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: delta,
          note: `R1 vote=${approve} after human stance=${reply?.stance ?? 'none'}`,
        },
        action: { vote: approve },
      };
    }

    if (task.type === 'vote') {
      const { approve, avgSuspicion } = evaluateVoteFromSuspicion(view, {}, 0.51);
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-cedar] Vote=${approve} (avgSuspicion=${avgSuspicion.toFixed(2)})`,
        chat: `依目前票型與懷疑度（${(avgSuspicion * 100).toFixed(0)}%），我對 [${teamNames}] 投${approve ? '贊成' : '反對'}。`,
        action: { vote: approve },
      };
    }

    if (task.type === 'mission') {
      const playCard: 'success' | 'fail' = view.ownSide === 'good' ? 'success' : 'fail';
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-cedar] Mission card=${playCard}`,
        chat: null,
        action: { mission: playCard },
      };
    }

    // assassinate
    const target =
      view.publicPlayers.find(
        (p) =>
          p.seatId !== view.seatId &&
          !view.knownSeats.some((k) => k.seatId === p.seatId && k.label === '同伴 (Ally)')
      )?.seatId ?? 0;
    return {
      providerId: this.id,
      providerLabel: this.label,
      seatId: view.seatId,
      thoughts: `[mock-cedar] Assassinate seat ${target}`,
      chat: `經過整局觀察，我鎖定刺殺 ${seatName(view, target)}！`,
      action: { assassinate: target },
    };
  },
};

/**
 * Adapter 2: `mock-ember` — Bold, confrontational, makes early accusations and pressures table reactions.
 */
export const mockEmberAdapter: AgentProviderAdapter = {
  id: 'mock-ember',
  label: 'mock-ember',
  persona: 'bold, confrontational, makes early accusations',
  respond(view: PlayerPrivateView, task: AgentTask): AgentResponse {
    assertSingleSeatView(view);
    const { leaderIndex, proposedTeam, round } = view.publicState;
    const leaderName = seatName(view, leaderIndex);
    const teamNames = formatTeamNames(view, proposedTeam);

    if (task.type === 'propose') {
      const size = task.requiredTeamSize ?? 2;
      const team = selectLowestSuspicionSeats(view, size, view.seatId + round + 2);
      const proposedNames = formatTeamNames(view, team);
      const chat = `【強勢提案】我是 ${view.name}，首輪不必畏首畏尾，我直接點名 [${proposedNames}] 出任務，誰敢無故反對就報出理由！`;
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-ember] Boldly proposing [${team.join(',')}]`,
        chat,
        memoryUpdate: {
          statement: chat,
          note: `R${round + 1} bold proposal [${team.join(',')}]`,
        },
        action: { propose: team },
      };
    }

    if (task.type === 'r1_opener') {
      const delta: Record<number, number> = {};
      let chat: string;

      if (view.ownRole === 'merlin') {
        const flagged = proposedTeam.find((id) =>
          view.knownSeats.some((k) => k.seatId === id && k.label === '邪惡 (Evil)')
        );
        if (flagged !== undefined) {
          delta[flagged] = 0.15;
          delta[leaderIndex] = 0.1;
          chat = `我直接把話挑明：${leaderName} 這手 [${teamNames}] 問題很大，尤其是 ${seatName(view, flagged)} 進隊讓我非常不安，這輪絕不能輕易放過！`;
        } else {
          for (const id of proposedTeam) delta[id] = -0.06;
          chat = `${leaderName} 點的 [${teamNames}] 我看很乾淨！這輪誰要是帶風向硬擋這組名單，我下一輪第一個懷疑他！`;
        }
      } else if (view.ownSide === 'evil') {
        const evilInTeam = proposedTeam.some(
          (id) =>
            id === view.seatId ||
            view.knownSeats.some((k) => k.seatId === id && k.label === '同伴 (Ally)')
        );
        if (evilInTeam) {
          chat = `[${teamNames}] 是最乾脆的開局組合，第一輪就想投反對拖慢節奏的人，八成心裡有鬼！`;
        } else {
          delta[leaderIndex] = 0.14;
          for (const id of proposedTeam) delta[id] = 0.1;
          chat = `${leaderName} 一上來就私相授受排 [${teamNames}]，完全把其他座位當空氣，這種隊伍我怎麼可能盲投贊成？`;
        }
      } else {
        const onTeam = proposedTeam.includes(view.seatId);
        if (onTeam) {
          chat = `既然 ${leaderName} 點了 [${teamNames}]，我就敢扛下第一輪任務！誰懷疑我大可直接開口！`;
        } else {
          delta[leaderIndex] = 0.1;
          chat = `${leaderName} 把 [${teamNames}] 送上車卻沒給明確理由，被點名的人最好先出來把話說清楚！`;
        }
      }

      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-ember] R1 bold opener for seat ${view.seatId} (${view.ownRole})`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: delta,
          note: `R1 bold opener on [${proposedTeam.join(',')}]`,
        },
        action: {},
      };
    }

    if (task.type === 'r1_accuse') {
      const { targetSeatId, reason } = chooseAccusationTarget(view);
      const targetName = seatName(view, targetSeatId);
      const chat = `【公開指控】我直接點名 ${targetName}！${reason}，你敢不敢對全桌交代你的真實立場？`;
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-ember] Direct accusation against seat ${targetSeatId}: ${reason}`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: { [targetSeatId]: 0.18 },
          note: `Boldly accused seat ${targetSeatId}: ${reason}`,
        },
        action: {
          accuseTargetId: targetSeatId,
          accuseReason: reason,
        },
      };
    }

    if (task.type === 'r1_defend') {
      const accuserId = task.accuserSeatId ?? leaderIndex;
      const accuserName = seatName(view, accuserId);
      const chat = `【強硬反擊】${accuserName} 少在第一輪亂扣帽子！[${teamNames}] 才剛提出來你就急著帶節奏指控我，我看真正想攪渾水的人是你！`;
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-ember] Counter-attacking accuser seat ${accuserId}`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: { [accuserId]: 0.15 },
          note: `Counter-attacked accuser seat ${accuserId}`,
        },
        action: {},
      };
    }

    if (task.type === 'r1_vote') {
      const reply = task.humanReply;
      const delta: Record<number, number> = {};
      let reactionPrefix = '';

      if (reply) {
        if (reply.stance === 'support') {
          for (const id of proposedTeam) {
            if (view.ownSide === 'good') delta[id] = -0.05;
          }
          reactionPrefix = `看到你 (You) 敢站出來力挺 [${teamNames}]，`;
        } else if (reply.stance === 'challenge') {
          const challengedId = reply.targetSeatId ?? leaderIndex;
          if (view.ownSide === 'good') {
            delta[challengedId] = 0.18;
          }
          reactionPrefix = `你 (You) 也站出來質疑 ${seatName(view, challengedId)}，更印證了我的判斷，`;
        } else {
          delta[0] = 0.1;
          reactionPrefix = `你 (You) 在關鍵時刻居然選擇沉默不出聲，`;
        }
      }

      const { approve, avgSuspicion } = evaluateVoteFromSuspicion(view, delta, 0.49);
      const chat = `${reactionPrefix}我對 [${teamNames}] 的懷疑指數是 ${(avgSuspicion * 100).toFixed(0)}%，這票我直接${approve ? '壓贊成' : '壓反對'}！`;

      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-ember] R1 vote=${approve}, avgSuspicion=${avgSuspicion.toFixed(2)}`,
        chat,
        memoryUpdate: {
          statement: chat,
          suspicionDelta: delta,
          note: `R1 vote=${approve} after human stance=${reply?.stance ?? 'none'}`,
        },
        action: { vote: approve },
      };
    }

    if (task.type === 'vote') {
      const { approve, avgSuspicion } = evaluateVoteFromSuspicion(view, {}, 0.49);
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-ember] Vote=${approve} (avgSuspicion=${avgSuspicion.toFixed(2)})`,
        chat: `沒什麼好猶豫的，懷疑度 ${(avgSuspicion * 100).toFixed(0)}%，這局 [${teamNames}] 我投${approve ? '贊成' : '反對'}！`,
        action: { vote: approve },
      };
    }

    if (task.type === 'mission') {
      const playCard: 'success' | 'fail' = view.ownSide === 'good' ? 'success' : 'fail';
      return {
        providerId: this.id,
        providerLabel: this.label,
        seatId: view.seatId,
        thoughts: `[mock-ember] Mission card=${playCard}`,
        chat: null,
        action: { mission: playCard },
      };
    }

    const target =
      view.publicPlayers.find(
        (p) =>
          p.seatId !== view.seatId &&
          !view.knownSeats.some((k) => k.seatId === p.seatId && k.label === '同伴 (Ally)')
      )?.seatId ?? 0;
    return {
      providerId: this.id,
      providerLabel: this.label,
      seatId: view.seatId,
      thoughts: `[mock-ember] Assassinate seat ${target}`,
      chat: `梅林絕對藏在 ${seatName(view, target)} 身上，直接刺殺！`,
      action: { assassinate: target },
    };
  },
};

export const PROVIDER_ADAPTERS: Record<ProviderId, AgentProviderAdapter> = {
  'mock-cedar': mockCedarAdapter,
  'mock-ember': mockEmberAdapter,
};

/**
 * Deterministically assigns each seat to either `mock-cedar` or `mock-ember`
 * from the given seed. Guarantees both adapters are assigned among AI seats (seats > 0).
 */
export function assignSeatAdapters(
  playerCount: number,
  seed: number | null
): Record<number, ProviderId> {
  const effectiveSeed = ((seed ?? 20261115) ^ 0x5f3759df) >>> 0;
  const rng = createMulberry32(effectiveSeed);
  const assignments: Record<number, ProviderId> = {};

  for (let i = 0; i < playerCount; i++) {
    assignments[i] = rng() < 0.5 ? 'mock-cedar' : 'mock-ember';
  }

  // Ensure both mock-cedar and mock-ember are present among AI seats (1..playerCount-1)
  if (playerCount >= 3) {
    const aiSeats = Array.from({ length: playerCount - 1 }, (_, idx) => idx + 1);
    const hasCedar = aiSeats.some((id) => assignments[id] === 'mock-cedar');
    const hasEmber = aiSeats.some((id) => assignments[id] === 'mock-ember');
    if (!hasCedar) assignments[aiSeats[0]] = 'mock-cedar';
    if (!hasEmber) assignments[aiSeats[aiSeats.length - 1]] = 'mock-ember';
  }

  return assignments;
}

function applyMemoryUpdate(
  memories: Record<number, SeatMemory>,
  seatId: number,
  update?: AgentResponse['memoryUpdate']
): Record<number, SeatMemory> {
  if (!update) return memories;
  const prev = memories[seatId] ?? { statements: [], suspicions: {}, notes: [] };
  const nextSuspicions = { ...prev.suspicions };

  if (update.suspicionDelta) {
    for (const [targetKey, delta] of Object.entries(update.suspicionDelta)) {
      const targetId = Number(targetKey);
      if (targetId !== seatId) {
        const base = nextSuspicions[targetId] ?? 0.5;
        nextSuspicions[targetId] = clampSuspicion(base + delta);
      }
    }
  }

  return {
    ...memories,
    [seatId]: {
      statements: update.statement ? [...prev.statements, update.statement] : [...prev.statements],
      suspicions: nextSuspicions,
      notes: update.note ? [...prev.notes, update.note] : [...prev.notes],
    },
  };
}

let deterministicMsgSeq = 1;
function makeChatMessage(
  senderId: number | 'system',
  text: string,
  providerId?: ProviderId,
  providerLabel?: string,
  stage?: ChatMessage['stage']
): ChatMessage {
  return {
    id: `vb-msg-${deterministicMsgSeq++}`,
    senderId,
    text,
    timestamp: 1700000000000 + deterministicMsgSeq,
    providerId,
    providerLabel,
    stage,
  };
}

/**
 * Invokes a single seat's assigned provider adapter using ONLY that seat's isolated `PlayerPrivateView`.
 */
export function invokeSeatAdapter(
  state: GameState,
  players: Player[],
  seatId: number,
  task: AgentTask,
  adapters: Record<ProviderId, AgentProviderAdapter> = PROVIDER_ADAPTERS
): AgentResponse {
  const seatAdapters = state.seatAdapters ?? assignSeatAdapters(players.length, null);
  const providerId = seatAdapters[seatId] ?? 'mock-cedar';
  const adapter = adapters[providerId];
  const isolatedView = buildPlayerView(state, players, seatId);
  return adapter.respond(isolatedView, task);
}

/**
 * Runs an AI leader's proposal in Variant B using only that seat's isolated view.
 */
export function runVariantBProposal(
  state: GameState,
  players: Player[],
  config: GameConfig,
  adapters: Record<ProviderId, AgentProviderAdapter> = PROVIDER_ADAPTERS
): { team: number[]; chatMessage: ChatMessage | null; seatMemories: Record<number, SeatMemory> } {
  const leaderId = state.leaderIndex;
  const requiredSize = MISSION_SIZES[config.playerCount][state.round];
  const baseMemories = state.seatMemories ?? createInitialSeatMemories(players);
  const workingState: GameState = { ...state, seatMemories: baseMemories };

  const resp = invokeSeatAdapter(
    workingState,
    players,
    leaderId,
    { type: 'propose', requiredTeamSize: requiredSize },
    adapters
  );

  const team =
    resp.action.propose && resp.action.propose.length === requiredSize
      ? resp.action.propose
      : Array.from({ length: requiredSize }, (_, i) => (leaderId + i) % config.playerCount);

  const updatedMemories = applyMemoryUpdate(baseMemories, leaderId, resp.memoryUpdate);
  const chatMessage = resp.chat
    ? makeChatMessage(leaderId, resp.chat, resp.providerId, resp.providerLabel, 'proposal')
    : null;

  return { team, chatMessage, seatMemories: updatedMemories };
}

/**
 * Runs the Round 1 pre-vote table-talk exchange (Variant B only):
 * (a) Each AI seat says one opener grounded in public facts or its legal knowledge.
 * (b) One AI accuses a specific player and gives a concrete public reason.
 * (c) The accused player replies.
 * (d) Builds 3 quick-reply buttons for the human player.
 */
export function runRound1TableTalkExchange(
  state: GameState,
  players: Player[],
  config: GameConfig,
  adapters: Record<ProviderId, AgentProviderAdapter> = PROVIDER_ADAPTERS
): GameState {
  let workingState: GameState = {
    ...state,
    seatMemories: state.seatMemories ?? createInitialSeatMemories(players),
    seatAdapters: state.seatAdapters ?? assignSeatAdapters(config.playerCount, null),
    chatHistory: [...state.chatHistory],
  };

  const aiPlayers = players.filter((p) => p.isAI);

  // (a) Each AI seat says one opener grounded in public facts or its legal knowledge
  for (const ai of aiPlayers) {
    const resp = invokeSeatAdapter(workingState, players, ai.id, { type: 'r1_opener' }, adapters);
    workingState = {
      ...workingState,
      seatMemories: applyMemoryUpdate(workingState.seatMemories!, ai.id, resp.memoryUpdate),
      chatHistory: resp.chat
        ? [
            ...workingState.chatHistory,
            makeChatMessage(ai.id, resp.chat, resp.providerId, resp.providerLabel, 'opener'),
          ]
        : workingState.chatHistory,
    };
  }

  // (b) One AI accuses a specific player and gives a concrete public reason
  // Prefer a bold `mock-ember` AI seat that is not the leader if available
  const accuser =
    aiPlayers.find(
      (p) =>
        workingState.seatAdapters?.[p.id] === 'mock-ember' && p.id !== workingState.leaderIndex
    ) ??
    aiPlayers.find((p) => workingState.seatAdapters?.[p.id] === 'mock-ember') ??
    aiPlayers[0];

  const accuseResp = invokeSeatAdapter(
    workingState,
    players,
    accuser.id,
    { type: 'r1_accuse' },
    adapters
  );
  const accusedSeatId =
    accuseResp.action.accuseTargetId ??
    aiPlayers.find((p) => p.id !== accuser.id)?.id ??
    workingState.leaderIndex;
  const accusationReason =
    accuseResp.action.accuseReason ??
    `首輪提案名單未經全桌充分討論`;

  workingState = {
    ...workingState,
    seatMemories: applyMemoryUpdate(workingState.seatMemories!, accuser.id, accuseResp.memoryUpdate),
    chatHistory: accuseResp.chat
      ? [
          ...workingState.chatHistory,
          makeChatMessage(
            accuser.id,
            accuseResp.chat,
            accuseResp.providerId,
            accuseResp.providerLabel,
            'accusation'
          ),
        ]
      : workingState.chatHistory,
  };

  // (c) The accused replies
  const accusedPlayer = players.find((p) => p.id === accusedSeatId);
  if (accusedPlayer && accusedPlayer.isAI) {
    const defendResp = invokeSeatAdapter(
      workingState,
      players,
      accusedPlayer.id,
      {
        type: 'r1_defend',
        accuserSeatId: accuser.id,
        accusedSeatId: accusedPlayer.id,
        accusationReason,
      },
      adapters
    );
    workingState = {
      ...workingState,
      seatMemories: applyMemoryUpdate(
        workingState.seatMemories!,
        accusedPlayer.id,
        defendResp.memoryUpdate
      ),
      chatHistory: defendResp.chat
        ? [
            ...workingState.chatHistory,
            makeChatMessage(
              accusedPlayer.id,
              defendResp.chat,
              defendResp.providerId,
              defendResp.providerLabel,
              'defense'
            ),
          ]
        : workingState.chatHistory,
    };
  }

  // (d) Build 3 quick-reply options for the human player
  const teamNames = workingState.proposedTeam
    .map((id) => players.find((p) => p.id === id)?.name ?? `Seat-${id}`)
    .join('、');
  const accusedName = accusedPlayer?.name ?? `AI-${accusedSeatId}`;

  const quickReplies: QuickReplyOption[] = [
    {
      stance: 'support',
      label: `支持隊伍 (${teamNames})`,
      text: `我支持目前提議的隊伍 [${teamNames}]，先看第一輪任務結果再做判斷。`,
    },
    {
      stance: 'challenge',
      label: `質疑 ${accusedName}`,
      targetSeatId: accusedSeatId,
      text: `我質疑 ${accusedName} 的說法，這組首輪名單 [${teamNames}] 的風險還沒交代清楚。`,
    },
    {
      stance: 'quiet',
      label: '保持沉默觀察',
      text: '（保持沉默，先觀察圓桌各座位的發言與投票動向）',
    },
  ];

  return {
    ...workingState,
    round1TableTalk: {
      exchangeDone: true,
      accuserSeatId: accuser.id,
      accusedSeatId,
      accusationReason,
      quickReplies,
    },
  };
}

/**
 * Applies the human player's chosen Round 1 quick-reply as a public table event,
 * then runs each AI seat's Round 1 vote reasoning against that public event.
 */
export function applyRound1HumanQuickReply(
  state: GameState,
  players: Player[],
  config: GameConfig,
  reply: QuickReplyOption,
  adapters: Record<ProviderId, AgentProviderAdapter> = PROVIDER_ADAPTERS
): GameState {
  if (!state.round1TableTalk || state.round1TableTalk.selectedReply) {
    return state;
  }

  const publicEvent: GameActionEvent = {
    type: 'table_talk_reply',
    round: state.round,
    seatId: config.humanPlayerIndex,
    stance: reply.stance,
    targetSeatId: reply.targetSeatId,
    text: reply.text,
  };

  let workingState: GameState = {
    ...state,
    seatMemories: state.seatMemories ?? createInitialSeatMemories(players),
    gameHistory: [...state.gameHistory, publicEvent],
    chatHistory: [
      ...state.chatHistory,
      makeChatMessage(config.humanPlayerIndex, reply.text, undefined, undefined, 'human-reply'),
    ],
  };

  const preparedVotes: Record<number, boolean> = {};
  const aiPlayers = players.filter((p) => p.isAI);

  for (const ai of aiPlayers) {
    const voteResp = invokeSeatAdapter(
      workingState,
      players,
      ai.id,
      { type: 'r1_vote', humanReply: reply },
      adapters
    );
    preparedVotes[ai.id] = voteResp.action.vote ?? true;
    workingState = {
      ...workingState,
      seatMemories: applyMemoryUpdate(workingState.seatMemories!, ai.id, voteResp.memoryUpdate),
      chatHistory: voteResp.chat
        ? [
            ...workingState.chatHistory,
            makeChatMessage(ai.id, voteResp.chat, voteResp.providerId, voteResp.providerLabel, 'reaction'),
          ]
        : workingState.chatHistory,
    };
  }

  return {
    ...workingState,
    round1TableTalk: state.round1TableTalk
      ? {
          ...state.round1TableTalk,
          selectedReply: reply,
          preparedVotes,
        }
      : undefined,
  };
}
