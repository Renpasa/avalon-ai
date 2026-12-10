import type { GameConfig, Persona, Player, Side } from '../types/avalon';
import type { GameActionEvent, GameState } from '../types/game';
import { applyActionToTrustMatrix } from '../engine/ai';
import { checkWinCondition, resolveRound } from '../engine/gameLoop';
import { personaForSeat } from '../engine/persona';

/**
 * AV-05: a bounded, deterministic 2D expedition. Nothing here reads client
 * input as authority: every action is re-validated against this server state.
 * The module is intentionally independent of the room transport so the frozen
 * rules can be tested without HTTP, timers or AI providers.
 */

export const EXPEDITION_WIDTH = 7;
export const EXPEDITION_HEIGHT = 5;
export const EXPEDITION_MAX_TURNS = 20;
export const EXPEDITION_HP = 3;
export const EXPEDITION_AP = 3;
export const EXPEDITION_ATTACK_COOLDOWN = 1;
export const EXPEDITION_GUARDIAN_HP = 3;
export const EXPEDITION_GUARDIAN_RANGE = 2;
export const EXPEDITION_OBJECTIVE = Object.freeze({ x: 6, y: 2 });
export const EXPEDITION_GUARDIAN_START = Object.freeze({ x: 4, y: 2 });

/** Default R0 rules; the constants above remain the single source of truth. */
export interface ExpeditionRules {
  readonly playerHp: number;
  readonly ap: number;
  readonly attackCooldown: number;
  readonly guardianHp: number;
  readonly guardianRange: number;
  readonly maxTurns: number;
}

export const EXPEDITION_R0_RULES: ExpeditionRules = Object.freeze({
  playerHp: EXPEDITION_HP,
  ap: EXPEDITION_AP,
  attackCooldown: EXPEDITION_ATTACK_COOLDOWN,
  guardianHp: EXPEDITION_GUARDIAN_HP,
  guardianRange: EXPEDITION_GUARDIAN_RANGE,
  maxTurns: EXPEDITION_MAX_TURNS,
});

export function normalizeExpeditionRules(
  overrides: Partial<ExpeditionRules> = {}
): ExpeditionRules {
  const rules: ExpeditionRules = { ...EXPEDITION_R0_RULES, ...overrides };
  for (const value of [
    rules.playerHp,
    rules.ap,
    rules.guardianHp,
    rules.guardianRange,
    rules.maxTurns,
  ]) {
    if (!Number.isInteger(value) || value < 1) {
      throw new ExpeditionError('ACTION_INVALID', 'Expedition rule values must be positive integers');
    }
  }
  if (!Number.isInteger(rules.attackCooldown) || rules.attackCooldown < 0) {
    throw new ExpeditionError('ACTION_INVALID', 'Expedition cooldown must be a non-negative integer');
  }
  return Object.freeze(rules);
}

export const EXPEDITION_RETURN_NOTE =
  'Private expedition events are not public proof; this result lists only the outcome, turns and injured seats. 私人遭遇事件不是公開證據。';

export type ExpeditionAction = 'move' | 'attack' | 'interact' | 'wait';
export type ExpeditionStatus = 'active' | 'success' | 'fail';
export type ExpeditionEndReason =
  | 'objective'
  | 'sabotage'
  | 'guardian'
  | 'betrayal'
  | 'timeout'
  | 'all-down';

export interface ExpeditionCell {
  readonly x: number;
  readonly y: number;
}

export interface ExpeditionParticipant {
  readonly seatId: number;
  /** Private server knowledge. Never projected into any snapshot. */
  readonly side: Side;
  readonly x: number;
  readonly y: number;
  readonly hp: number;
  readonly ap: number;
  /** Turn ends remaining before this seat may attack again. */
  readonly cooldown: number;
}

export interface ExpeditionGuardian {
  readonly x: number;
  readonly y: number;
  readonly hp: number;
  readonly maxHp: number;
  /** Guardian turns it is staggered by an adjacent interact. */
  readonly stagger: number;
}

export type ExpeditionEventKind =
  | 'spawn'
  | 'move'
  | 'attack'
  | 'interact'
  | 'wait'
  | 'guardian'
  | 'down'
  | 'turn'
  | 'end';

export interface ExpeditionEvent {
  readonly turn: number;
  readonly kind: ExpeditionEventKind;
  readonly seatId?: number;
  readonly target?: 'guardian' | number;
  readonly from?: ExpeditionCell;
  readonly to?: ExpeditionCell;
  readonly damage?: number;
  readonly note?: string;
  readonly outcome?: 'success' | 'fail';
  readonly reason?: ExpeditionEndReason;
  /** Server-only observer bands for sensitive events. Never projected raw. */
  readonly witnessedBy?: readonly number[];
  readonly heardBy?: readonly number[];
}

export interface ExpeditionState {
  readonly matchId: string;
  readonly round: number;
  readonly team: readonly number[];
  readonly turn: number;
  readonly maxTurns: number;
  readonly rules: ExpeditionRules;
  readonly status: ExpeditionStatus;
  readonly reason: ExpeditionEndReason | null;
  readonly participants: Readonly<Record<number, ExpeditionParticipant>>;
  /** True iff the approved team contains at least one evil seat. */
  readonly ambush: boolean;
  readonly guardian: ExpeditionGuardian;
  readonly objective: ExpeditionCell;
  readonly events: readonly ExpeditionEvent[];
  readonly processedActionIds: readonly string[];
  /** Explicit post-expedition returns; every living seat must resolve one. */
  readonly returnedSeatIds: readonly number[];
}

export interface ExpeditionActionInput {
  readonly seatId: number;
  readonly actionId: string;
  readonly action: ExpeditionAction;
  readonly x?: number;
  readonly y?: number;
  readonly target?: 'guardian' | number;
  readonly sabotage?: boolean;
}

export type ExpeditionErrorCode =
  | 'EXPEDITION_NOT_ACTIVE'
  | 'ACTOR'
  | 'NO_AP'
  | 'DUPLICATE_ACTION'
  | 'ACTION_INVALID'
  | 'RANGE'
  | 'CELL_BLOCKED'
  | 'TARGET_INVALID'
  | 'COOLDOWN'
  | 'FORBIDDEN'
  | 'RETURN_NOT_READY'
  | 'RETURN_COMPLETE';

