import type { LlmMode } from '../types/game';

/**
 * Per-action LLM provenance for one match. A match is only `live`, `mock` or
 * `fallback` when every recorded action had that origin; any mixture stays
 * `mixed` forever. A later live success must never erase an earlier fallback.
 */
export type ModeSummary = LlmMode | 'mixed';

export function appendModes(history: readonly LlmMode[], modes: readonly LlmMode[]): LlmMode[] {
  return [...history, ...modes];
}

export function summarizeModes(history: readonly LlmMode[]): ModeSummary | null {
  if (history.length === 0) return null;
  const unique = new Set(history);
  if (unique.size === 1) return history[0];
  return 'mixed';
}

export function modeLabel(mode: ModeSummary, modelId: string): string {
  if (mode === 'live') return `LIVE · ${modelId}`;
  if (mode === 'mock') return 'MOCK · 無 API 呼叫';
  if (mode === 'fallback') return 'FALLBACK · 啟發式';
  return 'MIXED · 多來源（含備援）';
}
