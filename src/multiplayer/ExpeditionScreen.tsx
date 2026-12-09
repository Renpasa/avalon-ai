import { useState, type FormEvent } from 'react';
import type { ExpeditionEventView, ExpeditionView, RoomSnapshot } from './api';
import { Skull, Swords, Target } from 'lucide-react';

interface Props {
  snapshot: RoomSnapshot;
  busy: boolean;
  status: string;
  onAction: (type: string, payload: Record<string, unknown>) => void;
}

function nameOf(snapshot: RoomSnapshot, seatId: number): string {
  return snapshot.seats.find((seat) => seat.id === seatId)?.name ?? `座位 ${seatId}`;
}

function describeEvent(
  snapshot: RoomSnapshot,
  event: ExpeditionEventView
): string {
  const name = event.seatId === undefined ? '' : nameOf(snapshot, event.seatId);
  switch (event.kind) {
    case 'spawn':
      return `${name} 進入地圖 (${event.to?.x ?? 0}, ${event.to?.y ?? 0})`;
    case 'move':
      return `${name} 移動到 (${event.to?.x ?? 0}, ${event.to?.y ?? 0})`;
    case 'attack':
      return `${name} 攻擊 ${
        event.target === 'guardian'
          ? '守衛'
          : nameOf(snapshot, typeof event.target === 'number' ? event.target : 0)
      }（${event.damage ?? 0} 傷害）`;
    case 'interact':
      if (event.note === 'sabotage') return `${name} 破壞了目標`;
      if (event.note === 'stagger') return `${name} 牽制守衛`;
      return `${name} 完成目標互動`;
    case 'wait':
      return `${name} 等待`;
    case 'guardian':
      if (event.note === 'staggered') return '守衛被牽制，本回合不行動';
      if (event.note === 'defeated') return '守衛被擊退';
      return `守衛攻擊 ${name}（${event.damage ?? 0} 傷害）`;
    case 'down':
      return `${name} 倒下`;
    case 'turn':
      return `第 ${event.turn} 回合開始`;
    case 'end':
      return `遠征結束：${event.outcome === 'success' ? '成功' : '失敗'}`;
    default:
      return '遭遇事件';
  }
}

export function InjuredBadge() {
  return (
    <span
      data-testid="friends-injured-badge"
      className="inline-flex items-center gap-1 rounded-sm border border-red-900 bg-red-950/50 px-2 py-1 text-xs font-bold text-red-300"
    >
      <Skull size={12} aria-hidden="true" /> Injured — council only
    </span>
  );
}

