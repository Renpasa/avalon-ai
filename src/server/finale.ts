import type { Persona, Role, Side } from '../types/avalon';

/**
 * AV-09: the 30-second Round Table Finale for experimental 7/10/12 rooms.
 *
 * The room owns the clock (`now()`), the players and the final game state.
 * This module owns only the abstract arena: legal positions, movement,
 * protection and the single Assassin attempt. It never serializes roles or
 * alignments into a public projection.
 */

export const FINALE_DURATION_MS = 30_000;
export const FINALE_GRID_WIDTH = 7;
export const FINALE_GRID_HEIGHT = 7;
export const FINALE_AI_START_DELAY_MS = 2_000;
export const FINALE_AI_STEP_MS = 1_000;

/** Fixed centre-table obstacles; never on the outer spawn ring. */
export const FINALE_OBSTACLES: readonly FinaleCell[] = Object.freeze([
  Object.freeze({ x: 0, y: 0 }),
  Object.freeze({ x: 6, y: 0 }),
  Object.freeze({ x: 0, y: 6 }),
  Object.freeze({ x: 6, y: 6 }),
]);

export type FinaleStatus = 'active' | 'good' | 'evil';
export type FinaleEndReason =
  | 'finale_hit'
  | 'finale_protected'
  | 'finale_wrong_target'
  | 'finale_expired';
export type FinaleAction = 'move' | 'protect' | 'attempt';

export interface FinaleCell {
  readonly x: number;
  readonly y: number;
}

export interface FinaleEvent {
  readonly at: number;
  readonly kind: 'start' | 'move' | 'attempt' | 'end';
  readonly seatId?: number;
  readonly from?: FinaleCell;
  readonly to?: FinaleCell;
  readonly reason?: FinaleEndReason;
}

export interface FinaleState {
  readonly matchId: string;
  readonly startedAt: number;
  readonly deadline: number;
  readonly durationMs: number;
  readonly status: FinaleStatus;
  readonly endReason: FinaleEndReason | null;
  readonly participants: readonly number[];
  readonly positions: Readonly<Record<number, FinaleCell>>;
  /** Hidden: shielded seats and the one protection each seat may raise. */
  readonly protectedTargets: readonly number[];
  readonly protectors: readonly number[];
  /** Hidden target -> protector guard; valid only while the protector stays adjacent. */
  readonly guards: Readonly<Record<number, number>>;
  readonly attemptUsed: boolean;
  readonly attemptBy: number | null;
  readonly attemptTarget: number | null;
  readonly events: readonly FinaleEvent[];
  /** Server-only AI pacing; never projected. */
  readonly nextAiAt: number;
  readonly aiSteps: number;
}

export interface FinalePublicView {
  active: boolean;
  status: FinaleStatus;
  durationMs: number;
  remainingMs: number;
  grid: { width: number; height: number };
  obstacles: FinaleCell[];
  seats: { seatId: number; x: number; y: number }[];
  attemptMade: boolean;
  events: FinaleEvent[];
  result: { winner: Side; reason: FinaleEndReason } | null;
}

export interface FinaleSelfView {
  seatId: number;
  x: number;
  y: number;
  protected: boolean;
  hasProtected: boolean;
  legalMoves: FinaleCell[];
  protectTargets: number[];
  attemptTargets: number[];
}

export interface FinaleView extends FinalePublicView {
  self: FinaleSelfView | null;
}

export interface FinaleActionInput {
  readonly seatId: number;
  readonly action: FinaleAction;
  readonly now: number;
  readonly x?: number;
  readonly y?: number;
  readonly targetId?: number;
}

export type FinaleErrorCode =
  | 'PHASE'
  | 'ACTOR'
  | 'MOVE_INVALID'
  | 'MOVE_RANGE'
  | 'MOVE_BLOCKED'
  | 'PROTECT_FORBIDDEN'
  | 'PROTECT_INVALID'
  | 'PROTECT_SELF'
  | 'PROTECT_RANGE'
  | 'PROTECT_USED'
  | 'ATTEMPT_FORBIDDEN'
  | 'ATTEMPT_CONSUMED'
  | 'ATTEMPT_RANGE'
  | 'ATTEMPT_SELF'
  | 'ATTEMPT_TARGET_INVALID';

