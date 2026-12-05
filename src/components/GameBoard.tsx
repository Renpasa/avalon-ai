import { useState, useReducer, useEffect, useRef } from 'react';
import type { GameConfig, Player, Side } from '../types/avalon';
import { ROLE_LABELS } from '../types/avalon';
import type { ChatMessage, GameState, LlmMode, PublicSnapshot } from '../types/game';
import { MISSION_SIZES } from '../types/game';
import {
  createInitialGameState,
  proposeTeam,
  recordPublicClaim,
  resolveAssassination,
} from '../engine/gameLoop';
import {
  ballotComplete,
  castVote,
  closeBallot,
  closeMissionRound,
  openBallot,
  openMissionRound,
  playSecretCard,
} from '../engine/ballot';
import { inspectPlayer } from '../engine/lake';
import { aiAssassinate, aiPlayCard, aiProposeTeam, aiVote } from '../engine/ai';
import { createPublicSnapshot, formatPublicMissionLog } from '../engine/context';
import { llmManager } from '../engine/LlmManager';
import { appendModes, modeLabel, summarizeModes } from '../engine/provenance';

import MissionTracker from './MissionTracker';
import VoteTracker from './VoteTracker';
import PlayerRing from './PlayerRing';
import ProposalPanel from './ProposalPanel';
import VotingPanel from './VotingPanel';
import MissionPanel from './MissionPanel';
import LakePanel from './LakePanel';
import AssassinationPanel from './AssassinationPanel';
import ChatPanel from './ChatPanel';
import { Terminal } from 'lucide-react';

interface Props {
  players: Player[];
  config: GameConfig;
  onRestart: () => void;
}

let chatSequence = 0;
const RECAP_LOG_LINES = 8;

function makeChat(senderId: number | 'system', text: string): ChatMessage {
  chatSequence += 1;
  return {
    id: `ai-${Date.now()}-${chatSequence}`,
    senderId,
    text,
    timestamp: Date.now(),
  };
}