export class ExpeditionError extends Error {
  readonly code: ExpeditionErrorCode;

  constructor(code: ExpeditionErrorCode, message: string) {
    super(message);
    this.name = 'ExpeditionError';
    this.code = code;
  }
}

export interface ExpeditionParticipantView {
  readonly seatId: number;
  readonly x: number;
  readonly y: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly ap: number;
  readonly maxAp: number;
  readonly down: boolean;
  readonly cooldown: number;
}

export interface ExpeditionEventView {
  readonly turn: number;
  readonly kind: ExpeditionEventKind;
  readonly seatId?: number;
  readonly target?: 'guardian' | number;
  readonly from?: ExpeditionCell;
  readonly to?: ExpeditionCell;
  readonly damage?: number;
  readonly note?: string;
  readonly outcome?: 'success' | 'fail';
  readonly reason?: ExpeditionEndReason;
  readonly clarity?: 'clear' | 'ambiguous';
}

export interface ExpeditionView {
  readonly active: boolean;
  readonly turn: number;
  readonly maxTurns: number;
  readonly team: readonly number[];
  readonly grid: { readonly width: number; readonly height: number };
  readonly objective: ExpeditionCell;
  readonly ambush: boolean;
  readonly guardian: { readonly x: number; readonly y: number; readonly hp: number; readonly maxHp: number };
  readonly participants: readonly ExpeditionParticipantView[];
  readonly events: readonly ExpeditionEventView[];
  readonly legalMoves: readonly ExpeditionCell[];
  readonly canAttackGuardian: boolean;
  readonly canAttackTeammate: boolean;
  readonly adjacentTeammateIds: readonly number[];
  /** Teammates this seat may legally attack right now. */
  readonly attackableTeammateIds: readonly number[];
  /** Seats that performed a visible teammate attack, by behavior only. */
  readonly hostileSeatIds: readonly number[];
  readonly canInteractObjective: boolean;
  readonly canInteractGuardian: boolean;
  readonly canWait: boolean;
  /** True after the expedition ended and before every living seat returned. */
  readonly returning: boolean;
  readonly self: ExpeditionParticipantView & {
    readonly canAct: boolean;
    readonly canReturn: boolean;
  };
}

export interface ExpeditionOutcome {
  readonly outcome: 'success' | 'fail';
  readonly turnCount: number;
  readonly injuredSeatIds: readonly number[];
  readonly returnedSeatIds: readonly number[];
  readonly absentSeatIds: readonly number[];
}

export interface ExpeditionResult extends ExpeditionOutcome {
  readonly round: number;
  readonly team: readonly number[];
  readonly injuredNames: readonly string[];
  readonly returnedNames: readonly string[];
  readonly absentNames: readonly string[];
  readonly note: string;
}

export interface ExpeditionPublicStatus {
  readonly active: boolean;
  readonly team: readonly number[];
}

export interface ExpeditionAiParticipant {
  readonly seatId: number;
  readonly x: number;
  readonly y: number;
  readonly hp: number;
  readonly ap: number;
  readonly cooldown: number;
}

export interface ExpeditionAiContext {
  readonly matchId: string;
  readonly round: number;
  readonly turn: number;
  readonly seatId: number;
  readonly side: Side;
  readonly persona: Persona;
  readonly objective: ExpeditionCell;
  readonly ambush: boolean;
  readonly guardian: { readonly x: number; readonly y: number; readonly hp: number };
  readonly participants: readonly ExpeditionAiParticipant[];
  readonly legalMoves: readonly ExpeditionCell[];
  readonly hostileSeatIds: readonly number[];
  readonly attackableTeammateIds: readonly number[];
}

export interface ExpeditionDecision {
  readonly action: ExpeditionAction;
  readonly x?: number;
  readonly y?: number;
  readonly target?: 'guardian' | number;
  readonly sabotage?: boolean;
}

export type ExpeditionAiPolicy = (context: ExpeditionAiContext) => ExpeditionDecision | null;

const SPAWN_CELLS: readonly ExpeditionCell[] = Object.freeze([
  Object.freeze({ x: 0, y: 1 }),
  Object.freeze({ x: 0, y: 2 }),
  Object.freeze({ x: 0, y: 3 }),
  Object.freeze({ x: 0, y: 0 }),
  Object.freeze({ x: 0, y: 4 }),
]);

const NEIGHBOR_ORDER: readonly ExpeditionCell[] = Object.freeze([
  Object.freeze({ x: 0, y: -1 }),
  Object.freeze({ x: 1, y: 0 }),
  Object.freeze({ x: 0, y: 1 }),
  Object.freeze({ x: -1, y: 0 }),
]);

const MAX_EVENTS = 360;
const MAX_PROCESSED_ACTIONS = 600;

function manhattan(a: ExpeditionCell, b: ExpeditionCell): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function inBounds(x: number, y: number): boolean {
  return x >= 0 && x < EXPEDITION_WIDTH && y >= 0 && y < EXPEDITION_HEIGHT;
}

function sortedSeats(ids: readonly number[]): number[] {
  return [...ids].sort((a, b) => a - b);
}

function participantAt(
  state: ExpeditionState,
  x: number,
  y: number,
  ignoreSeat?: number
): ExpeditionParticipant | undefined {
  return Object.values(state.participants).find(
    (entry) => entry.hp > 0 && entry.x === x && entry.y === y && entry.seatId !== ignoreSeat
  );
}

function cellBlocked(
  state: ExpeditionState,
  x: number,
  y: number,
  movingSeat: number
): boolean {
  if (state.guardian.hp > 0 && state.guardian.x === x && state.guardian.y === y) return true;
  return participantAt(state, x, y, movingSeat) !== undefined;
}

function appendEvent(events: readonly ExpeditionEvent[], event: ExpeditionEvent): ExpeditionEvent[] {
  const next = [...events, event];
  return next.length > MAX_EVENTS ? next.slice(next.length - MAX_EVENTS) : next;
}