export class FinaleError extends Error {
  readonly code: FinaleErrorCode;

  constructor(code: FinaleErrorCode, message: string) {
    super(message);
    this.name = 'FinaleError';
    this.code = code;
  }
}

/**
 * Twelve evenly spaced cells on the outer ring of the 7x7 arena. Smaller
 * tables take evenly spaced cells, so the layout is deterministic and public.
 */
const START_RING: readonly FinaleCell[] = Object.freeze([
  { x: 3, y: 1 },
  { x: 4, y: 1 },
  { x: 5, y: 2 },
  { x: 5, y: 3 },
  { x: 5, y: 4 },
  { x: 4, y: 5 },
  { x: 3, y: 5 },
  { x: 2, y: 5 },
  { x: 1, y: 4 },
  { x: 1, y: 3 },
  { x: 1, y: 2 },
  { x: 2, y: 1 },
]);

function parseCell(x: unknown, y: unknown): FinaleCell {
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    y < 0 ||
    x >= FINALE_GRID_WIDTH ||
    y >= FINALE_GRID_HEIGHT
  ) {
    throw new FinaleError('MOVE_INVALID', 'A legal arena cell is required');
  }
  return { x, y };
}

function distance(a: FinaleCell, b: FinaleCell): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function isObstacle(cell: FinaleCell): boolean {
  return FINALE_OBSTACLES.some((obstacle) => obstacle.x === cell.x && obstacle.y === cell.y);
}

function guardFor(state: FinaleState, targetId: number): number | null {
  const protector = state.guards[targetId];
  if (protector === undefined) return null;
  const own = state.positions[protector];
  const target = state.positions[targetId];
  if (!own || !target || distance(own, target) !== 1) return null;
  return protector;
}

function occupiedByOthers(
  state: FinaleState,
  seatId: number,
  cell: FinaleCell
): boolean {
  return state.participants.some((participant) => {
    if (participant === seatId) return false;
    const position = state.positions[participant];
    return position?.x === cell.x && position?.y === cell.y;
  });
}

function adjacentSeats(state: FinaleState, seatId: number): number[] {
  const own = state.positions[seatId];
  if (!own) return [];
  return state.participants
    .filter((participant) => {
      if (participant === seatId) return false;
      const position = state.positions[participant];
      return position ? distance(own, position) === 1 : false;
    })
    .sort((left, right) => left - right);
}

export function createFinale(input: {
  matchId: string;
  seats: readonly number[];
  startAt: number;
  durationMs?: number;
}): FinaleState {
  const seats = [...new Set(input.seats)].sort((left, right) => left - right);
  if (typeof input.matchId !== 'string' || input.matchId.length === 0) {
    throw new Error('A finale needs a match identity');
  }
  if (seats.length < 2 || seats.length > START_RING.length) {
    throw new Error(`A finale needs 2..${START_RING.length} participants`);
  }
  if (seats.some((seatId) => !Number.isInteger(seatId) || seatId < 0)) {
    throw new Error('Finale seats must be canonical seat ids');
  }
  const durationMs = input.durationMs ?? FINALE_DURATION_MS;
  if (!Number.isInteger(durationMs) || durationMs <= 0) {
    throw new Error('Finale duration must be a positive integer');
  }

  const positions: Record<number, FinaleCell> = {};
  for (let index = 0; index < seats.length; index += 1) {
    const ringIndex = Math.floor((index * START_RING.length) / seats.length);
    const cell = START_RING[ringIndex % START_RING.length];
    positions[seats[index]] = Object.freeze({ x: cell.x, y: cell.y });
  }

  return {
    matchId: input.matchId,
    startedAt: input.startAt,
    deadline: input.startAt + durationMs,
    durationMs,
    status: 'active',
    endReason: null,
    participants: Object.freeze(seats),
    positions: Object.freeze(positions),
    protectedTargets: Object.freeze([]),
    protectors: Object.freeze([]),
    guards: Object.freeze({}),
    attemptUsed: false,
    attemptBy: null,
    attemptTarget: null,
    events: Object.freeze([
      Object.freeze({ at: input.startAt, kind: 'start' as const }),
    ]),
    nextAiAt: input.startAt + FINALE_AI_START_DELAY_MS,
    aiSteps: 0,
  };
}

