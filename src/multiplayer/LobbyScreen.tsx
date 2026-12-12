import { useState } from 'react';
import type { RoomSnapshot } from './api';
import { Check, Copy, Crown, UserRound } from 'lucide-react';

interface Props {
  snapshot: RoomSnapshot;
  busy: boolean;
  onReady: (ready: boolean) => void;
  onStart: () => void;
}

export default function LobbyScreen({ snapshot, busy, onReady, onStart }: Props) {
  const [copied, setCopied] = useState(false);
  const self = snapshot.seats.find((seat) => seat.id === snapshot.private.seatId);
  const isHost = snapshot.private.seatId === snapshot.hostSeat;
  const humanSeats = snapshot.seats.filter((seat) => seat.kind === 'human');
  const readyCount = humanSeats.filter((seat) => seat.ready).length;

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(snapshot.joinCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <section className="mx-auto max-w-4xl space-y-8 pb-24">
      <header className="space-y-3 text-center">
        <p className="text-xs font-black uppercase tracking-[0.3em] text-amber-500">Lobby</p>
        <h1 className="text-4xl font-black text-gradient-gold">圓桌大廳</h1>
        <div className="flex items-center justify-center gap-3">
          <span className="text-sm text-stone-400">邀請碼</span>
          <span
            data-testid="friends-room-code"
            className="rounded-sm border-2 border-amber-900/50 bg-zinc-950 px-4 py-2 font-mono text-2xl tracking-[0.35em] text-amber-300"
          >
            {snapshot.joinCode}
          </span>
          <button
            type="button"
            onClick={copyCode}
            className="btn-secondary px-4 py-2 text-xs"
            aria-label="複製邀請碼"
          >
            {copied ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
          </button>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {Array.from({ length: snapshot.playerCount }, (_, seatId) => {
          const seat = snapshot.seats.find((entry) => entry.id === seatId);
          return (
            <div
              key={seatId}
              data-testid={`friends-seat-${seatId}`}
              className={`medieval-panel min-h-32 p-4 text-center ${
                seat ? 'border-amber-900/50' : 'border-zinc-800 opacity-60'
              }`}
            >
              <p className="text-xs font-bold uppercase tracking-widest text-stone-500">
                Seat {seatId + 1}
              </p>
              {seat ? (
                <>
                  <p className="mt-2 truncate text-lg font-bold text-stone-200">{seat.name}</p>
                  <p className="mt-1 text-xs text-stone-400">
                    {seat.kind === 'ai' ? 'AI 座位' : '真人'}
                  </p>
                  {seat.id === snapshot.hostSeat && (
                    <p className="mt-1 inline-flex items-center gap-1 text-xs text-amber-400">
                      <Crown size={12} aria-hidden="true" /> 主持人
                    </p>
                  )}
                  <p className={`mt-2 text-xs font-bold ${seat.ready ? 'text-emerald-400' : 'text-stone-500'}`}>
                    {seat.ready ? '已準備' : '未準備'}
                  </p>
                </>
              ) : (
                <p className="mt-6 text-xs text-stone-500">等待朋友或 AI 補位</p>
              )}
            </div>
          );
        })}
      </div>

      <div className="medieval-panel p-6 space-y-4 text-sm text-stone-400">
        <p className="flex items-center gap-2">
          <UserRound size={16} aria-hidden="true" />
          目前真人座位 {humanSeats.length}／{snapshot.playerCount}，已準備 {readyCount}。
          <span className="ml-2 rounded-sm border border-amber-900/50 px-2 py-0.5 text-xs text-amber-300">
            {snapshot.variantLabel}
          </span>
        </p>
        <p>
          開始時，空位會由 AI-1 至 AI-{snapshot.playerCount} 的虛構角色補滿（AI 也使用本機
          mock 模式）。本局比例：{snapshot.composition.good} 正義／{snapshot.composition.evil}
          邪惡；任務人數 {snapshot.missionSizes.join('／')}。
        </p>
        <p>至少需要 2 位真人，且所有真人皆已準備，主持人才能開始。</p>
        <div className="flex flex-col gap-3 pt-2 sm:flex-row">
          <button
            type="button"
            data-testid="friends-ready"
            onClick={() => onReady(!self?.ready)}
            disabled={busy}
            className="btn-secondary flex-1"
          >
            {self?.ready ? '取消準備' : '我準備好了'}
          </button>
          {isHost && (
            <button
              type="button"
              data-testid="friends-start"
              onClick={onStart}
              disabled={busy}
              className="btn-primary flex-1"
            >
              開始遊戲
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