function observersFor(
  participants: Readonly<Record<number, ExpeditionParticipant>>,
  center: ExpeditionCell,
  actorId?: number,
  targetId?: number
): { witnessedBy: number[]; heardBy: number[] } {
  const witnessedBy = new Set<number>();
  const heardBy = new Set<number>();
  if (actorId !== undefined) witnessedBy.add(actorId);
  if (targetId !== undefined) witnessedBy.add(targetId);
  for (const entry of Object.values(participants)) {
    if (entry.hp <= 0 || witnessedBy.has(entry.seatId)) continue;
    const distance = manhattan(entry, center);
    if (distance <= 1) witnessedBy.add(entry.seatId);
    else if (distance === 2) heardBy.add(entry.seatId);
  }
  return {
    witnessedBy: sortedSeats([...witnessedBy]),
    heardBy: sortedSeats([...heardBy].filter((seatId) => !witnessedBy.has(seatId))),
  };
}

function observedEvent(
  participants: Readonly<Record<number, ExpeditionParticipant>>,
  event: ExpeditionEvent,
  center: ExpeditionCell,
  targetId?: number
): ExpeditionEvent {
  const observers = observersFor(participants, center, event.seatId, targetId);
  return { ...event, ...observers };
}

function viewEvent(event: ExpeditionEvent, seatId: number): ExpeditionEventView | null {
  const { witnessedBy, heardBy, ...publicEvent } = event;
  if (!witnessedBy && !heardBy) return { ...publicEvent };
  if (witnessedBy?.includes(seatId)) {
    return { ...publicEvent, clarity: 'clear' };
  }
  if (heardBy?.includes(seatId)) {
    return { turn: event.turn, kind: event.kind, clarity: 'ambiguous' };
  }
  return null;
}

function visibleEventsFor(state: ExpeditionState, seatId: number): ExpeditionEventView[] {
  const visible: ExpeditionEventView[] = [];
  for (const event of state.events) {
    const projected = viewEvent(event, seatId);
    if (projected) visible.push(projected);
  }
  return visible;
}

/** Private return summary: sensitive events are retained beyond the public 40-event tail. */
export function expeditionWitnessFor(
  state: ExpeditionState,
  seatId: number
): ExpeditionEventView[] {
  if (!state.team.includes(seatId)) return [];
  const events: ExpeditionEventView[] = [];
  for (const event of state.events) {
    if (event.kind !== 'attack' && event.kind !== 'guardian' && event.kind !== 'down') {
      continue;
    }
    const projected = viewEvent(event, seatId);
    if (projected) events.push(projected);
  }
  return events;
}

function participantView(
  entry: ExpeditionParticipant,
  rules: ExpeditionRules
): ExpeditionParticipantView {
  return {
    seatId: entry.seatId,
    x: entry.x,
    y: entry.y,
    hp: entry.hp,
    maxHp: rules.playerHp,
    ap: entry.ap,
    maxAp: rules.ap,
    down: entry.hp <= 0,
    cooldown: entry.cooldown,
  };
}

/**
 * Behavior evidence, not alignment: every seat that performed a visible
 * teammate attack. An attack on the guardian or an empty event is ignored.
 */
function hostileSeatIdsOf(
  events: readonly (ExpeditionEvent | ExpeditionEventView)[]
): number[] {
  const hostile = new Set<number>();
  for (const event of events) {
    if (
      event.kind === 'attack' &&
      event.seatId !== undefined &&
      typeof event.target === 'number'
    ) {
      hostile.add(event.seatId);
    }
  }
  return sortedSeats([...hostile]);
}

function attackableTeammateIdsFor(
  self: ExpeditionParticipant,
  adjacentIds: readonly number[],
  hostileSeatIds: readonly number[]
): number[] {
  if (self.side === 'evil') return [...adjacentIds];
  return adjacentIds.filter((id) => hostileSeatIds.includes(id));
}

export function createExpedition(
  matchId: string,
  round: number,
  teamIds: readonly number[],
  sideOf: (seatId: number) => Side,
  ruleOverrides: Partial<ExpeditionRules> = {}
): ExpeditionState {
  const rules = normalizeExpeditionRules(ruleOverrides);
  if (typeof matchId !== 'string' || matchId.length === 0) {
    throw new ExpeditionError('ACTION_INVALID', 'A non-empty match identity is required');
  }
  if (!Number.isInteger(round) || round < 0) {
    throw new ExpeditionError('ACTION_INVALID', 'A canonical round is required');
  }
  if (!Array.isArray(teamIds) || teamIds.length === 0) {
    throw new ExpeditionError('ACTOR', 'An expedition needs an approved team');
  }
  const team = sortedSeats(teamIds);
  if (new Set(team).size !== team.length) {
    throw new ExpeditionError('ACTOR', 'The expedition team repeats a seat');
  }
  if (team.length > SPAWN_CELLS.length) {
    throw new ExpeditionError('ACTOR', 'The expedition team exceeds the map');
  }
  if (team.some((seatId) => !Number.isInteger(seatId) || seatId < 0)) {
    throw new ExpeditionError('ACTOR', 'The expedition team names an invalid seat');
  }

  const participants: Record<number, ExpeditionParticipant> = {};
  const events: ExpeditionEvent[] = [];
  team.forEach((seatId, index) => {
    const spawn = SPAWN_CELLS[index] ?? { x: 0, y: 0 };
    const side = sideOf(seatId);
    if (side !== 'good' && side !== 'evil') {
      throw new ExpeditionError('ACTOR', 'The expedition team has no side');
    }
    participants[seatId] = {
      seatId,
      side,
      x: spawn.x,
      y: spawn.y,
      hp: rules.playerHp,
      ap: rules.ap,
      cooldown: 0,
    };
    events.push({
      turn: 1,
      kind: 'spawn',
      seatId,
      to: { x: spawn.x, y: spawn.y },
    });
  });

  const ambush = team.some((seatId) => participants[seatId]?.side === 'evil');

  return {
    matchId,
    round,
    team,
    turn: 1,
    maxTurns: rules.maxTurns,
    rules,
    status: 'active',
    reason: null,
    participants,
    ambush,
    guardian: {
      x: EXPEDITION_GUARDIAN_START.x,
      y: EXPEDITION_GUARDIAN_START.y,
      hp: ambush ? rules.guardianHp : 0,
      maxHp: ambush ? rules.guardianHp : 0,
      stagger: 0,
    },
    objective: { x: EXPEDITION_OBJECTIVE.x, y: EXPEDITION_OBJECTIVE.y },
    events,
    processedActionIds: [],
    returnedSeatIds: [],
  };
}

