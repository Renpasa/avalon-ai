import { useCallback, useEffect, useState } from 'react';
import {
  ApiError,
  clearSession,
  getSnapshot,
  isActionPermitted,
  leaveRoom,
  loadSession,
  replayRoom,
  saveSession,
  sendAction,
  setReady,
  startRoom,
  type JoinResult,
  type RoomSnapshot,
  type Session,
} from './api';
import EntryScreen from './EntryScreen';
import LobbyScreen from './LobbyScreen';
import RoleScreen from './RoleScreen';
import GameScreen from './GameScreen';
import ExpeditionScreen from './ExpeditionScreen';
import FinaleScreen from './FinaleScreen';
import { DoorOpen } from 'lucide-react';

interface Props {
  onExit: () => void;
}

function messageFor(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return '操作太頻繁，請稍候再試。';
    if (error.status === 410) return '房間已過期。';
    if (error.status === 403) return '座位憑證失效，請重新加入房間。';
    if (error.status === 404) return '房間不存在。';
    return error.message;
  }
  return '無法連線到本機房間伺服器。';
}

export default function MultiplayerApp({ onExit }: Props) {
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const [snapshot, setSnapshot] = useState<RoomSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const applySnapshot = useCallback((next: RoomSnapshot) => {
    setSnapshot((current) => (!current || next.revision >= current.revision ? next : current));
  }, []);

  useEffect(() => {
    if (!session) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    let working = false;
    const load = async () => {
      if (working) return;
      working = true;
      try {
        const next = await getSnapshot(session.roomId, session.seatId, session.token);
        if (!cancelled) applySnapshot(next);
      } catch (caught) {
        if (cancelled) return;
        if (caught instanceof ApiError && (caught.status === 403 || caught.status === 404 || caught.status === 410)) {
          clearSession();
          setSession(null);
          setError(messageFor(caught));
        }
      } finally {
        working = false;
      }
    };
    void load();
    const timer = window.setInterval(() => {
      void load();
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [session, applySnapshot]);

  const handleJoined = (joined: JoinResult) => {
    const next: Session = {
      roomId: joined.roomId,
      seatId: joined.seatId,
      token: joined.token,
    };
    saveSession(next);
    setSession(next);
    setSnapshot(joined);
    setStatus('已進入房間。');
    setError('');
  };

  const runAction = async (type: string, payload: Record<string, unknown>) => {
    if (!session || !snapshot || busy) return;
    setBusy(true);
    setError('');
    try {
      const next = await sendAction(
        session,
        snapshot.revision,
        crypto.randomUUID(),
        type,
        payload
      );
      applySnapshot(next);
      setStatus('已同步最新桌面。');
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 403) {
        clearSession();
        setSession(null);
        setSnapshot(null);
        setError(messageFor(caught));
      } else if (caught instanceof ApiError && caught.status === 409) {
        let fresh: RoomSnapshot | null = null;
        try {
          fresh = await getSnapshot(session.roomId, session.seatId, session.token);
          applySnapshot(fresh);
        } catch {
          // The polling loop will report an unrecoverable seat error.
        }
        if (fresh && isActionPermitted(fresh.permittedActions, type)) {
          try {
            const retried = await sendAction(
              session,
              fresh.revision,
              crypto.randomUUID(),
              type,
              payload
            );
            applySnapshot(retried);
            setStatus('已同步最新桌面。');
            setError('');
            return;
          } catch (retryError) {
            setError(messageFor(retryError));
            return;
          }
        }
        setError('桌面已更新，請依最新狀態再試一次。');
      } else {
        setError(messageFor(caught));
      }
    } finally {
      setBusy(false);
    }
  };

  const toggleReady = async (ready: boolean) => {
    if (!session || busy) return;
    setBusy(true);
    setError('');
    try {
      applySnapshot(await setReady(session, ready));
      setStatus(ready ? '已準備。' : '已取消準備。');
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!session || busy) return;
    setBusy(true);
    setError('');
    try {
      applySnapshot(await startRoom(session));
      setStatus('遊戲開始，請確認你的角色。');
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  };

  const replay = async () => {
    if (!session || busy) return;
    setBusy(true);
    setError('');
    try {
      applySnapshot(await replayRoom(session));
      setStatus('新的一局已發牌。');
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    if (session) {
      try {
        await leaveRoom(session);
      } catch {
        // Leaving is best-effort; the local capability is dropped regardless.
      }
    }
    clearSession();
    setSession(null);
    setSnapshot(null);
    setStatus('');
    setError('');
    onExit();
  };

  if (!session) {
    return (
      <div className="space-y-4">
        {error && (
          <p role="alert" className="mx-auto max-w-2xl text-center text-sm font-bold text-red-400">
            {error}
          </p>
        )}
        <EntryScreen onJoined={handleJoined} />
        <div className="text-center">
          <button type="button" onClick={onExit} className="btn-secondary text-xs">
            返回單人練習
          </button>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="mx-auto max-w-xl py-24 text-center" role="status" aria-live="polite">
        <p className="text-stone-400">正在重新連線到房間…</p>
        {error && <p className="mt-3 text-sm font-bold text-red-400">{error}</p>}
      </div>
    );
  }

  return (
    <div className="animate-in fade-in duration-700">
      <div className="mx-auto mb-4 flex max-w-6xl flex-wrap items-center justify-between gap-2 rounded-sm border border-zinc-800 bg-zinc-950/70 px-4 py-2 text-xs text-stone-500">
        <span>
          房間 <span className="font-mono text-amber-400">{snapshot.joinCode}</span>｜座位{' '}
          {snapshot.private.seatId + 1}/{snapshot.playerCount}｜{snapshot.private.name}｜
          {snapshot.variantLabel}
        </span>
        <button
          type="button"
          onClick={leave}
          className="inline-flex items-center gap-1 text-stone-400 hover:text-red-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-500"
        >
          <DoorOpen size={14} aria-hidden="true" /> 離開房間
        </button>
      </div>

      <div aria-live="polite" role="status" className="sr-only">
        {status}
      </div>
      {error && (
        <p role="alert" className="mx-auto mb-4 max-w-6xl text-center text-sm font-bold text-red-400">
          {error}
        </p>
      )}

      {snapshot.phase === 'lobby' && (
        <LobbyScreen
          snapshot={snapshot}
          busy={busy}
          onReady={(ready) => void toggleReady(ready)}
          onStart={() => void start()}
        />
      )}

      {snapshot.phase === 'reveal' && (
        <RoleScreen
          snapshot={snapshot}
          busy={busy}
          onConfirm={() => void runAction('confirm-role', {})}
        />
      )}

      {snapshot.finale ? (
        <FinaleScreen
          key={`${snapshot.matchId ?? snapshot.roomId}-finale`}
          snapshot={snapshot}
          busy={busy}
          status={status}
          onAction={(type, payload) => void runAction(type, payload)}
          onReplay={() => void replay()}
        />
      ) : (snapshot.phase === 'playing' || snapshot.phase === 'finished') &&
        (snapshot.public.expedition?.active ? (
          <ExpeditionScreen
            key={`${snapshot.matchId ?? snapshot.roomId}-expedition-${snapshot.public.round ?? 0}`}
            snapshot={snapshot}
            busy={busy}
            status={status}
            onAction={(type, payload) => void runAction(type, payload)}
          />
        ) : (
          <GameScreen
            key={`${snapshot.matchId ?? snapshot.roomId}-${snapshot.public.round ?? 0}`}
            snapshot={snapshot}
            busy={busy}
            status={status}
            onAction={(type, payload) => void runAction(type, payload)}
            onReplay={() => void replay()}
          />
        ))}
    </div>
  );
}
