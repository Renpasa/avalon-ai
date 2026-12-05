import type { RoomSnapshot } from './api';
import { Eye, Shield, Skull } from 'lucide-react';

interface Props {
  snapshot: RoomSnapshot;
  busy: boolean;
  onConfirm: () => void;
}

export default function RoleScreen({ snapshot, busy, onConfirm }: Props) {
  const view = snapshot.private;
  const isGood = view.side === 'good';

  return (
    <section className="mx-auto max-w-2xl space-y-8 pb-24">
      <header className="space-y-3 text-center">
        <p className="text-xs font-black uppercase tracking-[0.3em] text-amber-500">
          你的祕密身分
        </p>
        <h1 className="text-4xl font-black text-gradient-gold">只給你一個人看</h1>
      </header>

      <div className="medieval-panel p-8 space-y-6 text-center">
        <div
          className={`inline-flex items-center justify-center rounded-full border-2 p-4 ${
            isGood
              ? 'border-blue-800 bg-blue-950/60 text-blue-300'
              : 'border-red-900 bg-red-950/60 text-red-300'
          }`}
        >
          {isGood ? <Shield size={30} aria-hidden="true" /> : <Skull size={30} aria-hidden="true" />}
        </div>
        <div>
          <p className="text-xs uppercase tracking-widest text-stone-500">角色</p>
          <p data-testid="friends-role" className="mt-2 text-3xl font-black text-amber-300">
            {view.roleLabel}
          </p>
          <p className="mt-1 text-sm text-stone-400">
            陣營：{isGood ? '正義' : '邪惡'}｜座位 {view.seatId + 1}
          </p>
        </div>

        <div className="rounded-sm border border-zinc-800 bg-zinc-950/60 p-4 text-left">
          <p className="flex items-center gap-2 text-xs font-bold uppercase tracking-widest text-stone-400">
            <Eye size={14} aria-hidden="true" /> 你合法看見的資訊
          </p>
          {view.visible.length === 0 ? (
            <p className="mt-2 text-sm text-stone-500">沒有額外夜間資訊。</p>
          ) : (
            <ul className="mt-2 space-y-1 text-sm text-stone-300">
              {view.visible.map((entry) => (
                <li key={entry.id}>
                  {entry.name}：<span className="text-amber-300">{entry.label}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {snapshot.permittedActions.canConfirmRole ? (
          <button
            type="button"
            data-testid="friends-confirm-role"
            onClick={onConfirm}
            disabled={busy}
            className="btn-primary w-full"
          >
            我看清楚了，進入圓桌
          </button>
        ) : (
          <p
            data-testid="friends-waiting"
            role="status"
            aria-live="polite"
            className="rounded-sm border border-zinc-800 bg-zinc-950/60 p-4 text-sm text-stone-400"
          >
            已確認角色，等待其他玩家…
          </p>
        )}
      </div>
    </section>
  );
}