export function legalMovesFor(state: ExpeditionState, seatId: number): ExpeditionCell[] {
  if (state.status !== 'active') return [];
  const participant = state.participants[seatId];
  if (!participant || participant.hp <= 0 || participant.ap <= 0) return [];
  const moves: ExpeditionCell[] = [];
  for (const delta of NEIGHBOR_ORDER) {
    const x = participant.x + delta.x;
    const y = participant.y + delta.y;
    if (!inBounds(x, y)) continue;
    if (cellBlocked(state, x, y, seatId)) continue;
    moves.push({ x, y });
  }
  return moves;
}

function adjacentTeammates(state: ExpeditionState, seatId: number): number[] {
  const self = state.participants[seatId];
  if (!self || self.hp <= 0) return [];
  return sortedSeats(state.team).filter((id) => {
    if (id === seatId) return false;
    const other = state.participants[id];
    return Boolean(other) && other.hp > 0 && manhattan(self, other) === 1;
  });
}

export function expeditionViewFor(state: ExpeditionState, seatId: number): ExpeditionView | null {
  if (!state.team.includes(seatId)) return null;
  const self = state.participants[seatId];
  if (!self) return null;
  const selfView = participantView(self, state.rules);
  const canAct = state.status === 'active' && self.hp > 0 && self.ap > 0;
  const returning = expeditionReturnPending(state);
  const canReturn = returning && self.hp > 0 && !state.returnedSeatIds.includes(seatId);
  const teammateIds = adjacentTeammates(state, seatId);
  const visibleEvents = visibleEventsFor(state, seatId);
  const hostileSeatIds = hostileSeatIdsOf(visibleEvents);
  const attackableTeammateIds = attackableTeammateIdsFor(
    self,
    teammateIds,
    hostileSeatIds
  );
  return {
    active: state.status === 'active',
    turn: state.turn,
    maxTurns: state.maxTurns,
    team: [...state.team],
    grid: { width: EXPEDITION_WIDTH, height: EXPEDITION_HEIGHT },
    objective: { x: state.objective.x, y: state.objective.y },
    ambush: state.ambush,
    guardian: {
      x: state.guardian.x,
      y: state.guardian.y,
      hp: state.guardian.hp,
      maxHp: state.guardian.maxHp,
    },
    participants: state.team.map((id) => participantView(state.participants[id], state.rules)),
    events: visibleEvents.slice(-40),
    self: { ...selfView, canAct, canReturn },
    legalMoves: legalMovesFor(state, seatId),
    canAttackGuardian:
      canAct &&
      self.cooldown === 0 &&
      state.guardian.hp > 0 &&
      manhattan(self, state.guardian) === 1,
    canAttackTeammate:
      canAct && self.cooldown === 0 && attackableTeammateIds.length > 0,
    adjacentTeammateIds: teammateIds,
    attackableTeammateIds,
    hostileSeatIds,
    canInteractObjective: canAct && self.x === state.objective.x && self.y === state.objective.y,
    canInteractGuardian:
      canAct &&
      state.guardian.hp > 0 &&
      manhattan(self, state.guardian) === 1,
    canWait: canAct,
    returning,
  };
}

export function publicExpeditionStatus(state: ExpeditionState): ExpeditionPublicStatus {
  return { active: state.status === 'active', team: [...state.team] };
}

function livingSeatIds(state: ExpeditionState): number[] {
  return sortedSeats(
    Object.values(state.participants)
      .filter((entry) => entry.hp > 0)
      .map((entry) => entry.seatId)
  );
}

/** The return stage is done once every living participant has acted. */
export function isExpeditionReturnResolved(state: ExpeditionState): boolean {
  if (state.status === 'active') return false;
  return livingSeatIds(state).every((seatId) => state.returnedSeatIds.includes(seatId));
}

export function expeditionReturnPending(state: ExpeditionState): boolean {
  return state.status !== 'active' && !isExpeditionReturnResolved(state);
}

export function canReturnFromExpedition(state: ExpeditionState, seatId: number): boolean {
  if (!expeditionReturnPending(state)) return false;
  const participant = state.participants[seatId];
  return (
    state.team.includes(seatId) &&
    Boolean(participant) &&
    participant.hp > 0 &&
    !state.returnedSeatIds.includes(seatId)
  );
}

export interface ExpeditionReturnInput {
  readonly seatId: number;
  readonly actionId: string;
}

/**
 * Explicit return to council. Only a living team seat may act, and each one
 * must resolve its own return before the public result can be published.
 */
export function applyExpeditionReturn(
  state: ExpeditionState,
  input: ExpeditionReturnInput
): ExpeditionState {
  if (
    !input ||
    typeof input !== 'object' ||
    typeof input.actionId !== 'string' ||
    input.actionId.length === 0
  ) {
    throw new ExpeditionError('ACTION_INVALID', 'A return action id is required');
  }
  if (state.status === 'active') {
    throw new ExpeditionError('RETURN_NOT_READY', 'The expedition has not ended');
  }
  if (!state.team.includes(input.seatId)) {
    throw new ExpeditionError('ACTOR', 'That seat is not on the expedition');
  }
  const actor = state.participants[input.seatId];
  if (!actor || actor.hp <= 0) {
    throw new ExpeditionError('ACTOR', 'A downed seat cannot return');
  }
  if (state.processedActionIds.includes(input.actionId)) {
    throw new ExpeditionError('DUPLICATE_ACTION', 'That action id was already resolved');
  }
  if (isExpeditionReturnResolved(state)) {
    throw new ExpeditionError('RETURN_COMPLETE', 'Every living participant has returned');
  }
  if (state.returnedSeatIds.includes(input.seatId)) {
    throw new ExpeditionError('DUPLICATE_ACTION', 'That seat already returned');
  }
  const processedActionIds = [...state.processedActionIds, input.actionId];
  return {
    ...state,
    returnedSeatIds: sortedSeats([...state.returnedSeatIds, input.seatId]),
    processedActionIds:
      processedActionIds.length > MAX_PROCESSED_ACTIONS
        ? processedActionIds.slice(processedActionIds.length - MAX_PROCESSED_ACTIONS)
        : processedActionIds,
  };
}

