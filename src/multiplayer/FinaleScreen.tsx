import { useEffect, useState, type FormEvent } from 'react';
import type { RoomSnapshot } from './api';
import { Hourglass, Shield, Sword } from 'lucide-react';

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

function secondsRemaining(ms: number): number {
  return Math.max(0, Math.ceil(ms / 1_000));
}

export default function FinaleScreen({
  snapshot,
  busy,
  status,
  onAction,
  onReplay,
}: Props) {
  const view = snapshot.finale;
  const [clock, setClock] = useState({
    revision: snapshot.revision,
    base: view?.remainingMs ?? 0,
    remaining: view?.remainingMs ?? 0,
  });
  const [chatText, setChatText] = useState('');
  // Each server poll supplies a fresh remainingMs; the local interval only
  // interpolates between those authoritative samples.
  useEffect(() => {
    if (!view?.active) return undefined;
    const serverRevision = snapshot.revision;
    const serverRemaining = view.remainingMs;
    const timer = window.setInterval(() => {
      setClock((current) =>
        current.revision === serverRevision && current.base === serverRemaining
          ? { ...current, remaining: Math.max(0, current.remaining - 250) }
          : { revision: serverRevision, base: serverRemaining, remaining: serverRemaining }
      );
    }, 250);
    return () => window.clearInterval(timer);
  }, [view?.active, snapshot.revision, view?.remainingMs, view]);
  const remaining = view?.active ? clock.remaining : 0;

  if (!view) return null;
  const self = view.self;
  const expired = remaining <= 0;
  const canAct = view.active && !expired && !busy;
  const submitChat = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!chatText.trim()) return;
    onAction('chat', { text: chatText.trim() });
    setChatText('');
  };

  const events = [...view.events].slice(-6).reverse();
  const seatAt = (x: number, y: number) =>
    view.seats.find((seat) => seat.x === x && seat.y === y);

  return (
    <section data-testid="friends-finale" className="mx-auto max-w-6xl space-y-6 pb-24">
      <header className="medieval-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs uppercase tracking-[0.35em] text-amber-500">
              Experimental finale · {snapshot.playerCount} seats
            </p>
            <h1 className="mt-1 text-3xl font-black text-gradient-gold">圓桌終局</h1>
            <p className="mt-1 text-sm text-stone-400">
              30 秒內完成最終對決；角色不會自動公開，只有位置、行動與嘗試紀錄是公開的。
            </p>
          </div>
          <div className="text-center" aria-live="polite">
            <p className="text-xs uppercase tracking-widest text-stone-500">剩餘時間</p>
            <p
              data-testid="friends-finale-timer"
              className={`font-mono text-5xl font-black tabular-nums ${
                expired ? 'text-red-400' : 'text-amber-300'
              }`}
            >
              {secondsRemaining(remaining)}s
            </p>
            <p className="text-xs text-stone-500">
              {view.active ? '伺服器時鐘為準' : '終局已結算'}
            </p>
          </div>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr]">
        <div className="medieval-panel p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
              抽象圓桌競技場
            </h2>
            <p className="flex items-center gap-1 text-xs text-stone-500">
              <Hourglass size={12} aria-hidden="true" /> {view.grid.width}×{view.grid.height}
            </p>
          </div>
          <div
            role="grid"
            aria-label="終局競技場"
            className="grid gap-1"
            style={{ gridTemplateColumns: `repeat(${view.grid.width}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: view.grid.height }, (_, y) =>
              Array.from({ length: view.grid.width }, (_, x) => {
                const occupant = seatAt(x, y);
                const isSelf = occupant?.seatId === snapshot.private.seatId;
                const isObstacle = view.obstacles.some(
                  (cell) => cell.x === x && cell.y === y
                );
                const isMove = Boolean(
                  self && self.legalMoves.some((cell) => cell.x === x && cell.y === y)
                );
                const label = isObstacle
                  ? '障礙'
                  : occupant
                    ? isSelf
                      ? '你'
                      : nameOf(snapshot, occupant.seatId)
                    : '空地';
                return (
                  <div
                    key={`${x}-${y}`}
                    role="gridcell"
                    aria-label={`(${x}, ${y}) ${label}`}
                    data-testid={`friends-finale-cell-${x}-${y}`}
                    className={`min-h-12 rounded-sm border p-1 text-center text-[10px] leading-tight ${
                      isObstacle
                        ? 'border-stone-600 bg-stone-800 text-stone-300'
                        : isSelf
                        ? 'border-sky-700 bg-sky-950/40 text-sky-200'
                        : occupant
                          ? 'border-amber-800 bg-amber-950/20 text-amber-200'
                          : 'border-zinc-800 bg-zinc-950/40 text-stone-600'
                    }`}
                  >
                    {isMove ? (
                      <button
                        type="button"
                        disabled={!canAct}
                        onClick={() => onAction('finale-move', { x, y })}
                        className="h-full w-full font-bold text-stone-300 hover:text-amber-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-500"
                      >
                        {label}
                      </button>
                    ) : (
                      <span>{label}</span>
                    )}
                    {occupant?.seatId === snapshot.private.seatId && self?.protected && (
                      <span className="mt-1 block text-[9px] text-emerald-400">盾</span>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <div className="mt-4 flex flex-wrap gap-2 text-xs text-stone-500">
            <span>嘗試：{view.attemptMade ? '已使用（一次為限）' : '尚未使用'}</span>
            {self && <span>你的位置：({self.x}, {self.y})</span>}
            {self?.protected && <span className="text-emerald-400">你正被保護</span>}
          </div>
        </div>

        <aside className="space-y-5">
          {view.active ? (
            <div className="medieval-panel space-y-4 p-5">
              <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
                你的可用行動
              </h2>
              {!self && (
                <p data-testid="friends-finale-waiting" className="text-sm text-stone-400">
                  你不是終局參與者；目前只能觀察公開位置與倒數。
                </p>
              )}
              {self && (
                <>
                  <p className="text-xs text-stone-500">
                    點擊相鄰空格移動；保護與刺殺只能對相鄰座位。
                  </p>
                  {self.protectTargets.length > 0 && (
                    <div className="space-y-2">
                      <p className="flex items-center gap-1 text-xs font-bold text-emerald-300">
                        <Shield size={12} aria-hidden="true" /> 保護相鄰座位（每人一次）
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {self.protectTargets.map((seatId) => (
                          <button
                            key={seatId}
                            type="button"
                            data-testid={`friends-finale-protect-${seatId}`}
                            disabled={!canAct || !snapshot.permittedActions.canFinaleProtect}
                            onClick={() => onAction('finale-protect', { targetId: seatId })}
                            className="btn-secondary px-3 py-2 text-xs"
                          >
                            保護 {nameOf(snapshot, seatId)}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {self.attemptTargets.length > 0 && (
                    <div className="space-y-2">
                      <p className="flex items-center gap-1 text-xs font-bold text-red-300">
                        <Sword size={12} aria-hidden="true" /> 最終刺殺（一次為限）
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {self.attemptTargets.map((seatId) => (
                          <button
                            key={seatId}
                            type="button"
                            data-testid={`friends-finale-attempt-${seatId}`}
                            disabled={!canAct || !snapshot.permittedActions.canFinaleAttempt}
                            onClick={() => onAction('finale-attempt', { targetId: seatId })}
                            className="btn-primary px-3 py-2 text-xs"
                          >
                            刺殺 {nameOf(snapshot, seatId)}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  {self.hasProtected && (
                    <p className="text-xs text-stone-500">你已使用過保護。</p>
                  )}
                  {!expired &&
                    !self.hasProtected &&
                    self.protectTargets.length === 0 &&
                    self.attemptTargets.length === 0 && (
                      <p className="text-xs text-stone-500">
                        目前沒有可保護或刺殺的相鄰座位；可先移動。
                      </p>
                    )}
                </>
              )}
              {expired && (
                <p className="text-sm font-bold text-amber-300" role="status">
                  時間到；等待伺服器結算（重新整理會取得正式結果）。
                </p>
              )}
            </div>
          ) : (
            <div className="medieval-panel space-y-3 p-5" data-testid="friends-finale-result">
              <h2 className="text-2xl font-black text-gradient-gold">
                勝利：{view.result?.winner === 'evil' ? '邪惡陣營' : '正義陣營'}
              </h2>
              <p className="text-sm text-stone-400">
                結算：{view.result?.reason ?? snapshot.public.endReason ?? '終局結束'}
              </p>
              <div className="space-y-1 text-sm">
                {(snapshot.private.allRoles ?? []).map((entry) => (
                  <p key={entry.seatId}>
                    <span className="font-bold text-stone-200">{entry.name}</span>
                    <span
                      className={`ml-2 ${
                        entry.side === 'good' ? 'text-sky-300' : 'text-red-300'
                      }`}
                    >
                      {entry.role}
                    </span>
                  </p>
                ))}
              </div>
              {snapshot.permittedActions.canReplay && (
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

          <div className="medieval-panel p-5">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
              公開終局紀錄
            </h2>
            <ol className="mt-2 space-y-1 text-xs text-stone-400">
              {events.length === 0 && <li>尚無公開事件。</li>}
              {events.map((event, index) => (
                <li key={`${event.at}-${event.kind}-${index}`}>
                  {event.kind === 'start' && '終局開始。'}
                  {event.kind === 'move' &&
                    `${nameOf(snapshot, event.seatId ?? 0)} 移動到 (${event.to?.x ?? 0}, ${
                      event.to?.y ?? 0
                    })。`}
                  {event.kind === 'attempt' &&
                    `${nameOf(snapshot, event.seatId ?? 0)} 作出了最終嘗試。`}
                  {event.kind === 'end' && `終局結束：${event.reason ?? '已結算'}`}
                </li>
              ))}
            </ol>
          </div>

          {view.active && (
            <div className="medieval-panel p-5">
              <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
                公開對話
              </h2>
              <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto text-xs">
                {(snapshot.public.chat ?? []).slice(-5).map((message, index) => (
                  <li key={index} className="text-stone-300">
                    <span className="text-amber-400">
                      {message.senderId === 'system'
                        ? '系統'
                        : nameOf(snapshot, message.senderId)}
                    </span>
                    <span className="ml-1">{message.text}</span>
                  </li>
                ))}
              </ul>
              <form onSubmit={submitChat} className="mt-3 flex gap-2">
                <input
                  type="text"
                  value={chatText}
                  onChange={(event) => setChatText(event.target.value)}
                  maxLength={400}
                  data-testid="friends-chat-input"
                  aria-label="終局公開訊息"
                  disabled={!snapshot.permittedActions.canChat || busy}
                  className="min-w-0 flex-1 rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-stone-100 focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
                />
                <button
                  type="submit"
                  data-testid="friends-chat-send"
                  disabled={!snapshot.permittedActions.canChat || busy}
                  className="btn-secondary px-3 py-2 text-xs"
                >
                  送出
                </button>
              </form>
            </div>
          )}

          <div className="medieval-panel p-4 text-xs text-stone-500">
            <p>你的角色：{snapshot.private.roleLabel ?? '觀察者'}</p>
            <p className="mt-1">AI 只用相同合法行動；角色不會因終局自動公開。</p>
            <p className="mt-1" aria-live="polite">
              {status || '等待同步'}
            </p>
          </div>
        </aside>
      </div>
    </section>
  );
}