export function finaleRemainingMs(state: FinaleState, now: number): number {
  if (state.status !== 'active') return 0;
  return Math.max(0, state.deadline - now);
}

export function finaleResult(
  state: FinaleState
): { winner: Side; reason: FinaleEndReason } | null {
  if (state.status === 'active') return null;
  return {
    winner: state.status === 'evil' ? 'evil' : 'good',
    reason: state.endReason ?? 'finale_expired',
  };
}

export function expireFinale(state: FinaleState, now: number): FinaleState {
  if (state.status !== 'active') return state;
  if (now < state.deadline) return state;
  return {
    ...state,
    status: 'good',
    endReason: 'finale_expired',
    events: Object.freeze([
      ...state.events,
      Object.freeze({
        at: now,
        kind: 'end' as const,
        reason: 'finale_expired' as const,
      }),
    ]),
  };
}

function eventOf(state: FinaleState, event: FinaleEvent): FinaleState {
  return { ...state, events: Object.freeze([...state.events, event]) };
}

function finish(
  state: FinaleState,
  status: 'good' | 'evil',
  reason: FinaleEndReason,
  now: number
): FinaleState {
  return {
    ...state,
    status,
    endReason: reason,
    events: Object.freeze([
      ...state.events,
      Object.freeze({ at: now, kind: 'end' as const, reason }),
    ]),
  };
}

/**
 * Apply one authoritative arena command. Every branch re-reads the server
 * state; a client can never supply a position, role or protection result.
 */
export function applyFinaleAction(
  state: FinaleState,
  input: FinaleActionInput,
  role: Role,
  side: Side
): FinaleState {
  if (state.status !== 'active') {
    throw new FinaleError('PHASE', 'The finale is not active');
  }
  if (input.now >= state.deadline) {
    throw new FinaleError('PHASE', 'The finale has expired');
  }
  if (!state.participants.includes(input.seatId)) {
    throw new FinaleError('ACTOR', 'That seat is not in the finale');
  }
  const own = state.positions[input.seatId];
  if (!own) throw new FinaleError('ACTOR', 'That seat has no arena position');

  if (input.action === 'move') {
    const destination = parseCell(input.x, input.y);
    if (isObstacle(destination)) {
      throw new FinaleError('MOVE_BLOCKED', 'That cell is obstructed by the round table');
    }
    if (distance(own, destination) !== 1) {
      throw new FinaleError('MOVE_RANGE', 'A move is exactly one orthogonal cell');
    }
    if (occupiedByOthers(state, input.seatId, destination)) {
      throw new FinaleError('MOVE_BLOCKED', 'That cell is occupied');
    }
    const positions = {
      ...state.positions,
      [input.seatId]: Object.freeze(destination),
    };
    const next: FinaleState = {
      ...state,
      positions: Object.freeze(positions),
    };
    return eventOf(next, {
      at: input.now,
      kind: 'move',
      seatId: input.seatId,
      from: { x: own.x, y: own.y },
      to: destination,
    });
  }

  if (input.action === 'protect') {
    if (side !== 'good' || role === 'assassin') {
      throw new FinaleError('PROTECT_FORBIDDEN', 'That seat cannot protect');
    }
    if (state.protectors.includes(input.seatId)) {
      throw new FinaleError('PROTECT_USED', 'That seat already raised a shield');
    }
    if (!Number.isInteger(input.targetId)) {
      throw new FinaleError('PROTECT_INVALID', 'A protection target is required');
    }
    const targetId = input.targetId as number;
    if (targetId === input.seatId) {
      throw new FinaleError('PROTECT_SELF', 'A seat cannot protect itself');
    }
    if (!state.participants.includes(targetId)) {
      throw new FinaleError('PROTECT_INVALID', 'That target is not in the finale');
    }
    const targetPosition = state.positions[targetId];
    if (!targetPosition || distance(own, targetPosition) !== 1) {
      throw new FinaleError('PROTECT_RANGE', 'Protection needs an adjacent seat');
    }
    const protectors = Object.freeze([...state.protectors, input.seatId]);
    if (state.protectedTargets.includes(targetId)) {
      return { ...state, protectors };
    }
    return {
      ...state,
      protectors,
      protectedTargets: Object.freeze([...state.protectedTargets, targetId]),
      guards: Object.freeze({ ...state.guards, [targetId]: input.seatId }),
    };
  }

  if (role !== 'assassin') {
    throw new FinaleError('ATTEMPT_FORBIDDEN', 'That seat cannot attempt');
  }
  if (state.attemptUsed) {
    throw new FinaleError('ATTEMPT_CONSUMED', 'The single attempt was already used');
  }
  if (!Number.isInteger(input.targetId)) {
    throw new FinaleError('ATTEMPT_TARGET_INVALID', 'An attempt target is required');
  }
  const targetId = input.targetId as number;
  if (targetId === input.seatId) {
    throw new FinaleError('ATTEMPT_SELF', 'The Assassin cannot target itself');
  }
  if (!state.participants.includes(targetId)) {
    throw new FinaleError('ATTEMPT_TARGET_INVALID', 'That target is not in the finale');
  }
  const targetPosition = state.positions[targetId];
  if (!targetPosition || distance(own, targetPosition) !== 1) {
    throw new FinaleError('ATTEMPT_RANGE', 'An attempt needs an adjacent target');
  }

  const attempted: FinaleState = {
    ...state,
    attemptUsed: true,
    attemptBy: input.seatId,
    attemptTarget: targetId,
  };
  const withAttempt = eventOf(attempted, {
    at: input.now,
    kind: 'attempt',
    seatId: input.seatId,
  });
  if (guardFor(state, targetId) !== null) {
    return finish(withAttempt, 'good', 'finale_protected', input.now);
  }
  return withAttempt;
}