export function expeditionOutcome(state: ExpeditionState): ExpeditionOutcome | null {
  if (state.status === 'active') return null;
  const returnedSeatIds = sortedSeats(
    Object.values(state.participants)
      .filter((entry) => entry.hp > 0)
      .map((entry) => entry.seatId)
  );
  const absentSeatIds = sortedSeats(
    Object.values(state.participants)
      .filter((entry) => entry.hp <= 0)
      .map((entry) => entry.seatId)
  );
  return {
    outcome: state.status === 'success' ? 'success' : 'fail',
    turnCount: state.turn,
    injuredSeatIds: absentSeatIds,
    returnedSeatIds,
    absentSeatIds,
  };
}

export function buildExpeditionResult(
  state: ExpeditionState,
  nameOf: (seatId: number) => string
): ExpeditionResult | null {
  const outcome = expeditionOutcome(state);
  if (!outcome) return null;
  return {
    ...outcome,
    round: state.round,
    team: [...state.team],
    injuredNames: outcome.injuredSeatIds.map((seatId) => nameOf(seatId)),
    returnedNames: outcome.returnedSeatIds.map((seatId) => nameOf(seatId)),
    absentNames: outcome.absentSeatIds.map((seatId) => nameOf(seatId)),
    note: EXPEDITION_RETURN_NOTE,
  };
}

/**
 * Restore the smallest injured seat ids until the next expedition can field a
 * legal team. This is the only escape hatch from an injury deadlock.
 */
export interface BoundaryInjuryResult {
  readonly injuredSeats: readonly number[];
  readonly restoredSeats: readonly number[];
  readonly eligibleSeats: readonly number[];
}

export interface FieldingResult extends BoundaryInjuryResult {
  readonly unableToField: boolean;
}

/**
 * Research-only fielding seam. `temporary` keeps the R0 restore rule;
 * `lasting` and `elimination` never restore a casualty automatically.
 */
export function resolveFielding(input: {
  readonly allSeats: readonly number[];
  readonly injuredSeats: Iterable<number>;
  readonly eliminatedSeats?: Iterable<number>;
  readonly requiredTeamSize: number;
  readonly casualty: 'temporary' | 'lasting' | 'elimination';
}): FieldingResult {
  const eliminated = new Set(input.eliminatedSeats ?? []);
  const roster = input.allSeats.filter((seatId) => !eliminated.has(seatId));
  if (input.casualty === 'temporary') {
    const boundary = restoreInjuriesAtBoundary(
      input.injuredSeats,
      roster,
      input.requiredTeamSize
    );
    return { ...boundary, unableToField: boundary.eligibleSeats.length < input.requiredTeamSize };
  }
  const injured = sortedSeats(
    [...input.injuredSeats].filter((seatId) => roster.includes(seatId))
  );
  const eligible = roster.filter((seatId) => !injured.includes(seatId));
  return {
    injuredSeats: injured,
    restoredSeats: [],
    eligibleSeats: eligible,
    unableToField: eligible.length < input.requiredTeamSize,
  };
}

/** Research-only casualty application; temporary is the live R0 default. */
export function applyCasualtyRegime(
  casualty: 'temporary' | 'lasting' | 'elimination',
  previousInjured: Iterable<number>,
  injuredSeatIds: readonly number[]
): { injuredSeats: number[]; eliminatedSeats: number[] } {
  const injured = sortedSeats(injuredSeatIds);
  if (casualty === 'lasting') {
    return {
      injuredSeats: sortedSeats([...previousInjured, ...injured]),
      eliminatedSeats: [],
    };
  }
  if (casualty === 'elimination') {
    return { injuredSeats: injured, eliminatedSeats: injured };
  }
  return { injuredSeats: injured, eliminatedSeats: [] };
}

export function restoreInjuriesAtBoundary(
  injuredSeats: Iterable<number>,
  allSeats: readonly number[],
  requiredTeamSize: number
): BoundaryInjuryResult {
  const all = sortedSeats(allSeats.filter((seatId) => Number.isInteger(seatId)));
  const allSet = new Set(all);
  const remaining = sortedSeats([...injuredSeats].filter((seatId) => allSet.has(seatId)));
  const eligible = all.filter((seatId) => !remaining.includes(seatId));
  const target = Math.max(0, Math.floor(requiredTeamSize));
  const restored: number[] = [];
  while (eligible.length < target && remaining.length > 0) {
    const seatId = remaining.shift();
    if (seatId === undefined) break;
    restored.push(seatId);
    eligible.push(seatId);
  }
  eligible.sort((a, b) => a - b);
  return {
    injuredSeats: remaining,
    restoredSeats: sortedSeats(restored),
    eligibleSeats: eligible,
  };
}

function validateActionShape(input: ExpeditionActionInput): void {
  if (!input || typeof input !== 'object') {
    throw new ExpeditionError('ACTION_INVALID', 'An expedition action is required');
  }
  if (typeof input.actionId !== 'string' || input.actionId.length === 0) {
    throw new ExpeditionError('ACTION_INVALID', 'An action id is required');
  }
  if (
    input.action !== 'move' &&
    input.action !== 'attack' &&
    input.action !== 'interact' &&
    input.action !== 'wait'
  ) {
    throw new ExpeditionError('ACTION_INVALID', 'Unknown expedition action');
  }
}

function endExpedition(
  turn: number,
  events: readonly ExpeditionEvent[],
  status: 'success' | 'fail',
  reason: ExpeditionEndReason
): { status: 'success' | 'fail'; reason: ExpeditionEndReason; events: ExpeditionEvent[] } {
  const nextEvents = appendEvent(events, {
    turn,
    kind: 'end',
    outcome: status,
    reason,
  });
  return { status, reason, events: nextEvents };
}

function applyDamage(
  participants: Record<number, ExpeditionParticipant>,
  targetId: number,
  damage: number
): { participants: Record<number, ExpeditionParticipant>; downed: boolean } {
  const target = participants[targetId];
  if (!target) return { participants, downed: false };
  const hp = Math.max(0, target.hp - damage);
  return {
    participants: { ...participants, [targetId]: { ...target, hp } },
    downed: target.hp > 0 && hp === 0,
  };
}

