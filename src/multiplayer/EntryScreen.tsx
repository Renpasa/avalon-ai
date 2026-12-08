import { useState, type FormEvent } from 'react';
import { createRoom, joinRoom, ApiError, type JoinResult, type RoomMode } from './api';
import { Swords, Users } from 'lucide-react';

interface Props {
  onJoined: (result: JoinResult) => void;
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'ROOM_NOT_FOUND') return '找不到這個房間，請確認邀請碼。';
    if (error.code === 'ROOM_FULL') return '房間已滿，請建立新房間。';
    if (error.code === 'DUPLICATE_NAME') return '這個顯示名稱已在房間內，請換一個。';
    if (error.code === 'ROOM_STARTED') return '這場遊戲已經開始，無法加入。';
    if (error.status === 429) return '操作太頻繁，請稍候再試。';
    if (error.status === 410) return '房間已過期。';
    return error.message;
  }
  if (error instanceof TypeError) return '無法連線到本機房間伺服器，請確認已執行 pnpm server。';
  return '發生未預期的錯誤。';
}

export default function EntryScreen({ onJoined }: Props) {
  const [name, setName] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [mode, setMode] = useState<RoomMode>('classic');
  const [seats, setSeats] = useState(5);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const intent =
      submitter instanceof HTMLButtonElement ? submitter.value : 'create';
    setBusy(true);
    setError('');
    try {
      const result =
        intent === 'join'
          ? await joinRoom(joinCode, name)
          : await createRoom(name, mode, seats);
      onJoined(result);
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section data-testid="friends-entry" className="mx-auto max-w-2xl space-y-8 pb-20">
      <header className="space-y-4 text-center pt-6">
        <div className="inline-flex items-center justify-center p-3 rounded-full bg-[#8b0000]/80 border border-[#4a0000] shadow-[0_0_20px_rgba(212,175,55,0.4)]">
          <Users className="text-[#f4ecd8]" size={28} aria-hidden="true" />
        </div>
        <h1 className="text-4xl md:text-5xl font-black uppercase tracking-tight text-gradient-gold">
          Friends at the Round Table
        </h1>
        <p className="text-sm text-stone-400">
          模式：<span className="text-amber-400 font-bold">{mode === 'expedition' ? 'Expedition' : 'Classic'} · {seats} 座位 (local mock)</span>
          ｜本機房間，AI 其餘座位
        </p>
      </header>

      <form
        onSubmit={handleSubmit}
        noValidate
        className="medieval-panel p-8 space-y-6"
        aria-describedby="friends-entry-status"
      >
        <div className="space-y-2">
          <label htmlFor="friends-name" className="block text-sm font-bold text-amber-300">
            顯示名稱
          </label>
          <input
            id="friends-name"
            name="displayName"
            data-testid="friends-name"
            type="text"
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="nickname"
            maxLength={24}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? 'friends-entry-error' : undefined}
            className="w-full rounded-sm border-2 border-zinc-700 bg-zinc-950 px-4 py-3 text-stone-100 outline-none focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
            placeholder="例如：亞瑟"
          />
        </div>

        <div className="space-y-2">
          <label htmlFor="friends-join-code" className="block text-sm font-bold text-amber-300">
            邀請碼（加入時填寫）
          </label>
          <input
            id="friends-join-code"
            name="joinCode"
            data-testid="friends-join-code"
            type="text"
            value={joinCode}
            onChange={(event) => setJoinCode(event.target.value.toUpperCase())}
            autoComplete="off"
            inputMode="text"
            maxLength={6}
            className="w-full rounded-sm border-2 border-zinc-700 bg-zinc-950 px-4 py-3 font-mono text-2xl tracking-[0.4em] text-stone-100 outline-none focus-visible:border-amber-500 focus-visible:ring-2 focus-visible:ring-amber-500/60"
            placeholder="A1B2C3"
          />
        </div>

        <fieldset className="space-y-2" data-testid="friends-mode">
          <legend className="text-sm font-bold text-amber-300">房間模式</legend>
          <div className="flex flex-col gap-2 sm:flex-row">
            <label
              className={`flex flex-1 cursor-pointer items-center gap-2 rounded-sm border-2 px-3 py-2 text-sm ${
                mode === 'classic'
                  ? 'border-amber-600 bg-amber-950/40 text-amber-200'
                  : 'border-zinc-700 bg-zinc-950 text-stone-300'
              }`}
            >
              <input
                type="radio"
                name="roomMode"
                value="classic"
                data-testid="friends-mode-classic"
                checked={mode === 'classic'}
                onChange={() => setMode('classic')}
              />
              Classic（預設）
            </label>
            <label
              className={`flex flex-1 cursor-pointer items-center gap-2 rounded-sm border-2 px-3 py-2 text-sm ${
                mode === 'expedition'
                  ? 'border-amber-600 bg-amber-950/40 text-amber-200'
                  : 'border-zinc-700 bg-zinc-950 text-stone-300'
              }`}
            >
              <input
                type="radio"
                name="roomMode"
                value="expedition"
                data-testid="friends-mode-expedition"
                checked={mode === 'expedition'}
                onChange={() => setMode('expedition')}
              />
              Expedition（實驗）
            </label>
          </div>
        </fieldset>

        <fieldset className="space-y-2" data-testid="friends-seats">
          <legend className="text-sm font-bold text-amber-300">座位數</legend>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[5, 7, 10, 12].map((count) => (
              <label
                key={count}
                className={`flex cursor-pointer items-center gap-2 rounded-sm border-2 px-3 py-2 text-sm ${
                  seats === count
                    ? 'border-amber-600 bg-amber-950/40 text-amber-200'
                    : 'border-zinc-700 bg-zinc-950 text-stone-300'
                }`}
              >
                <input
                  type="radio"
                  name="seatCount"
                  value={count}
                  data-testid={`friends-seats-${count}`}
                  checked={seats === count}
                  onChange={() => setSeats(count)}
                />
                {count} 人
              </label>
            ))}
          </div>
          <p className="text-xs text-stone-500">
            {mode === 'expedition' && [7, 10, 12].includes(seats)
              ? '此組合使用實驗性 30 秒圓桌終局；5 人 Expedition 仍是既有對照。'
              : 'Classic 5 人為 R0 對照；7/10 人保留既有 Classic 角色表。'}
          </p>
        </fieldset>

        <div className="flex flex-col gap-3 sm:flex-row">
          <button
            type="submit"
            name="intent"
            value="create"
            data-testid="friends-create"
            className="btn-primary flex-1"
          >
            建立房間
          </button>
          <button
            type="submit"
            name="intent"
            value="join"
            data-testid="friends-join"
            className="btn-secondary flex-1"
          >
            加入房間
          </button>
        </div>

        <p
          id="friends-entry-status"
          aria-live="polite"
          role="status"
          className="min-h-6 text-sm text-stone-400"
        >
          {busy ? '正在連線到本機房間伺服器…' : '建立房間後，將邀請碼分享給朋友。'}
        </p>
        {error && (
          <p id="friends-entry-error" role="alert" className="text-sm font-bold text-red-400">
            {error}
          </p>
        )}

        <p className="flex items-center gap-2 text-xs text-stone-500">
          <Swords size={14} aria-hidden="true" />
          建立模式：{mode === 'expedition' ? 'Expedition' : 'Classic'} · {seats} 座位；只連接
          127.0.0.1:3101，不會呼叫任何外部 AI 服務。
        </p>
      </form>
    </section>
  );
}