/**
 * Resolve a legal attempt using the room's hidden roster. Kept separate from
 * `applyFinaleAction` so the arena never carries role maps.
 */
export function resolveFinaleAttempt(
  state: FinaleState,
  targetRole: Role,
  now: number
): FinaleState {
  if (!state.attemptUsed || state.status !== 'active') return state;
  if (state.attemptTarget !== null && guardFor(state, state.attemptTarget) !== null) {
    return finish(state, 'good', 'finale_protected', now);
  }
  return finish(
    state,
    targetRole === 'merlin' ? 'evil' : 'good',
    targetRole === 'merlin' ? 'finale_hit' : 'finale_wrong_target',
    now
  );
}

export function finaleViewFor(
  state: FinaleState,
  seatId: number,
  options: { now: number; role: Role | null; side: Side | null }
): FinaleView {
  const participant = state.participants.includes(seatId);
  const own = participant ? state.positions[seatId] : null;
  const adjacent = own ? adjacentSeats(state, seatId) : [];
  const active = state.status === 'active';
  const self: FinaleSelfView | null =
    participant && own
      ? {
          seatId,
          x: own.x,
          y: own.y,
          protected: guardFor(state, seatId) !== null,
          hasProtected: state.protectors.includes(seatId),
          legalMoves: active
            ? [
                { x: own.x - 1, y: own.y },
                { x: own.x + 1, y: own.y },
                { x: own.x, y: own.y - 1 },
                { x: own.x, y: own.y + 1 },
              ].filter(
                (cell) =>
                  cell.x >= 0 &&
                  cell.y >= 0 &&
                  cell.x < FINALE_GRID_WIDTH &&
                  cell.y < FINALE_GRID_HEIGHT &&
                  !isObstacle(cell) &&
                  !occupiedByOthers(state, seatId, cell)
              )
            : [],
          protectTargets:
            active &&
            options.side === 'good' &&
            options.role !== 'assassin' &&
            !state.protectors.includes(seatId)
              ? adjacent
              : [],
          attemptTargets:
            active && options.role === 'assassin' && !state.attemptUsed
              ? adjacent
              : [],
        }
      : null;

  return {
    active,
    status: state.status,
    durationMs: state.durationMs,
    remainingMs: finaleRemainingMs(state, options.now),
    grid: { width: FINALE_GRID_WIDTH, height: FINALE_GRID_HEIGHT },
    obstacles: FINALE_OBSTACLES.map((cell) => ({ ...cell })),
    seats: state.participants.map((participantId) => {
      const position = state.positions[participantId];
      return { seatId: participantId, x: position.x, y: position.y };
    }),
    attemptMade: state.attemptUsed,
    events: state.events.map((event) => ({ ...event })),
    result: finaleResult(state),
    self,
  };
}