export function ExpeditionReturnPanel({ snapshot }: { snapshot: RoomSnapshot }) {
  const result = snapshot.public.expeditionResult;
  if (!result) return null;
  return (
    <section
      data-testid="friends-expedition-result"
      className="medieval-panel space-y-2 p-5"
      aria-live="polite"
    >
      <h2 className="text-lg font-black text-gradient-gold">
        遠征結果：{result.outcome === 'success' ? '成功' : '失敗'}
      </h2>
      <p className="text-sm text-stone-300">
        回合數 <span data-testid="friends-expedition-result-turns">{result.turnCount}</span>
        ／受傷座位：
        <span data-testid="friends-expedition-result-injuries">
          {result.injuredNames.length > 0 ? result.injuredNames.join('、') : '無'}
        </span>
      </p>
      <p className="text-sm text-stone-300">
        返回：{result.returnedNames?.length > 0 ? result.returnedNames.join('、') : '無'}
        ／未返回：{result.absentNames?.length > 0 ? result.absentNames.join('、') : '無'}
      </p>
      {snapshot.private.expeditionWitness && snapshot.private.expeditionWitness.length > 0 && (
        <details className="rounded-sm border border-stone-800 bg-stone-950/40 p-2 text-xs text-stone-400">
          <summary className="cursor-pointer font-bold text-stone-300">
            你的私人遠征觀察（只有你看見）
          </summary>
          <ul className="mt-2 space-y-1">
            {snapshot.private.expeditionWitness.slice(-8).map((event, index) => (
              <li key={`${event.turn}-${event.kind}-${index}`}>
                第 {event.turn} 回合 · {event.kind === 'attack' ? '攻擊' : event.kind}
                {event.clarity === 'ambiguous' ? '（只聽到聲音，無法辨識）' : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
      <p data-testid="friends-expedition-result-note" className="text-xs text-stone-500">
        {result.note}
      </p>
      <p className="text-xs text-stone-500">
        公開結果只有成敗、回合與受傷座位；誰攻擊誰不是公開證據。
      </p>
    </section>
  );
}

function Cell({
  snapshot,
  view,
  x,
  y,
  busy,
  onAction,
}: {
  snapshot: RoomSnapshot;
  view: ExpeditionView;
  x: number;
  y: number;
  busy: boolean;
  onAction: Props['onAction'];
}) {
  const occupant =
    view.participants.find((entry) => entry.x === x && entry.y === y && !entry.down) ??
    view.participants.find((entry) => entry.x === x && entry.y === y);
  const isSelf = occupant?.seatId === view.self.seatId;
  const isGuardian = view.guardian.x === x && view.guardian.y === y && view.guardian.hp > 0;
  const isObjective = view.objective.x === x && view.objective.y === y;
  const isMove = view.legalMoves.some((move) => move.x === x && move.y === y);
  const label = isGuardian
    ? '守衛'
    : isObjective
      ? '目標'
      : occupant
        ? isSelf
          ? '你'
          : nameOf(snapshot, occupant.seatId)
        : '空地';
  return (
    <div
      role="gridcell"
      aria-label={`(${x}, ${y}) ${label}`}
      className={`min-h-14 rounded-sm border p-1 text-center text-[10px] leading-tight ${
        isGuardian
          ? 'border-red-800 bg-red-950/50 text-red-300'
          : isObjective
            ? 'border-amber-700 bg-amber-950/40 text-amber-300'
            : occupant?.down
              ? 'border-zinc-800 bg-zinc-950/80 text-stone-600'
              : isSelf
                ? 'border-sky-700 bg-sky-950/40 text-sky-200'
                : occupant
                  ? 'border-emerald-800 bg-emerald-950/30 text-emerald-200'
                  : 'border-zinc-800 bg-zinc-950/40 text-stone-600'
      }`}
    >
      {isMove ? (
        <button
          type="button"
          data-testid={`friends-expedition-cell-${x}-${y}`}
          disabled={busy}
          onClick={() => onAction('expedition', { action: 'move', x, y })}
          className="h-full w-full font-bold text-stone-300 hover:text-amber-200 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-500"
        >
          {label}
        </button>
      ) : (
        <span data-testid={`friends-expedition-cell-${x}-${y}`}>{label}</span>
      )}
      {occupant && (
        <span className="mt-1 block text-[9px]">
          HP {occupant.hp}/{occupant.maxHp}｜AP {occupant.ap}/{occupant.maxAp}
        </span>
      )}
    </div>
  );
}

export default function ExpeditionScreen({ snapshot, busy, status, onAction }: Props) {
  const [chatText, setChatText] = useState('');
  const [claimTarget, setClaimTarget] = useState('');
  const view = snapshot.expedition;
  const injured = (snapshot.public.injuredSeatIds ?? []).includes(snapshot.private.seatId);
  const team = snapshot.public.expedition?.team ?? [];
  const turnLabel = view ? `第 ${view.turn}／${view.maxTurns} 回合` : '遠征進行中';
  const otherSeats = snapshot.seats.filter((seat) => seat.id !== snapshot.private.seatId);
  const actions = snapshot.permittedActions;
  const submitChat = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!chatText.trim()) return;
    onAction('chat', { text: chatText.trim() });
    setChatText('');
  };

  if (!view) {
    return (
      <section data-testid="friends-expedition" className="mx-auto max-w-4xl space-y-6 pb-24">
        <header className="medieval-panel space-y-3 p-6 text-center">
          <p className="text-xs uppercase tracking-[0.3em] text-amber-500">Expedition</p>
          <h1 className="text-3xl font-black text-gradient-gold">遠征隊已離開議會</h1>
          <p data-testid="friends-expedition-waiting" className="text-sm text-stone-400">
            你在議會等待。地圖、HP、行動與私人事件只對獲准的遠征隊座位可見。
          </p>
          {injured && <InjuredBadge />}
        </header>
        <div className="medieval-panel space-y-2 p-5 text-sm text-stone-300">
          <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">遠征隊</h2>
          <ul className="space-y-1">
            {team.map((seatId) => (
              <li key={seatId}>{nameOf(snapshot, seatId)}</li>
            ))}
          </ul>
        </div>
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          <div className="medieval-panel p-5">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
              議會公開對話
            </h2>
            <ul className="mt-3 max-h-48 space-y-2 overflow-y-auto pr-1 text-sm">
              {(snapshot.public.chat ?? []).length === 0 && (
                <li className="text-stone-500">尚無公開對話。</li>
              )}
              {(snapshot.public.chat ?? []).map((message, index) => (
                <li key={`waiting-chat-${index}`} className="text-stone-300">
                  <span className="text-xs text-amber-400">
                    {message.senderId === 'system'
                      ? '系統'
                      : nameOf(snapshot, message.senderId)}
                  </span>
                  <span className="ml-2">{message.text}</span>
                </li>
              ))}
            </ul>
            <form onSubmit={submitChat} className="mt-4 flex gap-2">
              <input
                data-testid="friends-chat-input"
                type="text"
                value={chatText}
                onChange={(event) => setChatText(event.target.value)}
                maxLength={400}
                autoComplete="off"
                disabled={!actions.canChat || busy}
                aria-label="公開訊息"
                className="min-w-0 flex-1 rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-stone-100 focus-visible:border-amber-500"
              />
              <button
                type="submit"
                data-testid="friends-chat-send"
                disabled={!actions.canChat || busy}
                className="btn-secondary px-4 py-2 text-xs"
              >
                送出
              </button>
            </form>
          </div>
          <div className="medieval-panel space-y-3 p-5">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
              結構化表態
            </h2>
            <select
              data-testid="friends-claim-target"
              value={claimTarget}
              onChange={(event) => setClaimTarget(event.target.value)}
              disabled={!actions.canClaim || busy}
              aria-label="表態對象"
              className="w-full rounded-sm border-2 border-zinc-700 bg-zinc-950 px-3 py-2 text-sm text-stone-100 focus-visible:border-amber-500"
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
                onClick={() =>
                  onAction('claim', { kind: 'accuse', targetId: Number(claimTarget) })
                }
                className="btn-secondary flex-1 px-3 py-2 text-xs"
              >
                公開指控
              </button>
              <button
                type="button"
                data-testid="friends-claim-defend"
                disabled={!actions.canClaim || busy || claimTarget === ''}
                onClick={() =>
                  onAction('claim', { kind: 'defend', targetId: Number(claimTarget) })
                }
                className="btn-secondary flex-1 px-3 py-2 text-xs"
              >
                公開辯護
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const self = view.self;
  const canMove = (dx: number, dy: number) =>
    view.legalMoves.some((move) => move.x === self.x + dx && move.y === self.y + dy);
  const move = (dx: number, dy: number) => {
    const x = self.x + dx;
    const y = self.y + dy;
    if (!view.legalMoves.some((entry) => entry.x === x && entry.y === y)) return;
    onAction('expedition', { action: 'move', x, y });
  };

  return (
    <section data-testid="friends-expedition" className="mx-auto max-w-6xl space-y-6 pb-24">
      <header className="medieval-panel p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-[0.3em] text-amber-500">Expedition variant</p>
            <h1 className="mt-1 text-2xl font-black text-gradient-gold">
              {turnLabel}｜<span data-testid="friends-expedition-turn">{view.turn}</span>／
              {view.maxTurns}
            </h1>
            <p
              data-testid="friends-expedition-objective"
              className="mt-1 flex items-center gap-1 text-xs text-stone-400"
            >
              <Target size={12} aria-hidden="true" />
              目標：抵達 ({view.objective.x}, {view.objective.y}) 並互動
            </p>
            {view.ambush ? (
              <p data-testid="friends-expedition-ambush" className="mt-1 text-xs font-bold text-red-300">
                埋伏：有守衛
              </p>
            ) : (
              <p
                data-testid="friends-expedition-no-ambush"
                className="mt-1 text-xs font-bold text-emerald-300"
              >
                無埋伏：只有目標，沒有守衛或強制戰鬥
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span data-testid="friends-expedition-hp" className="font-bold text-emerald-300">
              HP {self.hp}/{self.maxHp}
            </span>
            <span data-testid="friends-expedition-ap" className="font-bold text-sky-300">
              AP {self.ap}/{self.maxAp}
            </span>
            {injured && <InjuredBadge />}
          </div>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.6fr_1fr]">
        <div className="medieval-panel space-y-4 p-5">
          <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
            遠征地圖（7×5，正交移動）
          </h2>
          <div
            data-testid="friends-expedition-grid"
            role="grid"
            aria-label="遠征地圖"
            className="grid gap-1"
            style={{ gridTemplateColumns: `repeat(${view.grid.width}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: view.grid.height }, (_, y) =>
              Array.from({ length: view.grid.width }, (_, x) => (
                <Cell
                  key={`${x}-${y}`}
                  snapshot={snapshot}
                  view={view}
                  x={x}
                  y={y}
                  busy={busy}
                  onAction={onAction}
                />
              ))
            )}
          </div>
          <p className="text-xs text-stone-500">
            {view.ambush
              ? `守衛 HP ${view.guardian.hp}/${view.guardian.maxHp}；距離 2 格內的隊員每回合會被攻擊 1 點。攻擊後需等待一回合才能再次攻擊。`
              : '無埋伏：沒有守衛、守衛攻擊或守衛提示；完成目標即可。'}
          </p>
        </div>

        <div className="space-y-6">
          <div className="medieval-panel space-y-3 p-5">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">行動</h2>
            {self.down ? (
              <p className="text-sm font-bold text-red-300">你已倒下，只能等待隊伍返回議會。</p>
            ) : self.ap <= 0 ? (
              <p className="text-sm text-stone-400">本回合 AP 已用完，等待其他隊員。</p>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-2">
                  <span />
                  <button
                    type="button"
                    data-testid="friends-expedition-move-up"
                    disabled={busy || !canMove(0, -1)}
                    onClick={() => move(0, -1)}
                    className="btn-secondary px-2 py-2 text-xs"
                  >
                    ↑
                  </button>
                  <span />
                  <button
                    type="button"
                    data-testid="friends-expedition-move-left"
                    disabled={busy || !canMove(-1, 0)}
                    onClick={() => move(-1, 0)}
                    className="btn-secondary px-2 py-2 text-xs"
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    data-testid="friends-expedition-wait"
                    disabled={busy || !view.canWait}
                    onClick={() => onAction('expedition', { action: 'wait' })}
                    className="btn-secondary px-2 py-2 text-xs"
                  >
                    等待
                  </button>
                  <button
                    type="button"
                    data-testid="friends-expedition-move-right"
                    disabled={busy || !canMove(1, 0)}
                    onClick={() => move(1, 0)}
                    className="btn-secondary px-2 py-2 text-xs"
                  >
                    →
                  </button>
                  <span />
                  <button
                    type="button"
                    data-testid="friends-expedition-move-down"
                    disabled={busy || !canMove(0, 1)}
                    onClick={() => move(0, 1)}
                    className="btn-secondary px-2 py-2 text-xs"
                  >
                    ↓
                  </button>
                  <span />
                </div>

                {view.ambush && (
                  <button
                    type="button"
                    data-testid="friends-expedition-attack-guardian"
                    disabled={busy || !view.canAttackGuardian}
                    onClick={() => onAction('expedition', { action: 'attack', target: 'guardian' })}
                    className="btn-secondary w-full"
                  >
                    <Swords size={14} className="mr-1 inline" aria-hidden="true" /> 攻擊守衛
                  </button>
                )}

                {(view.canInteractObjective || view.canInteractGuardian) && (
                  <button
                    type="button"
                    data-testid="friends-expedition-interact"
                    disabled={busy}
                    onClick={() => onAction('expedition', { action: 'interact' })}
                    className="btn-primary w-full"
                  >
                    {view.canInteractObjective ? '與目標互動' : '牽制守衛'}
                  </button>
                )}

                {view.canInteractObjective && snapshot.private.side === 'evil' && (
                  <button
                    type="button"
                    data-testid="friends-expedition-sabotage"
                    disabled={busy}
                    onClick={() => onAction('expedition', { action: 'interact', sabotage: true })}
                    className="btn-secondary w-full text-red-300"
                  >
                    暗中破壞目標
                  </button>
                )}

                {view.canAttackTeammate &&
                  view.attackableTeammateIds.map((seatId) => (
                    <button
                      key={seatId}
                      type="button"
                      data-testid={`friends-expedition-attack-${seatId}`}
                      disabled={busy}
                      onClick={() => onAction('expedition', { action: 'attack', target: seatId })}
                      className="btn-secondary w-full text-red-300"
                    >
                      {snapshot.private.side === 'good'
                        ? `反擊 ${nameOf(snapshot, seatId)}（目擊敵對行為）`
                        : `攻擊 ${nameOf(snapshot, seatId)}`}
                    </button>
                  ))}
              </>
            )}
            <p className="text-xs text-stone-500">目前狀態：{status || '等待同步'}</p>
          </div>

          <div className="medieval-panel space-y-2 p-5">
            <h2 className="text-sm font-bold uppercase tracking-widest text-stone-400">
              遠征事件（只對隊員可見）
            </h2>
            <ol
              data-testid="friends-expedition-events"
              className="max-h-64 space-y-1 overflow-y-auto text-xs text-stone-400"
            >
              {view.events.slice(-24).map((event, index) => (
                <li key={`${event.turn}-${event.kind}-${index}`}>{describeEvent(snapshot, event)}</li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </section>
  );
}