export default function GameBoard({ players, config, onRestart }: Props) {
  const [state, dispatch] = useReducer(
    (s: GameState, action: Partial<GameState> | ((s: GameState) => Partial<GameState>)) => {
      const updates = typeof action === 'function' ? action(s) : action;
      return { ...s, ...updates };
    },
    createInitialGameState(config, players)
  );

  const [lakeResult, setLakeResult] = useState<Side | undefined>(undefined);
  const [gameLog, setGameLog] = useState<string[]>([]);
  const [isLLMThinking, setIsLLMThinking] = useState<string>('');
  const [modeHistory, setModeHistory] = useState<LlmMode[]>([]);
  const [pendingVotes, setPendingVotes] = useState<Record<number, boolean>>({});
  const [pendingCards, setPendingCards] = useState<Record<number, 'success' | 'fail'>>({});
  // Public endgame fact: the assassination target and whether it hit Merlin.
  const [assassination, setAssassination] = useState<{
    assassinId: number;
    targetId: number;
    hit: boolean;
  } | null>(null);

  // A later live success must never relabel an earlier fallback as live.
  const aiMode = summarizeModes(modeHistory) ?? llmManager.mode;

  const phaseKey = `${state.round}:${state.phase}:${state.leaderIndex}:${state.publicClaims?.length ?? 0}`;
  const snapshotRef = useRef<{ key: string; snapshot: PublicSnapshot } | null>(null);
  if (!snapshotRef.current || snapshotRef.current.key !== phaseKey) {
    snapshotRef.current = { key: phaseKey, snapshot: createPublicSnapshot(state, players) };
  }
  const snapshot = snapshotRef.current.snapshot;

  const log = (msg: string) => setGameLog((prev) => [...prev, `[R${state.round + 1}] ${msg}`]);
  const pushChat = (senderId: number | 'system', text: string) => {
    dispatch((s) => ({
      chatHistory: [...s.chatHistory, makeChat(senderId, text)],
    }));
  };

  const completeLakeInspect = () => {
    setLakeResult(undefined);
    dispatch({ phase: 'proposing' });
  };

  // A new phase/leader starts a fresh simultaneous collection. Keeping the
  // same object when already empty avoids re-running the AI effect.
  useEffect(() => {
    setPendingVotes((prev) => (Object.keys(prev).length > 0 ? {} : prev));
    setPendingCards((prev) => (Object.keys(prev).length > 0 ? {} : prev));
  }, [phaseKey]);

  // ── AI LLM Integration (one seat per request) ──────────
  useEffect(() => {
    if (state.phase === 'finished') {
      setIsLLMThinking('');
      return;
    }

    let isCancelled = false;

    const runLLM = async () => {
      try {
        if (state.phase === 'lake' && lakeResult !== undefined) {
          // Wait for the human holder to dismiss their private result.
          setIsLLMThinking('');
          return;
        }

        if (state.phase === 'lake') {
          const holder = players.find((p) => p.id === state.lakeHolder);
          if (holder && holder.isAI) {
            setIsLLMThinking(`${holder.name} 正在使用湖中女神...`);
            const validTargets = players
              .filter((p) => p.id !== state.lakeHolder && !state.lakeHistory.includes(p.id))
              .sort((a, b) => a.id - b.id);
            const target = validTargets[0];
            if (target) {
              const { newState } = inspectPlayer(state, target.id, players, holder.id);
              log(`${holder.name} 使用湖中女神查驗了 ${target.name}，並將女神交給對方。`);
              dispatch(newState);
            }
            setIsLLMThinking('');
            return;
          }
          setIsLLMThinking('');
          return;
        }

        if (state.phase === 'proposing') {
          const leader = players[state.leaderIndex];
          if (!leader || !leader.isAI) {
            setIsLLMThinking('');
            return;
          }

          setIsLLMThinking(`${leader.name} 正在思考出隊名單...`);
          const required = MISSION_SIZES[config.playerCount][state.round];

          let chat: string | null = null;
          let next: GameState;
          let mode: LlmMode;
          try {
            const outcome = await llmManager.requestSeat({
              seatId: leader.id,
              action: 'propose',
              state,
              players,
              snapshot,
            });
            if (isCancelled) return;
            mode = outcome.receipt.mode;
            chat = outcome.data.chat;
            const proposed = outcome.data.action.propose;
            if (!Array.isArray(proposed)) throw new Error('LLM proposal missing');
            next = proposeTeam(state, proposed, players, leader.id);
          } catch (e) {
            if (isCancelled) return;
            console.error('[GameBoard] Propose fallback', e);
            mode = 'fallback';
            next = proposeTeam(state, aiProposeTeam(state, leader.id, required), players, leader.id);
          }

          log(`${leader.name} 提議了隊伍: ${next.proposedTeam.map((id) => players.find((p) => p.id === id)?.name).join(', ')}`);
          setModeHistory((prev) => appendModes(prev, [mode]));
          setIsLLMThinking('');
          dispatch({
            ...next,
            chatHistory: chat ? [...next.chatHistory, makeChat(leader.id, chat)] : next.chatHistory,
          });
          return;
        }

        if (state.phase === 'voting') {
          if (pendingVotes[config.humanPlayerIndex] === undefined) {
            setIsLLMThinking('');
            return;
          }

          setIsLLMThinking('其他玩家正在秘密投票...');
          const collected: Record<number, boolean> = { ...pendingVotes };
          const chats: ChatMessage[] = [];
          const modes: LlmMode[] = [];

          for (const voter of players.filter((p) => p.isAI)) {
            if (collected[voter.id] !== undefined) continue;
            try {
              const outcome = await llmManager.requestSeat({
                seatId: voter.id,
                action: 'vote',
                state,
                players,
                snapshot,
              });
              if (isCancelled) return;
              if (outcome.data.chat) chats.push(makeChat(voter.id, outcome.data.chat));
              const vote = outcome.data.action.vote;
              if (typeof vote !== 'boolean') throw new Error('LLM vote invalid');
              collected[voter.id] = vote;
              modes.push(outcome.receipt.mode);
            } catch (e) {
              if (isCancelled) return;
              console.error('[GameBoard] Voting fallback', e);
              modes.push('fallback');
              collected[voter.id] = aiVote(state, voter, state.proposedTeam, voter.persona);
            }
          }

          try {
            let ballot = openBallot(state, players, snapshot);
            for (const [seatId, vote] of Object.entries(collected)) {
              ballot = castVote(ballot, Number(seatId), vote);
            }
            if (!ballotComplete(ballot)) throw new Error('Ballot incomplete');
            const next = closeBallot(ballot, state, config, players);

            const approveNames = players.filter((p) => next.votes[p.id]).map((p) => p.name).join(', ') || '無';
            const rejectNames = players.filter((p) => !next.votes[p.id]).map((p) => p.name).join(', ') || '無';
            log(`【投票結果】贊成: ${approveNames} | 反對: ${rejectNames}`);
            setModeHistory((prev) => appendModes(prev, modes));
            setIsLLMThinking('');
            setPendingVotes({});
            dispatch({ ...next, chatHistory: [...next.chatHistory, ...chats] });
          } catch (e) {
            console.error('[GameBoard] Ballot rejected', e);
            setIsLLMThinking('');
          }
          return;
        }

        if (state.phase === 'mission') {
          const humanOnTeam = state.proposedTeam.includes(config.humanPlayerIndex);
          if (humanOnTeam && pendingCards[config.humanPlayerIndex] === undefined) {
            setIsLLMThinking('');
            return;
          }

          setIsLLMThinking('出任務成員正在秘密出牌...');
          const collected: Record<number, 'success' | 'fail'> = { ...pendingCards };
          const chats: ChatMessage[] = [];
          const modes: LlmMode[] = [];
          const aiTeam = state.proposedTeam.filter(
            (id) => players.find((p) => p.id === id)?.isAI
          );

          for (const seatId of aiTeam) {
            if (collected[seatId] !== undefined) continue;
            const player = players.find((p) => p.id === seatId);
            if (!player) continue;
            let card: 'success' | 'fail';
            try {
              const outcome = await llmManager.requestSeat({
                seatId,
                action: 'mission',
                state,
                players,
                snapshot,
              });
              if (isCancelled) return;
              if (outcome.data.chat) chats.push(makeChat(seatId, outcome.data.chat));
              const claimed = outcome.data.action.mission;
              if (claimed !== 'success' && claimed !== 'fail') {
                throw new Error('LLM mission card invalid');
              }
              card = claimed;
              // The engine enforces this too; never submit an illegal Good card.
              if (player.side === 'good') card = 'success';
              modes.push(outcome.receipt.mode);
            } catch (e) {
              if (isCancelled) return;
              console.error('[GameBoard] Mission fallback', e);
              modes.push('fallback');
              card = aiPlayCard(state, player, player.persona);
            }
            collected[seatId] = card;
          }

          try {
            let mission = openMissionRound(state, players, snapshot);
            for (const [seatId, card] of Object.entries(collected)) {
              mission = playSecretCard(mission, Number(seatId), card, players);
            }
            const next = closeMissionRound(mission, state, config, players);

            const lastEvent = next.gameHistory[next.gameHistory.length - 1];
            if (lastEvent?.type === 'mission') log(formatPublicMissionLog(lastEvent));
            setModeHistory((prev) => appendModes(prev, modes));
            setIsLLMThinking('');
            setPendingCards({});
            dispatch({ ...next, chatHistory: [...next.chatHistory, ...chats] });
          } catch (e) {
            console.error('[GameBoard] Mission rejected', e);
            setIsLLMThinking('');
          }
          return;
        }

        if (state.phase === 'assassination') {
          const assassin = players.find((p) => p.role === 'assassin');
          if (!assassin || !assassin.isAI) {
            setIsLLMThinking('');
            return;
          }

          setIsLLMThinking(`${assassin.name} 正在思考刺殺目標...`);
          let target: number;
          let chat: string | null = null;
          let mode: LlmMode = llmManager.mode;
          try {
            const outcome = await llmManager.requestSeat({
              seatId: assassin.id,
              action: 'assassinate',
              state,
              players,
              snapshot,
            });
            if (isCancelled) return;
            mode = outcome.receipt.mode;
            chat = outcome.data.chat;
            const candidate = outcome.data.action.assassinate;
            if (typeof candidate !== 'number') throw new Error('LLM assassination missing');
            resolveAssassination(state, candidate, players, assassin.id); // validate only
            target = candidate;
          } catch (e) {
            if (isCancelled) return;
            console.error('[GameBoard] Assassination fallback', e);
            mode = 'fallback';
            target = aiAssassinate(state, assassin, players, assassin.persona);
          }

          const next = resolveAssassination(state, target, players, assassin.id);
          const targetName = players.find((p) => p.id === target)?.name;
          setAssassination({ assassinId: assassin.id, targetId: target, hit: next.winner === 'evil' });
          log(`${assassin.name} (刺客) 選擇刺殺了 ${targetName}！`);
          setModeHistory((prev) => appendModes(prev, [mode]));
          setIsLLMThinking('');
          dispatch({
            ...next,
            chatHistory: chat ? [...next.chatHistory, makeChat(assassin.id, chat)] : next.chatHistory,
          });
          return;
        }
      } catch (err) {
        console.error('LLM Global loop error:', err);
      }
    };

    const timerId = window.setTimeout(runLLM, 800);
    return () => {
      isCancelled = true;
      clearTimeout(timerId);
    };
  }, [state, players, config, lakeResult, pendingVotes, pendingCards, snapshot]);

  const handleProposeTeam = (team: number[]) => {
    log(`你提議了隊伍: ${team.map((id) => players.find((p) => p.id === id)?.name).join(', ')}`);
    try {
      dispatch(proposeTeam(state, team, players, config.humanPlayerIndex));
    } catch (e) {
      console.error('[GameBoard] Illegal human proposal', e);
    }
  };

  const handleTogglePlayer = (id: number) => {
    if (state.phase !== 'proposing' || state.leaderIndex !== config.humanPlayerIndex) return;
    const required = MISSION_SIZES[config.playerCount][state.round];
    let newTeam = [...state.proposedTeam];
    if (newTeam.includes(id)) newTeam = newTeam.filter((t) => t !== id);
    else if (newTeam.length < required) newTeam.push(id);
    dispatch({ proposedTeam: newTeam });
  };

  const handleVote = (approve: boolean) => {
    if (state.phase !== 'voting' || pendingVotes[config.humanPlayerIndex] !== undefined) return;
    setPendingVotes((prev) => ({ ...prev, [config.humanPlayerIndex]: approve }));
  };

  const handlePlayCard = (card: 'success' | 'fail') => {
    if (state.phase !== 'mission' || !state.proposedTeam.includes(config.humanPlayerIndex)) return;
    if (pendingCards[config.humanPlayerIndex] !== undefined) return;
    const human = players.find((p) => p.id === config.humanPlayerIndex);
    if (!human || (human.side === 'good' && card === 'fail')) return;
    setPendingCards((prev) => ({ ...prev, [config.humanPlayerIndex]: card }));
  };

  const handleRecordClaim = (kind: 'accuse' | 'defend', targetId: number) => {
    if (state.phase === 'finished') return;
    const targetName = players.find((p) => p.id === targetId)?.name ?? `玩家 ${targetId}`;
    try {
      const next = recordPublicClaim(
        state,
        { kind, actorId: config.humanPlayerIndex, targetId },
        players
      );
      const claim = next.publicClaims?.[(next.publicClaims?.length ?? 0) - 1];
      if (!claim) return;
      dispatch((s) => ({
        publicClaims: next.publicClaims,
        trustMatrix: next.trustMatrix,
        chatHistory: [...s.chatHistory, makeChat(config.humanPlayerIndex, claim.text)],
      }));
      log(
        `你公開${kind === 'accuse' ? '指控' : '辯護'} ${targetName}；AI 的公開信任啟發式已更新（結構化表態，非自由文字理解）。`
      );
    } catch (e) {
      console.error('[GameBoard] Illegal public claim', e);
      log('這項公開表態不合法，未記錄。');
    }
  };

  const handleLakeInspect = (targetId: number) => {
    if (targetId === -1) {
      completeLakeInspect();
      return;
    }
    if (state.lakeHolder !== config.humanPlayerIndex) return;
    const { allegiance, newState } = inspectPlayer(state, targetId, players, state.lakeHolder);
    const targetName = players.find((p) => p.id === targetId)?.name;
    if (targetName) log(`你使用湖中女神查驗了 ${targetName}，並將女神交給對方。`);
    setLakeResult(allegiance);
    // Keep the lake phase until the human dismisses the private result.
    dispatch({
      lakeHistory: newState.lakeHistory,
      lakeHolder: newState.lakeHolder,
      gameHistory: newState.gameHistory,
      trustMatrix: newState.trustMatrix,
      privateFacts: newState.privateFacts,
    });
  };

  if (state.phase === 'finished') {
    const recentLog = gameLog.slice(-RECAP_LOG_LINES);
    const nameOf = (id: number) => players.find((p) => p.id === id)?.name ?? `玩家 ${id}`;
    const hasAssassin = players.some((p) => p.role === 'assassin');

    return (
      <div className="h-screen flex flex-col bg-zinc-950 text-slate-200 overflow-hidden font-serif">
        <div className="flex-1 flex overflow-hidden">
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-12 medieval-panel border-iron overflow-y-auto">
            <div className="space-y-6">
              <h2 className="text-6xl font-black italic tracking-tighter uppercase">
                <span className="text-gradient-gold drop-shadow-[0_0_20px_rgba(245,158,11,0.5)]">遊戲結束</span>
              </h2>
              <div className="flex justify-center">
                {state.winner === 'good' ? (
                  <div className="px-8 py-3 rounded-full bg-blue-500/10 border-2 border-blue-500/30 text-blue-400 text-2xl font-black tracking-widest uppercase">
                    正義獲勝 · VICTORY
                  </div>
                ) : (
                  <div className="px-8 py-3 rounded-full bg-red-500/10 border-2 border-red-500/30 text-red-500 text-2xl font-black tracking-widest uppercase">
                    邪惡獲勝 · DEFEAT
                  </div>
                )}
              </div>
            </div>

            <div className="max-w-4xl mx-auto space-y-6">
              <h3 className="text-[10px] font-black text-slate-600 uppercase tracking-[0.4em]">ROLE REVEAL</h3>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                {players.map((p) => (
                  <div key={p.id} className="p-3 rounded-xl border border-zinc-800 bg-zinc-900/40">
                    <p className="text-[8px] font-black text-slate-600 mb-1">{p.name}</p>
                    <p className={`text-[10px] font-black uppercase ${p.side === 'good' ? 'text-blue-400' : 'text-red-500'}`}>
                      {ROLE_LABELS[p.role]}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="w-full max-w-4xl mx-auto space-y-3 text-left">
              <h3 className="text-center text-[10px] font-black text-slate-600 uppercase tracking-[0.4em]">
                MATCH RECAP · 對局回顧
              </h3>
              <p className={`text-center text-xs font-black tracking-widest ${state.winner === 'good' ? 'text-blue-400' : 'text-red-500'}`}>
                勝利方：{state.winner === 'good' ? '正義 GOOD' : '邪惡 EVIL'}
              </p>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-2">
                  <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest">任務結果</p>
                  <div className="flex flex-wrap gap-1.5">
                    {state.missionResults.map((result, index) => (
                      <span
                        key={index}
                        className={`px-2 py-1 rounded-md border text-[10px] font-black ${
                          result === 'success'
                            ? 'border-blue-500/30 bg-blue-500/10 text-blue-400'
                            : result === 'fail'
                              ? 'border-red-500/30 bg-red-500/10 text-red-400'
                              : 'border-zinc-700 bg-zinc-800/40 text-slate-600'
                        }`}
                      >
                        {index + 1}
                        {result === 'success' ? ' 成功' : result === 'fail' ? ' 失敗' : ' —'}
                      </span>
                    ))}
                  </div>
                  <p className="text-[10px] text-slate-400">
                    正義 {state.goodWins} 勝場 · 邪惡 {state.evilWins} 勝場
                  </p>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-1">
                  <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest">最終否決計數</p>
                  <p className="text-2xl font-black text-amber-400">{state.rejectCount}</p>
                  <p className="text-[10px] text-slate-500">遊戲結束時的連續否決計數</p>
                </div>

                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4 space-y-1">
                  <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest">刺殺結果</p>
                  {assassination ? (
                    <>
                      <p className="text-sm font-black text-red-400">
                        {nameOf(assassination.assassinId)} → {nameOf(assassination.targetId)}
                      </p>
                      <p className="text-[10px] text-slate-400">
                        {assassination.hit ? '命中梅林，邪惡逆轉獲勝。' : '未命中梅林，正義守住勝利。'}
                      </p>
                    </>
                  ) : (
                    <p className="text-[10px] text-slate-500">
                      {!hasAssassin
                        ? '本局沒有刺客，無刺殺階段。'
                        : state.goodWins === 3
                          ? '本局未記錄刺殺結果。'
                          : '本局未進入刺殺階段。'}
                    </p>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-zinc-800 bg-black/40 p-4 space-y-2">
                <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest">
                  最後 {RECAP_LOG_LINES} 則公開紀錄
                </p>
                {recentLog.length > 0 ? (
                  <ol className="space-y-1 text-[10px] font-mono text-stone-400">
                    {recentLog.map((line, index) => (
                      <li key={`${gameLog.length - recentLog.length + index}`} className="flex gap-2">
                        <span className="shrink-0 text-amber-900">
                          #{(gameLog.length - recentLog.length + index + 1).toString().padStart(3, '0')}
                        </span>
                        <span className="leading-tight text-stone-300">{line}</span>
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className="text-[10px] text-slate-600">尚無公開紀錄。</p>
                )}
              </div>
            </div>

            <button onClick={onRestart} className="btn-primary !px-16 !py-4">
              PLAY AGAIN
            </button>
          </div>
          <div className="w-80 border-l border-zinc-800 bg-zinc-950">
            <ChatPanel messages={state.chatHistory} players={players} humanId={config.humanPlayerIndex} onSendMessage={() => {}} disabled={true} />
          </div>
        </div>
      </div>
    );
  }

  const handleAssassinate = (targetId: number) => {
    if (state.phase !== 'assassination') return;
    const assassin = players.find((p) => p.role === 'assassin');
    if (!assassin || assassin.id !== config.humanPlayerIndex) return;
    try {
      const next = resolveAssassination(state, targetId, players, assassin.id);
      const targetName = players.find((p) => p.id === targetId)?.name;
      setAssassination({ assassinId: assassin.id, targetId, hit: next.winner === 'evil' });
      log(`${assassin.name} (刺客) 選擇刺殺了 ${targetName}！`);
      dispatch(next);
    } catch (e) {
      console.error('[GameBoard] Illegal human assassination', e);
    }
  };

  return (
    <div className="h-screen flex flex-col bg-zinc-950 text-slate-200 overflow-hidden font-serif">
      {/* 1. HUD: Prograss & Trackers */}
      <div className="flex-none p-3 border-b border-zinc-800 bg-zinc-900/50 backdrop-blur-md z-30">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-6">
            <MissionTracker playerCount={config.playerCount} currentRound={state.round} results={state.missionResults} />
            <div className="h-6 w-px bg-zinc-800" />
            <VoteTracker rejectCount={state.rejectCount} />
          </div>
          <div className="flex items-center gap-4">
            <div
              data-testid="llm-mode"
              data-mode={aiMode}
              className={`px-3 py-1 rounded-sm border ${
                aiMode === 'live'
                  ? 'border-emerald-700/40 bg-emerald-900/10'
                  : aiMode === 'mock'
                    ? 'border-sky-800/40 bg-sky-900/10'
                    : 'border-rose-800/40 bg-rose-900/10'
              }`}
            >
              <p
                className={`text-[9px] font-black uppercase tracking-widest ${
                  aiMode === 'live' ? 'text-emerald-500' : aiMode === 'mock' ? 'text-sky-500' : 'text-rose-500'
                }`}
              >
                {modeLabel(aiMode, llmManager.modelId)}
              </p>
            </div>
            <div className="px-3 py-1 rounded-sm border border-amber-900/30 bg-amber-900/10">
              <p className="text-[9px] font-black text-amber-700 uppercase tracking-widest animate-pulse">
                {isLLMThinking || 'Standing By'}
              </p>
            </div>
            <button onClick={onRestart} className="p-1.5 border border-zinc-700 hover:bg-zinc-800 rounded-sm transition-colors text-stone-600">
              <Terminal size={12} />
            </button>
          </div>
        </div>
      </div>

      {/* 2. DASHBOARD BODY */}
      <div className="flex-1 flex overflow-hidden">
        {/* Table & Log */}
        <div className="flex-[1.4] relative flex flex-col items-center justify-center p-4 bg-[radial-gradient(circle_at_center,rgba(40,40,40,0.2)_0%,transparent_70%)] overflow-hidden">
          <div className="flex-1 w-full h-full flex items-center justify-center">
            <div className="scale-[0.8] lg:scale-[0.9] xl:scale-100 transform transform-gpu">
              <PlayerRing
                players={players}
                humanId={config.humanPlayerIndex}
                leaderId={state.leaderIndex}
                proposedTeam={state.proposedTeam}
                lakeHolder={state.lakeHolder}
                inspectedHistory={state.lakeHistory}
                onSelectPlayer={handleTogglePlayer}
                selectionMode={state.phase === 'proposing' ? 'toggle' : 'none'}
                disabled={state.phase !== 'proposing' || state.leaderIndex !== config.humanPlayerIndex}
                isLLMThinking={isLLMThinking}
              />
            </div>
          </div>

          {/* Integrated Game Log (Bottom of center area) */}
          <div className="flex-none w-full max-w-2xl h-32 bg-black/40 border border-zinc-800/50 rounded-lg p-3 overflow-y-auto scrollbar-hide mb-2 opacity-90 transition-opacity">
            <div className="flex flex-col gap-1.5 text-xs font-mono text-stone-400 uppercase tracking-tight">
              {gameLog.slice().reverse().map((l, i) => (
                <div key={i} className="flex gap-4 items-start border-b border-zinc-800/30 pb-1.5 last:border-0">
                  <span className="text-amber-900 font-black shrink-0">#{(gameLog.length - i).toString().padStart(3, '0')}</span>
                  <span className="leading-tight text-stone-300">{l}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Interaction & Chat */}
        <div className="flex-1 flex flex-col border-l border-zinc-800 bg-zinc-900/10 backdrop-blur-sm overflow-hidden">
          {/* Action Area (Top) */}
          <div className="flex-none p-4 border-b border-zinc-800/50 min-h-[160px] flex items-center justify-center bg-zinc-950/40">
            {state.phase === 'proposing' && (
              <ProposalPanel key={`propose-${state.round}-${state.leaderIndex}-${state.rejectCount}`} leader={players[state.leaderIndex]} isHumanLeader={state.leaderIndex === config.humanPlayerIndex} requiredSize={MISSION_SIZES[config.playerCount]?.[state.round] || 0} currentTeam={state.proposedTeam} onSubmit={handleProposeTeam} />
            )}
            {state.phase === 'voting' && (
              <VotingPanel key={`vote-${state.round}-${state.leaderIndex}-${state.rejectCount}`} players={players} humanId={config.humanPlayerIndex} proposedTeam={state.proposedTeam} votes={pendingVotes} onSubmitVote={handleVote} />
            )}
            {state.phase === 'mission' && state.proposedTeam.includes(config.humanPlayerIndex) && (
              <MissionPanel player={players[config.humanPlayerIndex]} onPlayCard={handlePlayCard} missionCardsPlayed={Object.keys(pendingCards).length} totalRequired={state.proposedTeam.length} />
            )}
            {state.phase === 'mission' && !state.proposedTeam.includes(config.humanPlayerIndex) && (
              <div className="text-center space-y-3 animate-flicker">
                <div className="w-20 h-0.5 bg-zinc-800 mx-auto overflow-hidden">
                  <div className="absolute inset-y-0 left-0 bg-amber-900 w-1/2 animate-[shimmer_2s_infinite]" />
                </div>
                <p className="text-[10px] text-amber-900 font-black uppercase tracking-[0.4em]">The Quest Proceeds...</p>
              </div>
            )}
            {state.phase === 'lake' && (state.lakeHolder === config.humanPlayerIndex || lakeResult !== undefined) && (
              <LakePanel human={players[config.humanPlayerIndex]} players={players} lakeHistory={state.lakeHistory} lakeHolder={state.lakeHolder} onSubmit={handleLakeInspect} resultAllegiance={lakeResult} />
            )}
            {state.phase === 'lake' && state.lakeHolder !== config.humanPlayerIndex && lakeResult === undefined && (
              <div className="text-center space-y-3 animate-flicker">
                <p className="text-[10px] text-amber-900 font-black uppercase tracking-[0.4em]">等待湖中女神持有者查驗...</p>
              </div>
            )}
            {state.phase === 'assassination' && (
              <AssassinationPanel
                assassin={players.find((p) => p.role === 'assassin')!}
                isHuman={players.find((p) => p.role === 'assassin')?.id === config.humanPlayerIndex}
                players={players}
                onSubmit={handleAssassinate}
              />
            )}
          </div>

          {/* Chat Area (Bottom) */}
          <div className="flex-1 overflow-hidden">
            <ChatPanel
              messages={state.chatHistory}
              players={players}
              humanId={config.humanPlayerIndex}
              onSendMessage={(text) => pushChat(config.humanPlayerIndex, text)}
              onRecordClaim={handleRecordClaim}
              disabled={!!isLLMThinking || state.phase === 'lake'}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