function resolveGuardianTurn(
  turn: number,
  guardian: ExpeditionGuardian,
  participants: Record<number, ExpeditionParticipant>,
  events: readonly ExpeditionEvent[],
  guardianRange: number
): {
  guardian: ExpeditionGuardian;
  participants: Record<number, ExpeditionParticipant>;
  events: ExpeditionEvent[];
  downedSeatId: number | null;
} {
  let nextEvents = [...events];
  if (guardian.hp <= 0) {
    return { guardian, participants, events: nextEvents, downedSeatId: null };
  }
  if (guardian.stagger > 0) {
    nextEvents = appendEvent(nextEvents, {
      turn,
      kind: 'guardian',
      note: 'staggered',
    });
    return {
      guardian: { ...guardian, stagger: 0 },
      participants,
      events: nextEvents,
      downedSeatId: null,
    };
  }

  const candidates = Object.values(participants)
    .filter(
      (entry) =>
        entry.hp > 0 && manhattan(entry, guardian) <= guardianRange
    )
    .sort(
      (a, b) =>
        manhattan(a, guardian) - manhattan(b, guardian) || a.seatId - b.seatId
    );
  const target = candidates[0];
  if (!target) {
    return { guardian, participants, events: nextEvents, downedSeatId: null };
  }
  const damaged = applyDamage(participants, target.seatId, 1);
  nextEvents = appendEvent(
    nextEvents,
    observedEvent(
      participants,
      { turn, kind: 'guardian', seatId: target.seatId, damage: 1 },
      { x: target.x, y: target.y },
      target.seatId
    )
  );
  if (damaged.downed) {
    nextEvents = appendEvent(
      nextEvents,
      observedEvent(
        participants,
        { turn, kind: 'down', seatId: target.seatId },
        { x: target.x, y: target.y },
        target.seatId
      )
    );
  }
  return {
    guardian,
    participants: damaged.participants,
    events: nextEvents,
    downedSeatId: damaged.downed ? target.seatId : null,
  };
}

function finishTurn(
  state: {
    turn: number;
    maxTurns: number;
    rules: ExpeditionRules;
    participants: Record<number, ExpeditionParticipant>;
    guardian: ExpeditionGuardian;
    events: readonly ExpeditionEvent[];
  }
): {
  turn: number;
  participants: Record<number, ExpeditionParticipant>;
  guardian: ExpeditionGuardian;
  events: ExpeditionEvent[];
  status: 'active' | 'success' | 'fail';
  reason: ExpeditionEndReason | null;
} {
  const guardianResult = resolveGuardianTurn(
    state.turn,
    state.guardian,
    state.participants,
    state.events,
    state.rules.guardianRange
  );
  const participants = guardianResult.participants;
  const guardian = guardianResult.guardian;
  let events = guardianResult.events;
  const living = Object.values(participants).filter((entry) => entry.hp > 0);

  if (living.length === 0) {
    const ended = endExpedition(
      state.turn,
      events,
      'fail',
      guardianResult.downedSeatId !== null ? 'guardian' : 'all-down'
    );
    return {
      turn: state.turn,
      participants,
      guardian,
      events: ended.events,
      status: ended.status,
      reason: ended.reason,
    };
  }

  if (state.turn >= state.maxTurns) {
    const ended = endExpedition(state.turn, events, 'fail', 'timeout');
    return {
      turn: state.turn,
      participants,
      guardian,
      events: ended.events,
      status: ended.status,
      reason: ended.reason,
    };
  }

  const nextTurn = state.turn + 1;
  const refreshed: Record<number, ExpeditionParticipant> = {};
  for (const [key, entry] of Object.entries(participants)) {
    refreshed[Number(key)] =
      entry.hp <= 0
        ? entry
        : {
            seatId: entry.seatId,
            side: entry.side,
            x: entry.x,
            y: entry.y,
            hp: entry.hp,
            ap: state.rules.ap,
            cooldown: Math.max(0, entry.cooldown - 1),
          };
  }
  events = appendEvent(events, { turn: nextTurn, kind: 'turn' });
  return {
    turn: nextTurn,
    participants: refreshed,
    guardian,
    events,
    status: 'active',
    reason: null,
  };
}

