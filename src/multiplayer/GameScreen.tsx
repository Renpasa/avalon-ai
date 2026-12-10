import { useMemo, useState, type FormEvent } from 'react';
import type { GameEvent, RoomSnapshot } from './api';
import { ExpeditionReturnPanel, InjuredBadge } from './ExpeditionScreen';
import { Eye, MessageSquare, Play, Shield, Skull, Vote } from 'lucide-react';

interface Props {
  snapshot: RoomSnapshot;
  busy: boolean;
  status: string;
  onAction: (type: string, payload: Record<string, unknown>) => void;
  onReplay: () => void;
}

function nameOf(snapshot: RoomSnapshot, seatId: number): string {
  return snapshot.seats.find((seat) => seat.id === seatId)?.name ?? `座位 ${seatId}`;
}

function describeEvent(snapshot: RoomSnapshot, event: GameEvent): string {
  const round = `第 ${event.round + 1} 回合`;
  switch (event.type) {
    case 'propose':
      return `${round}：隊長 ${nameOf(snapshot, event.leaderId ?? 0)} 提名 [${(event.team ?? [])
        .map((id) => nameOf(snapshot, id))
        .join('、')}]`;
    case 'vote': {
      const votes = Object.entries(event.votes ?? {})
        .map(([id, approve]) => `${nameOf(snapshot, Number(id))}=${approve ? '贊成' : '反對'}`)
        .join('、');
      return `${round}：投票 ${votes}`;
    }
    case 'mission':
      return `${round}：任務成功 ${event.successes ?? 0}／失敗 ${event.fails ?? 0}`;
    case 'lake':
      return `${round}：湖中女神查驗 ${nameOf(snapshot, event.targetId ?? 0)}`;
    default:
      return `${round}：公開事件`;
  }
}