export interface FinaleAiInput {
  view: FinaleView;
  role: Role;
  side: Side;
  persona?: Persona;
}

export interface FinaleAiDecision {
  action: FinaleAction;
  x?: number;
  y?: number;
  targetId?: number;
}

function nearestOther(view: FinaleView, seatId: number): { seatId: number; x: number; y: number } | null {
  const own = view.seats.find((seat) => seat.seatId === seatId);
  if (!own) return null;
  return (
    view.seats
      .filter((seat) => seat.seatId !== seatId)
      .sort(
        (left, right) =>
          Math.abs(left.x - own.x) +
            Math.abs(left.y - own.y) -
            (Math.abs(right.x - own.x) + Math.abs(right.y - own.y)) ||
          left.seatId - right.seatId
      )[0] ?? null
  );
}

/**
 * Scripted AI uses exactly the same public positions and its own legal view.
 * Persona changes preference only; it never supplies role knowledge.
 */
export function chooseFinaleAiAction(input: FinaleAiInput): FinaleAiDecision | null {
  const { view, role, persona } = input;
  const self = view.self;
  if (!view.active || !self) return null;
  const caution = persona?.caution ?? 0.5;
  const boldness = persona?.boldness ?? 0.5;

  if (role === 'assassin') {
    if (self.attemptTargets.length > 0) {
      return { action: 'attempt', targetId: self.attemptTargets[0] };
    }
    const target = nearestOther(view, self.seatId);
    if (!target || self.legalMoves.length === 0) return null;
    const move = [...self.legalMoves].sort(
      (left, right) =>
        Math.abs(left.x - target.x) +
          Math.abs(left.y - target.y) -
          (Math.abs(right.x - target.x) + Math.abs(right.y - target.y)) ||
        left.y - right.y ||
        left.x - right.x
    )[0];
    return { action: 'move', x: move.x, y: move.y };
  }

  if (role === 'merlin') {
    const target = nearestOther(view, self.seatId);
    if (!target || self.legalMoves.length === 0) return null;
    const move = [...self.legalMoves].sort(
      (left, right) =>
        Math.abs(right.x - target.x) +
          Math.abs(right.y - target.y) -
          (Math.abs(left.x - target.x) + Math.abs(left.y - target.y)) ||
        left.y - right.y ||
        left.x - right.x
    )[0];
    return { action: 'move', x: move.x, y: move.y };
  }

  if (self.protectTargets.length > 0 && (caution >= 0.5 || boldness < 0.5)) {
    return { action: 'protect', targetId: self.protectTargets[0] };
  }

  if (self.legalMoves.length === 0) return null;
  if (caution >= 0.6) {
    const target = nearestOther(view, self.seatId);
    if (target) {
      const move = [...self.legalMoves].sort(
        (left, right) =>
          Math.abs(right.x - target.x) +
            Math.abs(right.y - target.y) -
            (Math.abs(left.x - target.x) + Math.abs(left.y - target.y)) ||
          left.y - right.y ||
          left.x - right.x
      )[0];
      return { action: 'move', x: move.x, y: move.y };
    }
  }
  const center = { x: Math.floor(FINALE_GRID_WIDTH / 2), y: Math.floor(FINALE_GRID_HEIGHT / 2) };
  const move = [...self.legalMoves].sort(
    (left, right) =>
      Math.abs(left.x - center.x) +
        Math.abs(left.y - center.y) -
        (Math.abs(right.x - center.x) + Math.abs(right.y - center.y)) ||
      left.y - right.y ||
      left.x - right.x
  )[0];
  return { action: 'move', x: move.x, y: move.y };
}