export function applyExpeditionAction(
  state: ExpeditionState,
  input: ExpeditionActionInput
): ExpeditionState {
  if (state.status !== 'active') {
    throw new ExpeditionError('EXPEDITION_NOT_ACTIVE', 'The expedition has already ended');
  }
  validateActionShape(input);
  if (!state.team.includes(input.seatId)) {
    throw new ExpeditionError('ACTOR', 'That seat is not on the expedition');
  }
  const actor = state.participants[input.seatId];
  if (!actor || actor.hp <= 0) {
    throw new ExpeditionError('ACTOR', 'That seat is down');
  }
  if (state.processedActionIds.includes(input.actionId)) {
    throw new ExpeditionError('DUPLICATE_ACTION', 'That action id was already resolved');
  }
  if (actor.ap <= 0) {
    throw new ExpeditionError('NO_AP', 'That seat has no action points left this turn');
  }

  const participants: Record<number, ExpeditionParticipant> = { ...state.participants };
  let events: ExpeditionEvent[] = [...state.events];
  let guardian: ExpeditionGuardian = { ...state.guardian };
  let status: ExpeditionStatus = 'active';
  let reason: ExpeditionEndReason | null = null;
  let downCause: 'guardian' | 'betrayal' | null = null;
  const nextActor: {
    seatId: number;
    side: Side;
    x: number;
    y: number;
    hp: number;
    ap: number;
    cooldown: number;
  } = { ...actor };

  if (input.action === 'move') {
    if (!Number.isInteger(input.x) || !Number.isInteger(input.y)) {
      throw new ExpeditionError('ACTION_INVALID', 'A move needs integer coordinates');
    }
    const x = input.x as number;
    const y = input.y as number;
    if (!inBounds(x, y)) {
      throw new ExpeditionError('RANGE', 'That cell is outside the map');
    }
    if (manhattan(actor, { x, y }) !== 1) {
      throw new ExpeditionError('RANGE', 'A move must be one orthogonal cell');
    }
    if (cellBlocked(state, x, y, actor.seatId)) {
      throw new ExpeditionError('CELL_BLOCKED', 'That cell is occupied');
    }
    nextActor.x = x;
    nextActor.y = y;
    events = appendEvent(events, {
      turn: state.turn,
      kind: 'move',
      seatId: actor.seatId,
      from: { x: actor.x, y: actor.y },
      to: { x, y },
    });
  } else if (input.action === 'attack') {
    if (input.target === 'guardian') {
      if (guardian.hp <= 0) {
        throw new ExpeditionError('TARGET_INVALID', 'The guardian is already defeated');
      }
      if (manhattan(actor, guardian) !== 1) {
        throw new ExpeditionError('RANGE', 'The guardian is out of range');
      }
      if (actor.cooldown > 0) {
        throw new ExpeditionError('COOLDOWN', 'That seat must wait before attacking again');
      }
      guardian = { ...guardian, hp: Math.max(0, guardian.hp - 1) };
      nextActor.cooldown = state.rules.attackCooldown;
      events = appendEvent(
        events,
        observedEvent(
          state.participants,
          {
            turn: state.turn,
            kind: 'attack',
            seatId: actor.seatId,
            target: 'guardian',
            damage: 1,
          },
          { x: actor.x, y: actor.y }
        )
      );
      if (guardian.hp === 0) {
        events = appendEvent(events, {
          turn: state.turn,
          kind: 'guardian',
          note: 'defeated',
        });
      }
    } else if (typeof input.target === 'number') {
      const targetId = input.target;
      if (!Number.isInteger(targetId) || targetId === actor.seatId) {
        throw new ExpeditionError('TARGET_INVALID', 'That target is not a teammate');
      }
      const target = state.participants[targetId];
      if (!target || !state.team.includes(targetId) || target.hp <= 0) {
        throw new ExpeditionError('TARGET_INVALID', 'That target is not a living teammate');
      }
      if (manhattan(actor, target) !== 1) {
        throw new ExpeditionError('RANGE', 'That teammate is out of range');
      }
      if (
        actor.side !== 'evil' &&
        !hostileSeatIdsOf(visibleEventsFor(state, actor.seatId)).includes(targetId)
      ) {
        throw new ExpeditionError(
          'FORBIDDEN',
          'A good seat may only retaliate against a witnessed hostile teammate'
        );
      }
      if (actor.cooldown > 0) {
        throw new ExpeditionError('COOLDOWN', 'That seat must wait before attacking again');
      }
      const damaged = applyDamage(participants, targetId, 1);
      participants[targetId] = damaged.participants[targetId];
      nextActor.cooldown = state.rules.attackCooldown;
      events = appendEvent(
        events,
        observedEvent(
          state.participants,
          {
            turn: state.turn,
            kind: 'attack',
            seatId: actor.seatId,
            target: targetId,
            damage: 1,
          },
          { x: actor.x, y: actor.y },
          targetId
        )
      );
      if (damaged.downed) {
        downCause = 'betrayal';
        events = appendEvent(
          events,
          observedEvent(
            state.participants,
            { turn: state.turn, kind: 'down', seatId: targetId },
            { x: target.x, y: target.y },
            targetId
          )
        );
      }
    } else {
      throw new ExpeditionError('TARGET_INVALID', 'An attack needs a guardian or teammate target');
    }
  } else if (input.action === 'interact') {
    const onObjective = actor.x === state.objective.x && actor.y === state.objective.y;
    if (onObjective) {
      if (input.sabotage === true) {
        if (actor.side !== 'evil') {
          throw new ExpeditionError('FORBIDDEN', 'Only an evil seat can sabotage the objective');
        }
        events = appendEvent(events, {
          turn: state.turn,
          kind: 'interact',
          seatId: actor.seatId,
          note: 'sabotage',
        });
        const ended = endExpedition(state.turn, events, 'fail', 'sabotage');
        status = ended.status;
        reason = ended.reason;
        events = ended.events;
      } else {
        events = appendEvent(events, {
          turn: state.turn,
          kind: 'interact',
          seatId: actor.seatId,
          note: 'objective',
        });
        const ended = endExpedition(state.turn, events, 'success', 'objective');
        status = ended.status;
        reason = ended.reason;
        events = ended.events;
      }
    } else if (guardian.hp > 0 && manhattan(actor, guardian) === 1) {
      guardian = { ...guardian, stagger: Math.max(guardian.stagger, 1) };
      events = appendEvent(events, {
        turn: state.turn,
        kind: 'interact',
        seatId: actor.seatId,
        note: 'stagger',
      });
    } else {
      throw new ExpeditionError('RANGE', 'There is nothing to interact with here');
    }
  } else {
    nextActor.ap = 0;
    events = appendEvent(events, {
      turn: state.turn,
      kind: 'wait',
      seatId: actor.seatId,
      note: 'rest',
    });
  }

  if (input.action !== 'wait') nextActor.ap = Math.max(0, nextActor.ap - 1);
  participants[actor.seatId] = nextActor;

  const processedActionIds = [...state.processedActionIds, input.actionId];
  const boundedActionIds =
    processedActionIds.length > MAX_PROCESSED_ACTIONS
      ? processedActionIds.slice(processedActionIds.length - MAX_PROCESSED_ACTIONS)
      : processedActionIds;

  if (status === 'active') {
    const living = Object.values(participants).filter((entry) => entry.hp > 0);
    if (living.length === 0) {
      const cause = downCause ?? 'all-down';
      const ended = endExpedition(state.turn, events, 'fail', cause);
      status = ended.status;
      reason = ended.reason;
      events = ended.events;
    } else if (living.every((entry) => entry.ap <= 0)) {
      const finished = finishTurn({
        turn: state.turn,
        maxTurns: state.maxTurns,
        rules: state.rules,
        participants,
        guardian,
        events,
      });
      status = finished.status;
      reason = finished.reason;
      events = finished.events;
      guardian = finished.guardian;
      if (status === 'active') {
        return {
          ...state,
          turn: finished.turn,
          participants: finished.participants,
          guardian: finished.guardian,
          events: finished.events,
          processedActionIds: boundedActionIds,
          status,
          reason,
        };
      }
      return {
        ...state,
        turn: finished.turn,
        participants: finished.participants,
        guardian: finished.guardian,
        events: finished.events,
        processedActionIds: boundedActionIds,
        status,
        reason,
      };
    }
  }

  return {
    ...state,
    participants,
    guardian,
    events,
    processedActionIds: boundedActionIds,
    status,
    reason,
  };
}