export default function GameScreen({ snapshot, busy, status, onAction, onReplay }: Props) {
  const view = snapshot.public;
  const actions = snapshot.permittedActions;
  const phase = view.phase ?? 'lobby';
  const [team, setTeam] = useState<number[]>([]);
  const [chatText, setChatText] = useState('');
  const [claimTarget, setClaimTarget] = useState('');
  const [lakeTarget, setLakeTarget] = useState('');
  const [assassinTarget, setAssassinTarget] = useState('');

  const nameById = useMemo(
    () => new Map(snapshot.seats.map((seat) => [seat.id, seat.name])),
    [snapshot.seats]
  );
  const required = actions.requiredTeamSize ?? 0;
  const injuredSeatIds = view.injuredSeatIds ?? [];
  const selfInjured = injuredSeatIds.includes(snapshot.private.seatId);
  const canAct =
    actions.canConfirmRole ||
    actions.canPropose ||
    actions.canVote ||
    actions.canPlayMission ||
    actions.canLake ||
    actions.canAssassinate ||
    actions.canExpedition;

  const toggleSeat = (seatId: number) => {
    if (injuredSeatIds.includes(seatId)) return;
    setTeam((current) =>
      current.includes(seatId)
        ? current.filter((id) => id !== seatId)
        : current.length >= required
          ? current
          : [...current, seatId]
    );
  };

  const submitChat = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!chatText.trim()) return;
    onAction('chat', { text: chatText.trim() });
    setChatText('');
  };

  const otherSeats = snapshot.seats.filter((seat) => seat.id !== snapshot.private.seatId);
  const lakeCandidates = snapshot.seats.filter(
    (seat) =>
      seat.id !== view.lakeHolder && !(view.lakeHistory ?? []).includes(seat.id)
  );

  return (
    <section className="mx-auto max-w-6xl space-y-6 pb-24">
      <header className="medieval-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-[0.3em] text-amber-500">
              {snapshot.mode === 'expedition' ? 'Expedition mock match' : 'Classic mock match'}
            </p>
            <h1 className="mt-1 text-2xl font-black text-gradient-gold">
              第 {(view.round ?? 0) + 1} 回合｜
              <span data-testid="friends-phase" className="text-amber-300">
                {snapshot.phase === 'finished' ? 'finished' : phase}
              </span>
            </h1>
            {selfInjured && (
              <div className="mt-2">
                <InjuredBadge />
              </div>
            )}
          </div>
          <div className="flex gap-4 text-center text-sm">
            <div>
              <p className="text-xs text-stone-500">任務成功</p>
              <p className="text-xl font-black text-emerald-400">{view.goodWins ?? 0}／3</p>
            </div>
            <div>
              <p className="text-xs text-stone-500">任務失敗</p>
              <p className="text-xl font-black text-red-400">{view.evilWins ?? 0}／3</p>
            </div>
            <div>
              <p className="text-xs text-stone-500">連續否決</p>
              <p className="text-xl font-black text-amber-300">{view.rejectCount ?? 0}／5</p>
            </div>
          </div>
        </div>
      </header>

      {snapshot.mode === 'expedition' && <ExpeditionReturnPanel snapshot={snapshot} />}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-6">
          <div className="medieval-panel p-5">
            <h2 className="mb-3 text-sm font-bold uppercase tracking-widest text-stone-400">
              圓桌座位
            </h2>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {snapshot.seats.map((seat) => {
                const isLeader = seat.id === view.leaderIndex;
                const isTeam = (view.proposedTeam ?? []).includes(seat.id);
                const isInjured = injuredSeatIds.includes(seat.id);
                return (
                  <div
                    key={seat.id}
                    className={`flex items-center justify-between rounded-sm border px-3 py-2 text-sm ${
                      isInjured
                        ? 'border-red-900 bg-red-950/20'
                        : isLeader
                        ? 'border-amber-700 bg-amber-950/30'
                        : isTeam
                          ? 'border-sky-800 bg-sky-950/30'
                          : 'border-zinc-800 bg-zinc-950/50'
                    }`}
                  >
                    <span className="font-bold text-stone-200">
                      {nameOf(snapshot, seat.id)}
                      {seat.id === snapshot.private.seatId && (
                        <span className="ml-2 text-xs text-amber-400">你</span>
                      )}
                    </span>
                    <span className="flex gap-2 text-xs text-stone-500">
                      {isLeader && <span className="text-amber-400">隊長</span>}
                      {isTeam && <span className="text-sky-400">任務隊伍</span>}
                      {isInjured && <span className="text-red-400">受傷 — 只能議會</span>}
                      {seat.kind === 'ai' && <span>AI</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="medieval-panel p-5 space-y-4">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">行動</h2>

            {snapshot.expedition?.returning && (
              <div className="space-y-3" data-testid="friends-expedition-return-panel">
                <p className="text-sm text-stone-300">
                  遠征已結束。每位存活的隊員都必須返回議會，公開結果才會發布。
                </p>
                <button
                  type="button"
                  data-testid="friends-expedition-return"
                  disabled={busy || !snapshot.expedition.self.canReturn}
                  onClick={() => onAction('expedition', { action: 'return' })}
                  className="btn-primary w-full"
                >
                  {snapshot.expedition.self.canReturn ? '返回議會' : '等待其他隊員返回'}
                </button>
              </div>
            )}

            {actions.canConfirmRole && (
              <button
                type="button"
                data-testid="friends-confirm-role"
                disabled={busy}
                onClick={() => onAction('confirm-role', {})}
                className="btn-primary w-full"
              >
                確認角色
              </button>
            )}

            {phase === 'proposing' && actions.canPropose && (
              <div className="space-y-3">
                <p className="text-sm text-stone-400">
                  選出 {required} 位隊員（已選 {team.length}）。
                </p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {snapshot.seats.map((seat) => (
                    <button
                      key={seat.id}
                      type="button"
                      onClick={() => toggleSeat(seat.id)}
                      disabled={injuredSeatIds.includes(seat.id)}
                      aria-pressed={team.includes(seat.id)}
                      className={`rounded-sm border px-3 py-2 text-sm font-bold ${
                        injuredSeatIds.includes(seat.id)
                          ? 'border-red-900 bg-red-950/20 text-red-400 opacity-70'
                          : team.includes(seat.id)
                          ? 'border-amber-600 bg-amber-900/50 text-amber-200'
                          : 'border-zinc-700 bg-zinc-950 text-stone-300'
                      }`}
                    >
                      {nameOf(snapshot, seat.id)}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  data-testid="friends-propose"
                  disabled={busy || team.length !== required}
                  onClick={() => onAction('propose', { team })}
                  className="btn-primary w-full"
                >
                  提名隊伍
                </button>
              </div>
            )}

            {phase === 'proposing' && !actions.canPropose && (
              <p className="text-sm text-stone-400">等待隊長提名隊伍。</p>
            )}

            {phase === 'voting' && actions.canVote && (
              <div className="flex gap-3">
                <button
                  type="button"
                  data-testid="friends-vote-approve"
                  disabled={busy}
                  onClick={() => onAction('vote', { approve: true })}
                  className="btn-primary flex-1"
                >
                  贊成
                </button>
                <button
                  type="button"
                  data-testid="friends-vote-reject"
                  disabled={busy}
                  onClick={() => onAction('vote', { approve: false })}
                  className="btn-secondary flex-1"
                >
                  反對
                </button>
              </div>
            )}

            {phase === 'mission' && actions.canPlayMission && (
              <div className="flex gap-3">
                <button
                  type="button"
                  data-testid="friends-mission-success"
                  disabled={busy}
                  onClick={() => onAction('mission', { card: 'success' })}
                  className="btn-primary flex-1"
                >
                  任務成功
                </button>
                {snapshot.private.side === 'evil' && (
                  <button
                    type="button"
                    data-testid="friends-mission-fail"
                    disabled={busy}
                    onClick={() => onAction('mission', { card: 'fail' })}
                    className="btn-secondary flex-1"
                  >
                    暗中破壞
                  </button>
                )}
              </div>
            )}

            {phase === 'lake' && actions.canLake && (
              <div className="space-y-3">
                <label htmlFor="friends-lake-target" className="block text-sm text-stone-400">
                  湖中女神查驗對象
                </label>
                <select
                  id="friends-lake-target"
                  data-testid="friends-lake-target"
                  value={lakeTarget}
                  onChange={(event) => setLakeTarget(event.target.value)}
                  className="w-full rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-stone-100 focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
                >
                  <option value="">請選擇</option>
                  {lakeCandidates.map((seat) => (
                    <option key={seat.id} value={seat.id}>
                      {nameOf(snapshot, seat.id)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy || lakeTarget === ''}
                  onClick={() => onAction('lake', { targetId: Number(lakeTarget) })}
                  className="btn-primary w-full"
                >
                  查驗
                </button>
              </div>
            )}

            {phase === 'assassination' && actions.canAssassinate && (
              <div className="space-y-3">
                <label htmlFor="friends-assassin-target" className="block text-sm text-stone-400">
                  刺殺目標
                </label>
                <select
                  id="friends-assassin-target"
                  value={assassinTarget}
                  onChange={(event) => setAssassinTarget(event.target.value)}
                  className="w-full rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-stone-100 focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
                >
                  <option value="">請選擇</option>
                  {otherSeats.map((seat) => (
                    <option key={seat.id} value={seat.id}>
                      {nameOf(snapshot, seat.id)}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  data-testid="friends-assassinate"
                  disabled={busy || assassinTarget === ''}
                  onClick={() => onAction('assassinate', { targetId: Number(assassinTarget) })}
                  className="btn-primary w-full"
                >
                  執行刺殺
                </button>
              </div>
            )}

            {snapshot.phase !== 'finished' && !canAct && (
              <div
                data-testid="friends-waiting"
                role="status"
                aria-live="polite"
                className="rounded-sm border border-zinc-800 bg-zinc-950/60 p-4 text-sm text-stone-400"
              >
                等待其他座位完成目前階段。
                {actions.waitingFor.length > 0 && (
                  <span className="block text-xs text-stone-500">
                    等待：{actions.waitingFor.join('、')}
                  </span>
                )}
                {(view.pending?.ballots ?? 0) > 0 && (
                  <span className="block text-xs text-stone-500">
                    尚未投票：{view.pending.ballots} 個座位
                  </span>
                )}
                {(view.pending?.missions ?? 0) > 0 && (
                  <span className="block text-xs text-stone-500">
                    尚未出牌：{view.pending.missions} 個座位
                  </span>
                )}
              </div>
            )}
          </div>

          {snapshot.phase === 'finished' && (
            <div className="medieval-panel p-5 space-y-4">
              <h2 className="text-lg font-black text-gradient-gold">
                勝利：{view.winner === 'good' ? '正義陣營' : '邪惡陣營'}
              </h2>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {(snapshot.private.allRoles ?? []).map((entry) => (
                  <div key={entry.seatId} className="rounded-sm border border-zinc-800 p-3 text-sm">
                    <span className="font-bold text-stone-200">{entry.name}</span>
                    <span
                      className={`ml-2 ${entry.side === 'good' ? 'text-sky-300' : 'text-red-300'}`}
                    >
                      {entry.role}
                    </span>
                  </div>
                ))}
              </div>
              <div>
                <h3 className="mb-2 text-sm font-bold uppercase tracking-widest text-stone-400">
                  時間線
                </h3>
                <ol className="space-y-1 text-sm text-stone-400">
                  {(view.history ?? []).map((event, index) => (
                    <li key={`${event.type}-${index}`}>{describeEvent(snapshot, event)}</li>
                  ))}
                </ol>
              </div>
              {actions.canReplay && (
                <button
                  type="button"
                  data-testid="friends-replay"
                  disabled={busy}
                  onClick={onReplay}
                  className="btn-primary w-full"
                >
                  再玩一場（重新發牌）
                </button>
              )}
            </div>
          )}
        </div>

        <aside className="space-y-6">
          <div className="medieval-panel p-5">
            <h2 className="flex items-center gap-2 text-sm font-bold uppercase tracking-widest text-stone-400">
              <MessageSquare size={14} aria-hidden="true" /> 公開對話
            </h2>
            <ul className="mt-3 max-h-56 space-y-2 overflow-y-auto pr-1 text-sm">
              {(view.chat ?? []).length === 0 && (
                <li className="text-stone-500">尚無公開對話。</li>
              )}
              {(view.chat ?? []).map((message, index) => (
                <li key={`chat-${index}`} className="text-stone-300">
                  <span className="text-xs text-amber-400">
                    {message.senderId === 'system'
                      ? '系統'
                      : nameById.get(message.senderId) ?? '座位'}
                  </span>
                  <span className="ml-2">{message.text}</span>
                </li>
              ))}
            </ul>
            <form onSubmit={submitChat} className="mt-4 space-y-2">
              <label htmlFor="friends-chat-input" className="block text-xs text-stone-400">
                輸入公開訊息
              </label>
              <div className="flex gap-2">
                <input
                  id="friends-chat-input"
                  name="chatMessage"
                  data-testid="friends-chat-input"
                  type="text"
                  value={chatText}
                  onChange={(event) => setChatText(event.target.value)}
                  maxLength={400}
                  autoComplete="off"
                  disabled={!actions.canChat || busy}
                  className="min-w-0 flex-1 rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-stone-100 focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
                />
                <button
                  type="submit"
                  data-testid="friends-chat-send"
                  disabled={!actions.canChat || busy}
                  className="btn-secondary px-4 py-2 text-xs"
                >
                  送出
                </button>
              </div>
            </form>
          </div>

          <div className="medieval-panel p-5 space-y-3">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
              結構化表態
            </h2>
            <label htmlFor="friends-claim-target" className="block text-xs text-stone-400">
              對象
            </label>
            <select
              id="friends-claim-target"
              value={claimTarget}
              onChange={(event) => setClaimTarget(event.target.value)}
              disabled={!actions.canClaim || busy}
              className="w-full rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-stone-100 focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
            >
              <option value="">請選擇</option>
              {otherSeats.map((seat) => (
                <option key={seat.id} value={seat.id}>
                  {nameOf(snapshot, seat.id)}
                </option>
              ))}
            </select>
            <div className="flex gap-2">
              <button
                type="button"
                data-testid="friends-claim-accuse"
                disabled={!actions.canClaim || busy || claimTarget === ''}
                onClick={() => onAction('claim', { kind: 'accuse', targetId: Number(claimTarget) })}
                className="btn-secondary flex-1 px-3 py-2 text-xs"
              >
                公開指控
              </button>
              <button
                type="button"
                data-testid="friends-claim-defend"
                disabled={!actions.canClaim || busy || claimTarget === ''}
                onClick={() => onAction('claim', { kind: 'defend', targetId: Number(claimTarget) })}
                className="btn-secondary flex-1 px-3 py-2 text-xs"
              >
                公開辯護
              </button>
            </div>
            {(view.publicClaims ?? []).slice(-4).map((claim) => (
              <p key={claim.id} className="text-xs text-stone-500">
                {claim.text}
              </p>
            ))}
          </div>

          <div className="medieval-panel p-5 space-y-2">
            <label htmlFor="friends-private-note" className="block text-sm font-bold uppercase tracking-widest text-stone-400">
              <Eye size={14} className="mr-1 inline" aria-hidden="true" />
              私人筆記（只留在此瀏覽器）
            </label>
            <textarea
              id="friends-private-note"
              rows={3}
              maxLength={500}
              className="w-full rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-stone-100 focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
              placeholder="記下你的推理…"
              defaultValue={snapshot.private.note}
            />
          </div>

          <div className="medieval-panel p-4 text-xs text-stone-500 space-y-2">
            <p className="flex items-center gap-2">
              <Shield size={12} aria-hidden="true" /> 你的角色：{snapshot.private.roleLabel}
            </p>
            {snapshot.private.privateFacts.map((fact, index) => (
              <p key={`fact-${index}`}>
                湖中女神：{nameOf(snapshot, fact.targetId)} 是
                {fact.allegiance === 'good' ? '正義' : '邪惡'}
              </p>
            ))}
            <p className="flex items-center gap-2">
              <Vote size={12} aria-hidden="true" /> 未公開投票：{view.pending?.ballots ?? 0}
            </p>
            <p className="flex items-center gap-2">
              <Play size={12} aria-hidden="true" /> 未公開出牌：{view.pending?.missions ?? 0}
            </p>
            {phase === 'assassination' && <p className="text-red-400">刺客正在選擇目標…</p>}
            {phase === 'mission' && <p>任務牌內容在所有隊員出牌前不會公開。</p>}
            {phase === 'voting' && <p>投票內容在所有座位投票前不會公開。</p>}
            <p className="flex items-center gap-2">
              <Skull size={12} aria-hidden="true" /> 目前狀態：{status || '等待同步'}
            </p>
          </div>
        </aside>
      </div>
    </section>
  );
}
