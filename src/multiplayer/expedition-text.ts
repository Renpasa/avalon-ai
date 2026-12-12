import type { ExpeditionEventView, RoomSnapshot } from './api';

export function nameOf(snapshot: RoomSnapshot, seatId: number): string {
  return snapshot.seats.find((seat) => seat.id === seatId)?.name ?? `座位 ${seatId}`;
}

export function describeEvent(
  snapshot: RoomSnapshot,
  event: ExpeditionEventView
): string {
  if (event.clarity === 'ambiguous') {
    return `第 ${event.turn} 回合 · 只聽到聲響，無法辨識`;
  }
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