/**
 * Resolve a finished variant through the public mission event/trust update and
 * the normal round resolver. This never calls executeMission and never invents
 * a good-aligned 'fail' card: a variant failure is a hazard/betrayal aggregate,
 * not a classic mission card.
 */
export function resolveExpeditionMission(
  state: GameState,
  expedition: ExpeditionState,
  players: Player[],
  config: GameConfig
): GameState {
  if (state.phase !== 'mission') {
    throw new Error('An expedition can only resolve during the mission phase');
  }
  if (state.matchId !== expedition.matchId) {
    throw new Error('The expedition belongs to another match');
  }
  if (state.round !== expedition.round) {
    throw new Error('The expedition belongs to another round');
  }
  const proposed = sortedSeats(state.proposedTeam);
  const team = sortedSeats(expedition.team);
  if (proposed.length !== team.length || proposed.some((id, index) => id !== team[index])) {
    throw new Error('The expedition team is not the approved team');
  }
  if (expedition.status === 'active') {
    throw new Error('The expedition has not ended');
  }

  const success = expedition.status === 'success';
  const action: GameActionEvent = {
    type: 'mission',
    round: state.round,
    team: [...expedition.team],
    fails: success ? 0 : 1,
    successes: success ? 1 : 0,
  };
  const trustMatrix = applyActionToTrustMatrix(
    state.trustMatrix,
    action,
    players,
    state.privateFacts
  );
  const missionResults = [...state.missionResults];
  missionResults[state.round] = success ? 'success' : 'fail';
  const nextState: GameState = {
    ...state,
    missionResults,
    goodWins: state.goodWins + (success ? 1 : 0),
    evilWins: state.evilWins + (success ? 0 : 1),
    gameHistory: [...state.gameHistory, action],
    trustMatrix,
  };

  const winner = checkWinCondition(nextState, config);
  if (winner === 'evil') {
    return { ...nextState, winner, phase: 'finished', endReason: 'evil_missions' };
  }
  return resolveRound(nextState, config, players);
}

function betrayalRoll(
  matchId: string,
  round: number,
  turn: number,
  seatId: number,
  purpose: string
): number {
  const input = `${matchId}:${round}:${turn}:${seatId}:${purpose}`;
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296;
}

function betrayalChance(persona: Persona): number {
  const raw = 0.08 + 0.3 * persona.boldness - 0.1 * persona.caution;
  return Math.min(0.4, Math.max(0.05, raw));
}

function shouldBetray(context: ExpeditionAiContext, purpose: string): boolean {
  return (
    betrayalRoll(
      context.matchId,
      context.round,
      context.turn,
      context.seatId,
      purpose
    ) < betrayalChance(context.persona)
  );
}

export function expeditionAiContext(
  state: ExpeditionState,
  seatId: number,
  persona?: Persona
): ExpeditionAiContext {
  const self = state.participants[seatId];
  if (!self) throw new ExpeditionError('ACTOR', 'That seat is not on the expedition');
  const hostileSeatIds = hostileSeatIdsOf(visibleEventsFor(state, seatId));
  const adjacentIds = adjacentTeammates(state, seatId);
  return {
    matchId: state.matchId,
    round: state.round,
    turn: state.turn,
    seatId,
    side: self.side,
    persona: persona ?? personaForSeat(seatId),
    objective: { x: state.objective.x, y: state.objective.y },
    ambush: state.ambush,
    guardian: {
      x: state.guardian.x,
      y: state.guardian.y,
      hp: state.guardian.hp,
    },
    participants: state.team.map((id) => {
      const entry = state.participants[id];
      return {
        seatId: id,
        x: entry.x,
        y: entry.y,
        hp: entry.hp,
        ap: entry.ap,
        cooldown: entry.cooldown,
      };
    }),
    legalMoves: legalMovesFor(state, seatId),
    hostileSeatIds,
    attackableTeammateIds: attackableTeammateIdsFor(self, adjacentIds, hostileSeatIds),
  };
}

function defaultExpeditionPolicy(context: ExpeditionAiContext): ExpeditionDecision {
  const self = context.participants.find((entry) => entry.seatId === context.seatId);
  if (!self || self.hp <= 0 || self.ap <= 0) return { action: 'wait' };
  if (self.x === context.objective.x && self.y === context.objective.y) {
    if (context.side === 'evil' && shouldBetray(context, 'sabotage')) {
      return { action: 'interact', sabotage: true };
    }
    return { action: 'interact' };
  }
  if (
    context.guardian.hp > 0 &&
    manhattan(self, context.guardian) === 1 &&
    self.cooldown === 0
  ) {
    return { action: 'attack', target: 'guardian' };
  }
  if (context.attackableTeammateIds.length > 0 && self.cooldown === 0) {
    const target = context.attackableTeammateIds[0];
    if (context.side !== 'evil') {
      // Good retaliation is driven only by witnessed hostile behavior.
      return { action: 'attack', target };
    }
    if (shouldBetray(context, 'attack')) {
      return { action: 'attack', target };
    }
  }
  if (context.legalMoves.length > 0) {
    const ranked = [...context.legalMoves].sort(
      (a, b) =>
        manhattan(a, context.objective) - manhattan(b, context.objective) ||
        a.y - b.y ||
        a.x - b.x
    );
    const step = ranked[0];
    return { action: 'move', x: step.x, y: step.y };
  }
  return { action: 'wait' };
}

/** Deterministic policy: same state and persona always pick the same action. */
export function chooseExpeditionAction(
  state: ExpeditionState,
  seatId: number,
  policy?: ExpeditionAiPolicy,
  persona?: Persona
): ExpeditionDecision {
  const context = expeditionAiContext(state, seatId, persona);
  const decision = policy ? policy(context) : defaultExpeditionPolicy(context);
  if (!decision) return { action: 'wait' };
  if (
    decision.action !== 'move' &&
    decision.action !== 'attack' &&
    decision.action !== 'interact' &&
    decision.action !== 'wait'
  ) {
    throw new ExpeditionError('ACTION_INVALID', 'The AI policy returned an unknown action');
  }
  return decision;
}
