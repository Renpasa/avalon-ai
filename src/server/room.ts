import type {
  CasualtyRegime,
  GameConfig,
  Player,
  Role,
  RoleComposition,
  Side,
  VictoryRule,
} from '../types/avalon';
import {
  EXPERIMENTAL_COMPOSITION,
  EXPERIMENTAL_SEATS,
  EXPERIMENTAL_SPECIAL_ROLES,
  ROLE_LABELS,
} from '../types/avalon';
import type { GameState, PrivateFact } from '../types/game';
import { MISSION_SIZES } from '../types/game';
import { assignRoles, compositionFor } from '../engine/setup';
import {
  createInitialGameState,
  eliminateSeats,
  finishGame,
  legalAssassinationTargets,
  proposeTeam,
  recordPublicClaim,
} from '../engine/gameLoop';
import {
  ballotComplete,
  castVote,
  closeBallot,
  missingVotes,
  openBallot,
  playSecretCard,
  closeMissionRound,
  missionRoundComplete,
  missingCards,
  openMissionRound,
  type SecretBallot,
  type SecretMissionRound,
} from '../engine/ballot';
import { inspectPlayer } from '../engine/lake';
import { resolveAssassination } from '../engine/gameLoop';
import { createPublicSnapshot } from '../engine/context';
import {
  aiAssassinate,
  aiPlayCard,
  aiProposeTeam,
  aiVote,
} from '../engine/ai';
import { LlmManager, type LlmOutcome } from '../engine/LlmManager';
import {
  ExpeditionError,
  applyCasualtyRegime,
  applyExpeditionAction,
  applyExpeditionReturn,
  buildExpeditionResult,
  canReturnFromExpedition,
  chooseExpeditionAction,
  createExpedition,
  expeditionOutcome,
  expeditionViewFor,
  expeditionWitnessFor,
  isExpeditionReturnResolved,
  publicExpeditionStatus,
  resolveExpeditionMission,
  resolveFielding,
  type ExpeditionResult,
  type ExpeditionEventView,
  type ExpeditionRules,
  type ExpeditionState,
  type ExpeditionView,
} from './expedition';
import {
  FinaleError,
  FINALE_AI_STEP_MS,
  applyFinaleAction,
  chooseFinaleAiAction,
  createFinale,
  expireFinale,
  finaleResult,
  finaleViewFor,
  resolveFinaleAttempt,
  type FinaleState,
  type FinaleView,
} from './finale';

export type RoomPhase = 'lobby' | 'reveal' | 'playing' | 'finished';
export type SeatKind = 'human' | 'ai';
export type RoomMode = 'classic' | 'expedition';
export type RoomVariant = 'classic' | 'expedition' | 'experimental';

export interface RoomSeat {
  id: number;
  name: string;
  kind: SeatKind;
  ready: boolean;
  connected: boolean;
  confirmed: boolean;
  token?: string;
}

export interface PublicSeat {
  id: number;
  name: string;
  kind: SeatKind;
  ready: boolean;
  connected: boolean;
  confirmed: boolean;
}

export interface VisiblePlayer {
  id: number;
  name: string;
  label: string;
}

export interface RoleRevealEntry {
  seatId: number;
  name: string;
  role: Role;
  side: Side;
}

export interface PrivateView {
  seatId: number;
  name: string;
  role: Role | null;
  roleLabel: string | null;
  side: Side | null;
  visible: VisiblePlayer[];
  privateFacts: PrivateFact[];
  note: string;
  /** This seat's own post-expedition observations; never another seat's. */
  expeditionWitness?: readonly ExpeditionEventView[];
  allRoles?: RoleRevealEntry[];
}

export interface PermittedActions {
  canPropose: boolean;
  canVote: boolean;
  canPlayMission: boolean;
  /** Only present for expedition rooms; classic rooms never expose it. */
  canExpedition?: boolean;
  canLake: boolean;
  canAssassinate: boolean;
  canConfirmRole: boolean;
  canClaim: boolean;
  canChat: boolean;
  canReplay: boolean;
  canStart: boolean;
  /** Experimental finale only; false everywhere else. */
  canFinaleMove: boolean;
  canFinaleProtect: boolean;
  canFinaleAttempt: boolean;
  requiredTeamSize: number | null;
  humanSeats: number;
  waitingFor: string[];
}

export interface RoomSnapshot {
  roomId: string;
  revision: number;
  phase: RoomPhase;
  joinCode: string;
  hostSeat: number;
  mode: RoomMode;
  /** Room-local seat count; classic five stays five. */
  playerCount: number;
  variant: RoomVariant;
  variantLabel: string;
  composition: RoleComposition;
  missionSizes: number[];
  matchId: string | null;
  seats: PublicSeat[];
  public: Record<string, unknown>;
  private: PrivateView;
  permittedActions: PermittedActions;
  /** Team-only expedition projection. Absent for classic and non-team seats. */
  expedition?: ExpeditionView;
  /** Public arena plus this seat's own legal finale actions. */
  finale?: FinaleView;
}

export interface JoinResult extends RoomSnapshot {
  seatId: number;
  token: string;
}

export interface CreateRoomInput {
  name: string;
  mode?: RoomMode;
  /** Per-room scale; omitted keeps the store default (R0 five). */
  seats?: number;
}

export interface ActionInput {
  seat: number;
  token: string;
  expectedRevision?: number;
  actionId: string;
  type: string;
  payload?: unknown;
}

export interface RoomStoreOptions {
  now?: () => number;
  roomTtlMs?: number;
  maxRooms?: number;
  maxSeats?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  llm?: LlmManager;
  /** Deterministic seam for role assignment and the initial leader. */
  random?: () => number;
  /** Test-only expedition rules seam; omitted values are exact R0 defaults. */
  expeditionRules?: Partial<ExpeditionRules>;
  /** Test-only pre-existing injury seam; never set by production callers. */
  testInjuredSeats?: readonly number[];
  /** Lake control; defaults to enabled, matching R0. */
  useLakeOfAvalon?: boolean;
  /**
   * Research-only room-local rules. Omitted values reproduce R0 exactly.
   * `playerCount` also fixes the seat count, AI fill and mission sizes.
   */
  variant?: RoomVariantOptions;
}

export interface RoomVariantOptions {
  playerCount?: number;
  roleComposition?: RoleComposition;
  casualtyRegime?: CasualtyRegime;
  victoryRule?: VictoryRule;
}

interface InternalRoom {
  id: string;
  joinCode: string;
  mode: RoomMode;
  playerCount: number;
  experimental: boolean;
  variant: RoomVariant;
  roleComposition: RoleComposition | null;
  specialRoles: Role[];
  revision: number;
  phase: RoomPhase;
  hostSeat: number;
  seats: RoomSeat[];
  players: Player[];
  state: GameState | null;
  ballot: SecretBallot | null;
  mission: SecretMissionRound | null;
  expedition: ExpeditionState | null;
  expeditionResult: ExpeditionResult | null;
  /** Per-seat post-return observations; cleared when the next expedition starts. */
  expeditionWitness: Map<number, readonly ExpeditionEventView[]>;
  finale: FinaleState | null;
  injuredSeats: Set<number>;
  notes: Record<number, string>;
  lastActivity: number;
  actionResponses: Map<string, { seatId: number; snapshot: RoomSnapshot }>;
  inFlight: Map<string, { seatId: number; promise: Promise<RoomSnapshot> }>;
  generation: number;
}

export interface RoomStore {
  createRoom(input: CreateRoomInput): Promise<JoinResult>;
  joinRoom(joinCode: string, input: { name: string }): Promise<JoinResult>;
  getSnapshot(roomId: string, seatId: number, token: string): Promise<RoomSnapshot>;
  setReady(roomId: string, seatId: number, token: string, ready?: boolean): Promise<RoomSnapshot>;
  startRoom(roomId: string, seatId: number, token: string): Promise<RoomSnapshot>;
  act(roomId: string, input: ActionInput): Promise<RoomSnapshot>;
  replay(roomId: string, seatId: number, token: string): Promise<RoomSnapshot>;
  leave(roomId: string, seatId: number, token: string): Promise<{ ok: true }>;
  roomCount(): number;
}

export class RoomError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'RoomError';
    this.status = status;
    this.code = code;
  }
}

const DEFAULT_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_ROOMS = 20;
const DEFAULT_MAX_SEATS = 5;
const MAX_ACTION_HISTORY = 200;
const MAX_CHAT_LENGTH = 400;

const VARIANT_LABELS: Record<RoomVariant, string> = {
  classic: 'Classic',
  expedition: 'Expedition',
  experimental: 'Experimental finale',
};

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function newToken(): string {
  return randomHex(32);
}

function newJoinCode(taken: Set<string>): string {
  for (;;) {
    const code = randomHex(3).toUpperCase();
    if (!taken.has(code)) return code;
  }
}

function requireName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new RoomError(400, 'INVALID_NAME', 'A display name is required');
  }
  const name = raw.trim();
  if (name.length === 0 || name.length > 24) {
    throw new RoomError(400, 'INVALID_NAME', 'Display names must be 1 to 24 characters');
  }
  return name;
}

function publicSeats(room: InternalRoom): PublicSeat[] {
  return room.seats
    .map((seat) => ({
      id: seat.id,
      name: seat.name,
      kind: seat.kind,
      ready: seat.ready,
      connected: seat.connected,
      confirmed: seat.confirmed,
    }))
    .sort((a, b) => a.id - b.id);
}

/** Build the seat-authorized projection. Never call without an authentic seat. */
function buildSnapshot(room: InternalRoom, seatId: number, at: number): RoomSnapshot {
  const seat = room.seats.find((entry) => entry.id === seatId);
  if (!seat) throw new RoomError(403, 'FORBIDDEN', 'Seat capability is not valid');

  const player = room.players.find((entry) => entry.id === seatId) ?? null;
  const state = room.state;
  const nameById = new Map(room.seats.map((entry) => [entry.id, entry.name]));

  const visible: VisiblePlayer[] = player
    ? Object.entries(player.visibleLabels)
        .filter(([, label]) => label !== '未知 (Unknown)')
        .map(([id, label]) => ({
          id: Number(id),
          name: nameById.get(Number(id)) ?? `玩家 ${Number(id)}`,
          label,
        }))
        .sort((a, b) => a.id - b.id)
    : [];

  const privateFacts = state?.privateFacts?.[seatId] ?? [];
  const expeditionWitness = room.expeditionWitness.get(seatId);
  const allRoles =
    room.phase === 'finished' && room.players.length > 0
      ? room.players.map((entry) => ({
          seatId: entry.id,
          name: nameById.get(entry.id) ?? entry.name,
          role: entry.role,
          side: entry.side,
        }))
      : undefined;

  const privateView: PrivateView = {
    seatId,
    name: seat.name,
    role: player?.role ?? null,
    roleLabel: player ? ROLE_LABELS[player.role] : null,
    side: player?.side ?? null,
    visible,
    privateFacts: [...privateFacts],
    note: room.notes[seatId] ?? '',
    ...(expeditionWitness && expeditionWitness.length > 0
      ? { expeditionWitness: expeditionWitness.map((event) => ({ ...event })) }
      : {}),
    ...(allRoles ? { allRoles } : {}),
  };

  const pending = {
    ballots: room.ballot ? missingVotes(room.ballot).length : 0,
    missions: room.mission ? missingCards(room.mission).length : 0,
  };

  const publicView: Record<string, unknown> = state
    ? {
        ...createPublicSnapshot(state, room.players),
        seats: publicSeats(room),
        pending,
      }
    : {
        phase: 'lobby',
        seats: publicSeats(room),
        pending,
        players: [],
        history: [],
        chat: [],
        publicClaims: [],
        missionResults: ['pending', 'pending', 'pending', 'pending', 'pending'],
      };

  if (room.mode === 'expedition') {
    publicView.injuredSeatIds = [...room.injuredSeats].sort((a, b) => a - b);
    if (room.expedition) publicView.expedition = publicExpeditionStatus(room.expedition);
    if (room.expeditionResult) publicView.expeditionResult = room.expeditionResult;
  }

  if (room.finale) {
    publicView.finaleStatus = room.finale.status;
    if (room.finale.status === 'active') publicView.phase = 'finale';
  }

  const expeditionView = room.expedition
    ? expeditionViewFor(room.expedition, seatId)
    : null;
  const finaleView = room.finale
    ? finaleViewFor(room.finale, seatId, {
        now: at,
        role: player?.role ?? null,
        side: player?.side ?? null,
      })
    : undefined;

  return {
    roomId: room.id,
    revision: room.revision,
    phase: room.phase,
    joinCode: room.joinCode,
    hostSeat: room.hostSeat,
    mode: room.mode,
    playerCount: room.playerCount,
    variant: room.variant,
    variantLabel: VARIANT_LABELS[room.variant],
    composition: compositionFor(room.playerCount, room.roleComposition ?? undefined),
    missionSizes: [...(MISSION_SIZES[room.playerCount] ?? [])],
    matchId: state?.matchId ?? null,
    seats: publicSeats(room),
    public: publicView,
    private: privateView,
    permittedActions: permittedActions(room, seat, player, state, finaleView ?? null),
    ...(expeditionView ? { expedition: expeditionView } : {}),
    ...(finaleView ? { finale: finaleView } : {}),
  };
}

function permittedActions(
  room: InternalRoom,
  seat: RoomSeat,
  player: Player | null,
  state: GameState | null,
  finaleView: FinaleView | null
): PermittedActions {
  const humanSeats = room.seats.filter((entry) => entry.kind === 'human').length;
  const allReady =
    humanSeats >= 2 &&
    room.seats
      .filter((entry) => entry.kind === 'human')
      .every((entry) => entry.ready);
  const isHuman = seat.kind === 'human';
  const gamePhase = state?.phase ?? null;
  const selfExpedition = room.expedition?.participants[seat.id] ?? null;
  const spectator = (state?.eliminatedSeats ?? []).includes(seat.id);
  const canActAsHuman = isHuman && !spectator;
  const missionSizes = MISSION_SIZES[room.playerCount];

  const requiredTeamSize =
    state && gamePhase === 'proposing' && missionSizes
      ? missionSizes[state.round] ?? null
      : null;

  let waitingFor: string[] = [];
  if (room.phase === 'reveal') {
    waitingFor = room.seats
      .filter((entry) => entry.kind === 'human' && !entry.confirmed)
      .map((entry) => entry.name);
  } else if (state && gamePhase === 'proposing') {
    waitingFor = [room.seats.find((entry) => entry.id === state.leaderIndex)?.name ?? 'Leader'];
  } else if (state && gamePhase === 'lake') {
    waitingFor = [
      room.seats.find((entry) => entry.id === state.lakeHolder)?.name ?? 'Lake holder',
    ];
  } else if (state && gamePhase === 'assassination') {
    // The Assassin's identity is secret. Expose only that the table waits.
    waitingFor = [];
  }

  return {
    canPropose:
      canActAsHuman &&
      room.phase === 'playing' &&
      gamePhase === 'proposing' &&
      state?.leaderIndex === seat.id,
    canVote:
      canActAsHuman &&
      room.phase === 'playing' &&
      gamePhase === 'voting' &&
      room.ballot !== null &&
      !Object.prototype.hasOwnProperty.call(room.ballot.submissions, String(seat.id)),
    canPlayMission:
      canActAsHuman &&
      room.phase === 'playing' &&
      gamePhase === 'mission' &&
      room.expedition === null &&
      room.mission !== null &&
      room.mission.team.includes(seat.id) &&
      !Object.prototype.hasOwnProperty.call(room.mission.submissions, String(seat.id)),
    canLake:
      canActAsHuman &&
      room.phase === 'playing' &&
      gamePhase === 'lake' &&
      state?.lakeHolder === seat.id,
    canAssassinate:
      canActAsHuman &&
      room.phase === 'playing' &&
      gamePhase === 'assassination' &&
      room.finale === null &&
      player?.role === 'assassin',
    canConfirmRole: isHuman && room.phase === 'reveal' && !seat.confirmed,
    canClaim: canActAsHuman && room.phase === 'playing',
    canChat: canActAsHuman && room.phase === 'playing',
    canReplay: isHuman && room.phase === 'finished' && seat.id === room.hostSeat,
    canStart: isHuman && room.phase === 'lobby' && seat.id === room.hostSeat && allReady,
    canFinaleMove: Boolean(
      finaleView?.active && finaleView.self && finaleView.self.legalMoves.length > 0
    ),
    canFinaleProtect: Boolean(
      finaleView?.active && finaleView.self && finaleView.self.protectTargets.length > 0
    ),
    canFinaleAttempt: Boolean(
      finaleView?.active && finaleView.self && finaleView.self.attemptTargets.length > 0
    ),
    requiredTeamSize,
    humanSeats,
    waitingFor,
    ...(room.mode === 'expedition'
      ? {
          canExpedition:
            canActAsHuman &&
            room.phase === 'playing' &&
            gamePhase === 'mission' &&
            ((room.expedition?.status === 'active' &&
              room.expedition.team.includes(seat.id) &&
              selfExpedition !== null &&
              selfExpedition.hp > 0 &&
              selfExpedition.ap > 0) ||
              (room.expedition !== null &&
                canReturnFromExpedition(room.expedition, seat.id))),
        }
      : {}),
  };
}

function appendChat(room: InternalRoom, senderId: number | 'system', text: string): void {
  if (!room.state) return;
  room.state = {
    ...room.state,
    chatHistory: [
      ...room.state.chatHistory,
      {
        id: `chat-${room.id}-${room.state.chatHistory.length + 1}`,
        senderId,
        text,
        timestamp: Date.now(),
      },
    ],
  };
}

const SAFE_ACTION_MESSAGES: Record<string, string> = {
  PHASE: 'That action is not available in the current phase',
  ACTOR: 'That seat cannot take this action',
  TEAM_SIZE: 'The proposed group is the wrong size',
  TEAM_DUPLICATE: 'The proposed group repeats a seat',
  TEAM_UNKNOWN: 'The proposed group names an unknown seat',
  VOTE_MISSING: 'Waiting for every seat',
  VOTE_UNKNOWN: 'That seat is not in this room',
  VOTE_INVALID: 'That response is not valid',
  VOTE_DUPLICATE: 'That seat already acted',
  BALLOT_CLOSED: 'That action was already resolved',
  CARD_MISSING: 'Waiting for every team member',
  CARD_UNKNOWN: 'That seat is not on this team',
  CARD_INVALID: 'That selection is not valid',
  CARD_DUPLICATE: 'That seat already acted',
  GOOD_ONLY_SUCCESS: 'That action is not legal for this seat',
  CLAIM_INVALID: 'That public statement is not valid',
  CLAIM_UNKNOWN: 'That seat is not in this room',
  CLAIM_SELF: 'A seat cannot target itself',
  TARGET_INVALID: 'That target is not legal',
  TARGET_SELF: 'A seat cannot target itself',
  TEAM_INJURED: 'Injured seats must miss this expedition',
  EXPEDITION_NOT_ACTIVE: 'The expedition has already ended',
  EXPEDITION_ACTOR: 'That seat is not an active expedition member',
  EXPEDITION_NO_AP: 'That seat has no action points left this turn',
  EXPEDITION_DUPLICATE_ACTION: 'That expedition action was already resolved',
  EXPEDITION_ACTION_INVALID: 'That expedition action is not valid',
  EXPEDITION_RANGE: 'That target is out of range',
  EXPEDITION_CELL_BLOCKED: 'That cell is occupied',
  EXPEDITION_TARGET_INVALID: 'That target is not legal',
  EXPEDITION_COOLDOWN: 'That seat must wait before attacking again',
  EXPEDITION_FORBIDDEN: 'That action is not legal for this seat',
  EXPEDITION_RETURN_NOT_READY: 'The expedition has not ended yet',
  EXPEDITION_RETURN_COMPLETE: 'Every living participant has already returned',
  FINALE_PHASE: 'The finale is not awaiting that action',
  FINALE_ACTOR: 'That seat is not in the finale',
  FINALE_MOVE_INVALID: 'A legal arena cell is required',
  FINALE_MOVE_RANGE: 'A move is exactly one orthogonal cell',
  FINALE_MOVE_BLOCKED: 'That cell is occupied',
  FINALE_PROTECT_FORBIDDEN: 'That seat cannot protect',
  FINALE_PROTECT_INVALID: 'A protection target is required',
  FINALE_PROTECT_SELF: 'A seat cannot protect itself',
  FINALE_PROTECT_RANGE: 'Protection needs an adjacent seat',
  FINALE_PROTECT_USED: 'That seat already raised a shield',
  FINALE_ATTEMPT_FORBIDDEN: 'That seat cannot attempt',
  FINALE_ATTEMPT_CONSUMED: 'The single attempt was already used',
  FINALE_ATTEMPT_RANGE: 'An attempt needs an adjacent target',
  FINALE_ATTEMPT_SELF: 'The Assassin cannot target itself',
  FINALE_ATTEMPT_TARGET_INVALID: 'That target is not in the finale',
  FINALE_DUPLICATE: 'That finale action was already submitted',
};

function asRoomError(error: unknown): RoomError {
  if (error instanceof RoomError) return error;
  let code = 'INTERNAL';
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    code = error.code;
  }
  const status = code === 'ACTOR' ? 403 : code === 'PHASE' ? 423 : 400;
  const message = SAFE_ACTION_MESSAGES[code] ?? 'That action is not legal';
  return new RoomError(status, code, message);
}

function asExpeditionRoomError(error: unknown): RoomError {
  if (error instanceof ExpeditionError) {
    const code =
      error.code === 'EXPEDITION_NOT_ACTIVE'
        ? error.code
        : `EXPEDITION_${error.code}`;
    const status =
      error.code === 'ACTOR' || error.code === 'FORBIDDEN'
        ? 403
        : error.code === 'EXPEDITION_NOT_ACTIVE' || error.code === 'RETURN_NOT_READY'
          ? 423
          : error.code === 'DUPLICATE_ACTION' ||
              error.code === 'COOLDOWN' ||
              error.code === 'NO_AP' ||
              error.code === 'RETURN_COMPLETE'
            ? 409
            : 400;
    return new RoomError(
      status,
      code,
      SAFE_ACTION_MESSAGES[code] ?? 'That expedition action is not legal'
    );
  }
  return asRoomError(error);
}

function asFinaleRoomError(error: unknown): RoomError {
  if (error instanceof FinaleError) {
    const code = `FINALE_${error.code}`;
    const status =
      error.code === 'ACTOR' ||
      error.code === 'PROTECT_FORBIDDEN' ||
      error.code === 'ATTEMPT_FORBIDDEN'
        ? 403
        : error.code === 'PHASE'
          ? 423
          : error.code === 'ATTEMPT_CONSUMED' || error.code === 'PROTECT_USED'
            ? 409
            : 400;
    return new RoomError(status, code, SAFE_ACTION_MESSAGES[code] ?? 'That finale action is not legal');
  }
  return asRoomError(error);
}

/**
 * Frozen sandbox casualty rule: temporary injuries keep a seat in the finale;
 * only elimination removes it. Role/attempt authority remains in the finale.
 */
export function finaleSeatIds(allSeats: readonly number[], eliminatedSeats: readonly number[]): number[] {
  const eliminated = new Set(eliminatedSeats);
  return allSeats.filter((seatId) => !eliminated.has(seatId));
}

export function createRoomStore(options: RoomStoreOptions = {}): RoomStore {
  const now = options.now ?? (() => Date.now());
  const roomTtlMs = options.roomTtlMs ?? DEFAULT_TTL_MS;
  const maxRooms = options.maxRooms ?? DEFAULT_MAX_ROOMS;
  const variant = options.variant;
  const defaultPlayerCount = variant?.playerCount ?? options.maxSeats ?? DEFAULT_MAX_SEATS;
  if (
    !Number.isInteger(defaultPlayerCount) ||
    defaultPlayerCount < 5 ||
    defaultPlayerCount > 12 ||
    defaultPlayerCount === 11
  ) {
    throw new RoomError(400, 'INVALID_SEATS', 'Player count must be an integer in 5..12');
  }
  if (options.maxSeats !== undefined && options.maxSeats !== defaultPlayerCount) {
    throw new RoomError(400, 'INVALID_SEATS', 'maxSeats must equal the configured player count');
  }
  const rateLimitMax = options.rateLimitMax ?? 20;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? 10_000;
  const llm = options.llm ?? new LlmManager({ mode: 'mock', mockDelayMs: 0 });
  const random = options.random ?? Math.random;
  const expeditionRules = options.expeditionRules;
  const useLakeOfAvalon = options.useLakeOfAvalon ?? true;
  const casualtyRegime: CasualtyRegime = variant?.casualtyRegime ?? 'temporary';
  const victoryRule: VictoryRule = variant?.victoryRule ?? 'classic';
  const researchRules = variant !== undefined;

  const rooms = new Map<string, InternalRoom>();
  const codes = new Map<string, string>();
  const requestTimes = new Map<string, number[]>();

  /** Bounded per-room, per-seat capability budget for polls and commands. */
  function enforceRateLimit(room: InternalRoom, seatId: number): void {
    const key = `${room.id}:${seatId}`;
    const time = now();
    const cutoff = time - rateLimitWindowMs;
    const recent = (requestTimes.get(key) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= rateLimitMax) {
      throw new RoomError(429, 'RATE_LIMITED', 'Too many requests; slow down');
    }
    recent.push(time);
    requestTimes.set(key, recent);
  }

  function purgeExpired(): void {
    const time = now();
    for (const [roomId, room] of rooms) {
      if (time - room.lastActivity > roomTtlMs) {
        rooms.delete(roomId);
        codes.delete(room.joinCode);
      }
    }
  }

  function roomOf(roomId: string): InternalRoom {
    const room = rooms.get(roomId);
    if (!room) throw new RoomError(404, 'ROOM_NOT_FOUND', 'Room not found');
    if (now() - room.lastActivity > roomTtlMs) {
      rooms.delete(roomId);
      codes.delete(room.joinCode);
      throw new RoomError(410, 'ROOM_EXPIRED', 'This room has expired');
    }
    return room;
  }

  function auth(room: InternalRoom, seatId: number, token: string): RoomSeat {
    if (!Number.isInteger(seatId) || typeof token !== 'string' || token.length === 0) {
      throw new RoomError(403, 'FORBIDDEN', 'Seat capability is not valid');
    }
    const seat = room.seats.find((entry) => entry.id === seatId);
    if (!seat || seat.kind !== 'human' || seat.token !== token) {
      throw new RoomError(403, 'FORBIDDEN', 'Seat capability is not valid');
    }
    if (!seat.connected) {
      seat.connected = true;
      room.revision += 1;
    }
    enforceRateLimit(room, seatId);
    room.lastActivity = now();
    return seat;
  }

  function touch(room: InternalRoom): void {
    room.lastActivity = now();
    room.revision += 1;
  }

  function finishIfDone(room: InternalRoom): void {
    if (room.state?.phase === 'finished') room.phase = 'finished';
  }

  /** Experimental 7/10/12 rooms replace the one-click assassination. */
  function ensureFinale(room: InternalRoom): void {
    if (!room.experimental || room.finale || !room.state) return;
    if (room.state.phase !== 'assassination') return;
    const participants = finaleSeatIds(
      room.seats.map((seat) => seat.id),
      room.state.eliminatedSeats ?? []
    );
    if (participants.length === 0) return;
    room.finale = createFinale({
      matchId: room.state.matchId,
      seats: participants,
      startAt: now(),
    });
  }

  function applyFinaleResult(room: InternalRoom): void {
    if (!room.finale || !room.state) return;
    if (room.finale.status === 'active') return;
    if (room.state.phase === 'finished') return;
    const result = finaleResult(room.finale);
    if (!result) return;
    room.state = finishGame(room.state, result.winner, result.reason);
    room.phase = 'finished';
    room.lastActivity = now();
    room.revision += 1;
  }

  function settleFinale(room: InternalRoom): void {
    if (!room.finale || room.finale.status !== 'active') {
      applyFinaleResult(room);
      return;
    }
    const expired = expireFinale(room.finale, now());
    if (expired === room.finale) return;
    room.finale = expired;
    applyFinaleResult(room);
  }

  function resolveAttempt(room: InternalRoom): void {
    const finale = room.finale;
    if (!finale) return;
    if (finale.status === 'active') {
      if (!finale.attemptUsed) return;
      const target = room.players.find((player) => player.id === finale.attemptTarget);
      room.finale = resolveFinaleAttempt(
        finale,
        target?.role ?? 'loyal_servant',
        now()
      );
    }
    applyFinaleResult(room);
  }

  /** Advance at most one scripted AI arena action per due step. */
  function advanceFinaleAi(room: InternalRoom): void {
    let finale = room.finale;
    if (!finale || finale.status !== 'active') return;
    if (now() < finale.nextAiAt) return;
    const participants = finale.participants;
    const aiSeats = room.seats.filter(
      (entry) =>
        entry.kind === 'ai' &&
        participants.includes(entry.id) &&
        room.players.some((player) => player.id === entry.id)
    );
    if (aiSeats.length === 0) {
      room.finale = { ...finale, nextAiAt: Number.POSITIVE_INFINITY };
      return;
    }
    const seat = aiSeats[finale.aiSteps % aiSeats.length];
    const player = room.players.find((entry) => entry.id === seat.id);
    if (!player) return;
    const view = finaleViewFor(finale, seat.id, {
      now: now(),
      role: player.role,
      side: player.side,
    });
    const decision = chooseFinaleAiAction({
      view,
      role: player.role,
      side: player.side,
      persona: player.persona,
    });
    if (!decision) {
      room.finale = {
        ...finale,
        aiSteps: finale.aiSteps + 1,
        nextAiAt: now() + FINALE_AI_STEP_MS,
      };
      room.revision += 1;
      room.lastActivity = now();
      return;
    }
    try {
      finale = applyFinaleAction(
        finale,
        {
          seatId: seat.id,
          action: decision.action,
          now: now(),
          x: decision.x,
          y: decision.y,
          targetId: decision.targetId,
        },
        player.role,
        player.side
      );
    } catch {
      room.finale = {
        ...finale,
        aiSteps: finale.aiSteps + 1,
        nextAiAt: now() + FINALE_AI_STEP_MS,
      };
      room.revision += 1;
      room.lastActivity = now();
      return;
    }
    room.finale = { ...finale, aiSteps: finale.aiSteps + 1 };
    room.revision += 1;
    room.lastActivity = now();
    resolveAttempt(room);
    if (room.finale.status === 'active') {
      room.finale = { ...room.finale, nextAiAt: now() + FINALE_AI_STEP_MS };
    }
  }

  function configFor(room: InternalRoom): GameConfig {
    return {
      playerCount: room.playerCount,
      specialRoles: [...room.specialRoles],
      humanPlayerIndex: 0,
      useLakeOfAvalon,
      ...(room.roleComposition ? { roleComposition: room.roleComposition } : {}),
      ...(researchRules
        ? { variant: { casualty: casualtyRegime, victory: victoryRule } }
        : {}),
    };
  }

  function buildMatch(room: InternalRoom): void {
    room.generation += 1;
    room.actionResponses.clear();
    room.inFlight.clear();
    const players = assignRoles(configFor(room), random);
    const seats = [...room.seats].sort((a, b) => a.id - b.id);

    for (const seat of seats) {
      const player = players.find((entry) => entry.id === seat.id);
      if (!player) continue;
      player.name = seat.name;
      player.isAI = seat.kind === 'ai';
    }

    room.players = players;
    room.state = createInitialGameState(configFor(room), players, random);
    room.ballot = null;
    room.mission = null;
    room.expedition = null;
    room.expeditionResult = null;
    room.expeditionWitness = new Map();
    room.finale = null;
    room.injuredSeats = new Set();
    room.notes = {};
    for (const seat of room.seats) {
      seat.confirmed = seat.kind === 'ai';
    }
    room.phase = 'reveal';
  }

  function ensureExpeditionEligibility(room: InternalRoom): void {
    if (room.mode !== 'expedition' || !room.state || room.state.phase !== 'proposing') {
      return;
    }
    const required = MISSION_SIZES[room.playerCount]?.[room.state.round];
    if (!required) return;
    const fielding = resolveFielding({
      allSeats: room.seats.map((entry) => entry.id),
      injuredSeats: room.injuredSeats,
      eliminatedSeats: room.state.eliminatedSeats,
      requiredTeamSize: required,
      casualty: casualtyRegime,
    });
    room.injuredSeats = new Set(fielding.injuredSeats);
    if (!researchRules) return;
    if (fielding.unableToField) {
      room.state = finishGame(room.state, 'evil', 'unable_to_field');
      room.phase = 'finished';
    }
  }

  function startExpedition(room: InternalRoom): void {
    const state = room.state;
    if (!state || state.phase !== 'mission') {
      throw new RoomError(423, 'PHASE_LOCKED', 'Not in the mission phase');
    }
    const required = MISSION_SIZES[room.playerCount]?.[state.round];
    if (required) {
      const fielding = resolveFielding({
        allSeats: room.seats.map((entry) => entry.id),
        injuredSeats: room.injuredSeats,
        eliminatedSeats: state.eliminatedSeats,
        requiredTeamSize: required,
        casualty: casualtyRegime,
      });
      room.injuredSeats = new Set(fielding.injuredSeats);
    }
    const team = [...state.proposedTeam];
    if (team.some((seatId) => room.injuredSeats.has(seatId))) {
      throw new RoomError(409, 'TEAM_INJURED', 'Injured seats must miss this expedition');
    }
    const sideOf = (seatId: number): Side =>
      room.players.find((player) => player.id === seatId)?.side ?? 'good';
    room.expedition = createExpedition(state.matchId, state.round, team, sideOf, expeditionRules);
    room.expeditionWitness = new Map();
    // The previous result must not look like this expedition's outcome while
    // its return stage is still unresolved.
    room.expeditionResult = null;
    // Injuries remain visible while the seat sits this expedition out; they
    // expire when the expedition returns to council (finalizeExpedition).
  }

  function finalizeExpedition(room: InternalRoom): void {
    const expedition = room.expedition;
    if (
      !expedition ||
      !room.state ||
      expedition.status === 'active' ||
      !isExpeditionReturnResolved(expedition)
    ) {
      return;
    }
    const outcome = expeditionOutcome(expedition);
    room.expeditionWitness = new Map(
      expedition.team.map((seatId) => [
        seatId,
        expeditionWitnessFor(expedition, seatId),
      ])
    );
    room.expeditionResult = buildExpeditionResult(
      expedition,
      (seatId) => room.seats.find((entry) => entry.id === seatId)?.name ?? `座位 ${seatId + 1}`
    );
    const injured = outcome?.injuredSeatIds ?? [];
    const application = applyCasualtyRegime(casualtyRegime, room.injuredSeats, injured);
    room.injuredSeats = new Set(application.injuredSeats);
    let nextState = room.state;
    if (application.eliminatedSeats.length > 0) {
      nextState = eliminateSeats(nextState, application.eliminatedSeats);
    }
    room.state = resolveExpeditionMission(
      nextState,
      expedition,
      room.players,
      configFor(room)
    );
    room.expedition = null;
    room.phase = room.state.phase === 'finished' ? 'finished' : 'playing';
    ensureExpeditionEligibility(room);
    ensureFinale(room);
    finishIfDone(room);
  }

  async function advanceExpeditionAi(room: InternalRoom): Promise<void> {
    for (let guard = 0; guard < 600; guard += 1) {
      const expedition = room.expedition;
      if (!expedition) return;
      if (expedition.status !== 'active') {
        // AI seats use the same return transition a human command uses.
        const returningSeatId = expedition.team.find((seatId) => {
          const seat = room.seats.find((entry) => entry.id === seatId);
          return Boolean(
            seat?.kind === 'ai' && canReturnFromExpedition(expedition, seatId)
          );
        });
        if (returningSeatId === undefined) return;
        try {
          room.expedition = applyExpeditionReturn(expedition, {
            seatId: returningSeatId,
            actionId: `ai-return-${expedition.matchId}-${expedition.round}-${expedition.processedActionIds.length}-${returningSeatId}`,
          });
        } catch {
          return;
        }
        continue;
      }
      const aiSeatId = expedition.team.find((seatId) => {
        const seat = room.seats.find((entry) => entry.id === seatId);
        const participant = expedition.participants[seatId];
        return Boolean(
          seat?.kind === 'ai' && participant && participant.hp > 0 && participant.ap > 0
        );
      });
      if (aiSeatId === undefined) return;
      const player = room.players.find((entry) => entry.id === aiSeatId);
      const decision = chooseExpeditionAction(
        expedition,
        aiSeatId,
        undefined,
        player?.persona
      );
      try {
        room.expedition = applyExpeditionAction(expedition, {
          seatId: aiSeatId,
          actionId: `ai-exp-${expedition.matchId}-${expedition.processedActionIds.length}-${aiSeatId}`,
          ...decision,
        });
      } catch {
        // A blocked/invalid AI decision must never spin the server.
        return;
      }
    }
  }

  function expeditionAiTeam(room: InternalRoom, leaderId: number, required: number): number[] {
    const eliminated = new Set(room.state?.eliminatedSeats ?? []);
    const eligible = room.seats
      .map((entry) => entry.id)
      .filter((seatId) => !eliminated.has(seatId) && !room.injuredSeats.has(seatId));
    const ranked = aiProposeTeam(room.state!, leaderId, eligible.length);
    const team = ranked.filter((seatId) => eligible.includes(seatId)).slice(0, required);
    for (const seatId of eligible) {
      if (team.length >= required) break;
      if (!team.includes(seatId)) team.push(seatId);
    }
    return team;
  }

  async function aiSpeak(room: InternalRoom, seatId: number, action: 'propose' | 'vote' | 'mission' | 'assassinate'): Promise<LlmOutcome['data'] | null> {
    if (!room.state) return null;
    const snapshot = createPublicSnapshot(room.state, room.players);
    try {
      const outcome = await llm.requestSeat({
        seatId,
        action,
        state: room.state,
        players: room.players,
        snapshot,
      });
      if (outcome.data.chat) appendChat(room, seatId, outcome.data.chat);
      return outcome.data;
    } catch {
      return null;
    }
  }

  /**
   * Advance every AI obligation until the table needs a human decision.
   * AI acts only through the same engine transitions and legal action model
   * a human command uses.
   */
  async function advanceAi(room: InternalRoom): Promise<void> {
    for (let guard = 0; guard < 200; guard += 1) {
      if (room.phase !== 'playing' || !room.state) {
        finishIfDone(room);
        return;
      }
      const state = room.state;
      const players = room.players;

      if (state.phase === 'assassination' && room.experimental) {
        ensureFinale(room);
        settleFinale(room);
        if (room.finale?.status === 'active') advanceFinaleAi(room);
        else applyFinaleResult(room);
        return;
      }

      if (state.phase === 'proposing') {
        ensureExpeditionEligibility(room);
        if (room.phase !== 'playing' || !room.state) {
          finishIfDone(room);
          return;
        }
        const leader = players.find((entry) => entry.id === state.leaderIndex);
        if (!leader?.isAI) return;
        const required = MISSION_SIZES[room.playerCount]?.[state.round] ?? 2;
        await aiSpeak(room, leader.id, 'propose');
        const team =
          room.mode === 'expedition'
            ? expeditionAiTeam(room, leader.id, required)
            : aiProposeTeam(room.state, leader.id, required);
        room.state = proposeTeam(room.state, team, players, leader.id);
        continue;
      }

      if (state.phase === 'voting') {
        if (!room.ballot) {
          room.ballot = openBallot(state, players);
        }
        for (const player of players) {
          if (!player.isAI) continue;
          if ((state.eliminatedSeats ?? []).includes(player.id)) continue;
          if (Object.prototype.hasOwnProperty.call(room.ballot.submissions, String(player.id))) {
            continue;
          }
          await aiSpeak(room, player.id, 'vote');
          const approve = aiVote(room.state!, player, room.state!.proposedTeam, player.persona);
          try {
            room.ballot = castVote(room.ballot, player.id, approve);
          } catch {
            // A concurrent retry may already have submitted this AI vote.
          }
        }
        if (!ballotComplete(room.ballot)) return;
        room.state = closeBallot(room.ballot, room.state, configFor(room), players);
        room.ballot = null;
        finishIfDone(room);
        continue;
      }

      if (state.phase === 'mission') {
        if (room.expedition) {
          await advanceExpeditionAi(room);
          if (room.expedition && !isExpeditionReturnResolved(room.expedition)) return;
          finalizeExpedition(room);
          continue;
        }
        if (room.mode === 'expedition') {
          startExpedition(room);
          continue;
        }
        if (!room.mission) room.mission = openMissionRound(state, players);
        for (const player of players) {
          if (!player.isAI || !room.mission.team.includes(player.id)) continue;
          if ((state.eliminatedSeats ?? []).includes(player.id)) continue;
          if (Object.prototype.hasOwnProperty.call(room.mission.submissions, String(player.id))) {
            continue;
          }
          await aiSpeak(room, player.id, 'mission');
          const card = aiPlayCard(room.state!, player, player.persona);
          try {
            room.mission = playSecretCard(room.mission, player.id, card, players);
          } catch {
            // Idempotent retry.
          }
        }
        if (!missionRoundComplete(room.mission)) return;
        room.state = closeMissionRound(room.mission, room.state, configFor(room), players);
        room.mission = null;
        finishIfDone(room);
        continue;
      }

      if (state.phase === 'lake') {
        const holder = players.find((entry) => entry.id === state.lakeHolder);
        if (!holder?.isAI) return;
        const target = players.find(
          (entry) =>
            entry.id !== holder.id &&
            !state.lakeHistory.includes(entry.id) &&
            entry.id !== state.lakeHolder &&
            !(state.eliminatedSeats ?? []).includes(entry.id)
        );
        if (!target) return;
        room.state = inspectPlayer(room.state, target.id, players, holder.id).newState;
        finishIfDone(room);
        continue;
      }

      if (state.phase === 'assassination') {
        const assassin = players.find(
          (entry) =>
            entry.role === 'assassin' && !(state.eliminatedSeats ?? []).includes(entry.id)
        );
        if (!assassin) {
          room.state = finishGame(room.state, 'good', 'assassin_dead');
          finishIfDone(room);
          continue;
        }
        if (legalAssassinationTargets(room.state, players).length === 0) {
          room.state = finishGame(room.state, 'good', 'no_assassination_target');
          finishIfDone(room);
          continue;
        }
        if (!assassin.isAI) return;
        await aiSpeak(room, assassin.id, 'assassinate');
        const target = aiAssassinate(room.state, assassin, players, assassin.persona);
        room.state = resolveAssassination(room.state, target, players, assassin.id);
        finishIfDone(room);
        continue;
      }

      finishIfDone(room);
      return;
    }
  }

  function publicRoomSnapshot(room: InternalRoom, seatId: number): RoomSnapshot {
    return buildSnapshot(room, seatId, now());
  }

  async function executeAction(room: InternalRoom, seat: RoomSeat, input: ActionInput): Promise<RoomSnapshot> {
    if (!room.state) throw new RoomError(423, 'PHASE_LOCKED', 'The match has not started');
    settleFinale(room);
    const rawPayload = input.payload;
    const payload: Record<string, unknown> =
      rawPayload !== null && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};
    const type = typeof input.type === 'string' ? input.type : '';

    if (
      (room.state.eliminatedSeats ?? []).includes(seat.id) &&
      [
        'propose',
        'vote',
        'mission',
        'lake',
        'assassinate',
        'claim',
        'chat',
        'finale-move',
        'finale-protect',
        'finale-attempt',
      ].includes(type)
    ) {
      throw new RoomError(403, 'ACTOR_MISMATCH', 'Eliminated seats may only spectate');
    }

    try {
      switch (type) {
        case 'confirm-role':
        case 'confirmRole': {
          if (room.phase !== 'reveal') {
            throw new RoomError(423, 'PHASE_LOCKED', 'Roles are not awaiting confirmation');
          }
          if (seat.kind !== 'human') {
            throw new RoomError(403, 'ACTOR_MISMATCH', 'Only a human seat confirms a role');
          }
          seat.confirmed = true;
          const humans = room.seats.filter((entry) => entry.kind === 'human');
          if (humans.every((entry) => entry.confirmed)) {
            room.phase = 'playing';
            await advanceAi(room);
          }
          break;
        }

        case 'propose': {
          if (room.phase !== 'playing' || room.state.phase !== 'proposing') {
            throw new RoomError(423, 'PHASE_LOCKED', 'Not in the proposal phase');
          }
          if (room.state.leaderIndex !== seat.id) {
            throw new RoomError(403, 'ACTOR_MISMATCH', 'Only the leader proposes a team');
          }
          const team = payload.team;
          if (!Array.isArray(team)) {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'A team array is required');
          }
          if (
            room.mode === 'expedition' &&
            (team as unknown[]).some(
              (seatId) => typeof seatId === 'number' && room.injuredSeats.has(seatId)
            )
          ) {
            throw new RoomError(409, 'TEAM_INJURED', 'Injured seats must miss this expedition');
          }
          room.state = proposeTeam(room.state, team as number[], room.players, seat.id);
          await advanceAi(room);
          break;
        }

        case 'vote': {
          if (room.phase !== 'playing' || room.state.phase !== 'voting' || !room.ballot) {
            throw new RoomError(423, 'PHASE_LOCKED', 'Not in the voting phase');
          }
          const approve = payload.approve;
          if (typeof approve !== 'boolean') {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'An approve boolean is required');
          }
          if (Object.prototype.hasOwnProperty.call(room.ballot.submissions, String(seat.id))) {
            throw new RoomError(409, 'ALREADY_ACTED', 'This seat already voted');
          }
          room.ballot = castVote(room.ballot, seat.id, approve);
          await advanceAi(room);
          break;
        }

        case 'mission': {
          if (room.expedition) {
            throw new RoomError(423, 'PHASE_LOCKED', 'The expedition is in progress');
          }
          if (room.phase !== 'playing' || room.state.phase !== 'mission' || !room.mission) {
            throw new RoomError(423, 'PHASE_LOCKED', 'Not in the mission phase');
          }
          const card = payload.card;
          if (card !== 'success' && card !== 'fail') {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'A mission card is required');
          }
          if (!room.mission.team.includes(seat.id)) {
            throw new RoomError(403, 'ACTOR_MISMATCH', 'Only a mission member plays a card');
          }
          if (Object.prototype.hasOwnProperty.call(room.mission.submissions, String(seat.id))) {
            throw new RoomError(409, 'ALREADY_ACTED', 'This seat already played a card');
          }
          room.mission = playSecretCard(room.mission, seat.id, card, room.players);
          await advanceAi(room);
          break;
        }

        case 'expedition': {
          if (
            room.phase !== 'playing' ||
            room.state.phase !== 'mission' ||
            !room.expedition
          ) {
            throw new RoomError(423, 'PHASE_LOCKED', 'No expedition is active');
          }
          const expedition = room.expedition;
          const action = payload.action;
          if (expedition.status !== 'active') {
            if (action !== 'return') {
              throw new RoomError(423, 'PHASE_LOCKED', 'The expedition has ended');
            }
            try {
              room.expedition = applyExpeditionReturn(expedition, {
                seatId: seat.id,
                actionId: input.actionId,
              });
            } catch (error) {
              throw asExpeditionRoomError(error);
            }
            await advanceAi(room);
            break;
          }
          if (!expedition.team.includes(seat.id)) {
            throw new RoomError(403, 'ACTOR_MISMATCH', 'Only the expedition team acts on the map');
          }
          if (action === 'return') {
            throw new RoomError(423, 'PHASE_LOCKED', 'The expedition has not ended yet');
          }
          if (
            action !== 'move' &&
            action !== 'attack' &&
            action !== 'interact' &&
            action !== 'wait'
          ) {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'An expedition action is required');
          }
          let target: 'guardian' | number | undefined;
          if (payload.target === 'guardian') target = 'guardian';
          else if (
            typeof payload.target === 'number' &&
            Number.isInteger(payload.target)
          ) {
            target = payload.target;
          } else if (
            typeof payload.target === 'string' &&
            /^\d+$/.test(payload.target)
          ) {
            target = Number(payload.target);
          }
          try {
            room.expedition = applyExpeditionAction(expedition, {
              seatId: seat.id,
              actionId: input.actionId,
              action,
              x: typeof payload.x === 'number' ? payload.x : undefined,
              y: typeof payload.y === 'number' ? payload.y : undefined,
              target,
              sabotage: payload.sabotage === true,
            });
          } catch (error) {
            throw asExpeditionRoomError(error);
          }
          await advanceAi(room);
          break;
        }

        case 'lake': {
          if (room.phase !== 'playing' || room.state.phase !== 'lake') {
            throw new RoomError(423, 'PHASE_LOCKED', 'Not in the Lake phase');
          }
          if (room.state.lakeHolder !== seat.id) {
            throw new RoomError(403, 'ACTOR_MISMATCH', 'Only the Lake holder inspects');
          }
          const targetId = payload.targetId;
          if (!Number.isInteger(targetId)) {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'A target seat is required');
          }
          room.state = inspectPlayer(room.state, targetId as number, room.players, seat.id).newState;
          await advanceAi(room);
          break;
        }

        case 'assassinate': {
          if (room.phase !== 'playing' || room.state.phase !== 'assassination') {
            throw new RoomError(423, 'PHASE_LOCKED', 'Not in the assassination phase');
          }
          if (room.experimental) {
            throw new RoomError(423, 'PHASE_LOCKED', 'This room resolves the finale in the arena');
          }
          const assassin = room.players.find((entry) => entry.role === 'assassin');
          if (!assassin || assassin.id !== seat.id) {
            throw new RoomError(403, 'ACTOR_MISMATCH', 'Only the Assassin selects a target');
          }
          const targetId = payload.targetId;
          if (!Number.isInteger(targetId)) {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'A target seat is required');
          }
          room.state = resolveAssassination(room.state, targetId as number, room.players, seat.id);
          finishIfDone(room);
          break;
        }

        case 'finale-move':
        case 'finale-protect':
        case 'finale-attempt': {
          if (room.phase !== 'playing' || !room.finale) {
            throw new RoomError(423, 'PHASE_LOCKED', 'No finale is running');
          }
          if (room.finale.status !== 'active') {
            if (type === 'finale-attempt' && room.finale.attemptUsed) {
              throw new RoomError(
                409,
                'FINALE_ATTEMPT_CONSUMED',
                'The single attempt was already used'
              );
            }
            throw new RoomError(423, 'PHASE_LOCKED', 'The finale is no longer awaiting actions');
          }
          const player = room.players.find((entry) => entry.id === seat.id);
          if (!player) {
            throw new RoomError(403, 'FINALE_ACTOR', 'That seat is not in the finale');
          }
          const action = type.slice('finale-'.length) as 'move' | 'protect' | 'attempt';
          try {
            room.finale = applyFinaleAction(
              room.finale,
              {
                seatId: seat.id,
                action,
                now: now(),
                x: typeof payload.x === 'number' ? payload.x : undefined,
                y: typeof payload.y === 'number' ? payload.y : undefined,
                targetId:
                  typeof payload.targetId === 'number' ? payload.targetId : undefined,
              },
              player.role,
              player.side
            );
          } catch (error) {
            throw asFinaleRoomError(error);
          }
          resolveAttempt(room);
          break;
        }

        case 'claim': {
          if (room.phase !== 'playing') {
            throw new RoomError(423, 'PHASE_LOCKED', 'Claims are only public while playing');
          }
          const kind = payload.kind;
          const targetId = payload.targetId;
          if ((kind !== 'accuse' && kind !== 'defend') || !Number.isInteger(targetId)) {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'A claim kind and target are required');
          }
          room.state = recordPublicClaim(
            room.state,
            { kind, actorId: seat.id, targetId: targetId as number },
            room.players
          );
          break;
        }

        case 'chat': {
          if (room.phase !== 'playing') {
            throw new RoomError(423, 'PHASE_LOCKED', 'Chat is only open while playing');
          }
          const text = payload.text;
          if (typeof text !== 'string' || text.trim().length === 0) {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'Chat text is required');
          }
          if (text.length > MAX_CHAT_LENGTH) {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'Chat text is too long');
          }
          appendChat(room, seat.id, text.trim());
          break;
        }

        case 'note': {
          if (typeof payload.text !== 'string') {
            throw new RoomError(400, 'INVALID_PAYLOAD', 'Note text is required');
          }
          room.notes[seat.id] = payload.text.slice(0, 500);
          break;
        }

        default:
          throw new RoomError(400, 'UNKNOWN_ACTION', 'Unknown action type');
      }
    } catch (error) {
      throw asRoomError(error);
    }

    finishIfDone(room);
    touch(room);
    return publicRoomSnapshot(room, seat.id);
  }

  const store: RoomStore = {
    async createRoom(input) {
      purgeExpired();
      if (rooms.size >= maxRooms) {
        throw new RoomError(409, 'ROOM_LIMIT', 'The local server has reached its room limit');
      }
      const name = requireName(input?.name);
      const mode = input?.mode ?? 'classic';
      if (mode !== 'classic' && mode !== 'expedition') {
        throw new RoomError(400, 'INVALID_MODE', 'Classic and expedition modes are supported');
      }
      const requestedSeats = input?.seats ?? undefined;
      const playerCount = requestedSeats ?? defaultPlayerCount;
      if (
        !Number.isInteger(playerCount) ||
        playerCount < 5 ||
        playerCount > 12 ||
        playerCount === 11
      ) {
        throw new RoomError(400, 'INVALID_SEATS', 'Seat count must be 5-10 or 12');
      }
      const explicitScale = requestedSeats !== undefined;
      const experimental =
        mode === 'expedition' &&
        explicitScale &&
        EXPERIMENTAL_SEATS.includes(playerCount);
      const roleComposition = experimental
        ? EXPERIMENTAL_COMPOSITION[playerCount]
        : explicitScale
          ? null
          : (variant?.roleComposition ?? null);
      const specialRoles: Role[] = experimental
        ? [...EXPERIMENTAL_SPECIAL_ROLES[playerCount]]
        : ['merlin', 'assassin'];
      const roomVariant: RoomVariant = experimental ? 'experimental' : mode;
      const taken = new Set(codes.keys());
      const joinCode = newJoinCode(taken);
      const roomId = globalThis.crypto.randomUUID();
      const token = newToken();
      const room: InternalRoom = {
        id: roomId,
        joinCode,
        mode,
        playerCount,
        experimental,
        variant: roomVariant,
        roleComposition,
        specialRoles,
        revision: 1,
        phase: 'lobby',
        hostSeat: 0,
        seats: [
          {
            id: 0,
            name,
            kind: 'human',
            ready: false,
            connected: true,
            confirmed: false,
            token,
          },
        ],
        players: [],
        state: null,
        ballot: null,
        mission: null,
        expedition: null,
        expeditionResult: null,
        expeditionWitness: new Map(),
        finale: null,
        injuredSeats: new Set(),
        notes: {},
        lastActivity: now(),
        actionResponses: new Map(),
        inFlight: new Map(),
        generation: 0,
      };
      rooms.set(roomId, room);
      codes.set(joinCode, roomId);
      return { ...buildSnapshot(room, 0, now()), seatId: 0, token };
    },

    async joinRoom(joinCodeInput, input) {
      const joinCode = String(joinCodeInput ?? '').toUpperCase();
      const roomId = codes.get(joinCode);
      if (!roomId) throw new RoomError(404, 'ROOM_NOT_FOUND', 'Join code not found');
      const room = roomOf(roomId);
      if (room.phase !== 'lobby') {
        throw new RoomError(409, 'ROOM_STARTED', 'This room has already started');
      }
      if (room.seats.length >= room.playerCount) {
        throw new RoomError(409, 'ROOM_FULL', 'This room has no free seat');
      }
      const name = requireName(input?.name);
      if (
        room.seats.some(
          (seat) => seat.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase()
        )
      ) {
        throw new RoomError(409, 'DUPLICATE_NAME', 'That display name is already seated');
      }
      let seatId = 0;
      while (room.seats.some((seat) => seat.id === seatId)) seatId += 1;
      const token = newToken();
      room.seats.push({
        id: seatId,
        name,
        kind: 'human',
        ready: false,
        connected: true,
        confirmed: false,
        token,
      });
      room.seats.sort((a, b) => a.id - b.id);
      touch(room);
      return { ...buildSnapshot(room, seatId, now()), seatId, token };
    },

    async getSnapshot(roomId, seatId, token) {
      const room = roomOf(roomId);
      auth(room, seatId, token);
      settleFinale(room);
      advanceFinaleAi(room);
      return buildSnapshot(room, seatId, now());
    },

    async setReady(roomId, seatId, token, ready) {
      const room = roomOf(roomId);
      const seat = auth(room, seatId, token);
      if (room.phase !== 'lobby') {
        throw new RoomError(409, 'ROOM_STARTED', 'Readiness is closed after the start');
      }
      const next = typeof ready === 'boolean' ? ready : true;
      if (seat.ready !== next) {
        seat.ready = next;
        touch(room);
      }
      return buildSnapshot(room, seatId, now());
    },

    async startRoom(roomId, seatId, token) {
      const room = roomOf(roomId);
      auth(room, seatId, token);
      if (room.phase !== 'lobby') {
        throw new RoomError(409, 'ROOM_STARTED', 'This room already started');
      }
      if (room.hostSeat !== seatId) {
        throw new RoomError(403, 'ACTOR_MISMATCH', 'Only the host can start');
      }
      const humans = room.seats.filter((entry) => entry.kind === 'human');
      if (humans.length < 2) {
        throw new RoomError(409, 'NOT_ENOUGH_HUMANS', 'At least two human seats are required');
      }
      if (!humans.every((entry) => entry.ready)) {
        throw new RoomError(409, 'NOT_READY', 'Every human seat must be ready');
      }
      const used = new Set(humans.map((entry) => entry.id));
      for (let id = 0; id < room.playerCount; id += 1) {
        if (!used.has(id)) {
          room.seats.push({
            id,
            name: `AI-${id + 1}`,
            kind: 'ai',
            ready: true,
            connected: true,
            confirmed: true,
          });
        }
      }
      room.seats.sort((a, b) => a.id - b.id);
      buildMatch(room);
      if (options.testInjuredSeats) {
        room.injuredSeats = new Set(options.testInjuredSeats);
      }
      touch(room);
      await advanceAi(room);
      return buildSnapshot(room, seatId, now());
    },

    async act(roomId, input) {
      const room = roomOf(roomId);
      const seat = auth(room, input.seat, input.token);
      if (typeof input.actionId !== 'string' || input.actionId.length === 0) {
        throw new RoomError(400, 'INVALID_ACTION_ID', 'An action id is required');
      }
      const completed = room.actionResponses.get(input.actionId);
      if (completed) {
        if (completed.seatId !== input.seat) {
          throw new RoomError(409, 'ACTION_ID_CONFLICT', 'That action id belongs to another seat');
        }
        if (input.type.startsWith('finale-')) {
          throw new RoomError(409, 'FINALE_DUPLICATE', 'That finale action was already submitted');
        }
        return completed.snapshot;
      }
      const inFlight = room.inFlight.get(input.actionId);
      if (inFlight) {
        if (inFlight.seatId !== input.seat) {
          throw new RoomError(409, 'ACTION_ID_CONFLICT', 'That action id belongs to another seat');
        }
        if (input.type.startsWith('finale-')) {
          throw new RoomError(409, 'FINALE_DUPLICATE', 'That finale action was already submitted');
        }
        return inFlight.promise;
      }
      // Reveal confirmation is seat-local and idempotent: another seat may
      // confirm while this seat still holds the pre-reveal revision.
      const revisionFree =
        input.type === 'note' || input.type === 'confirm-role' || input.type === 'confirmRole';
      if (!revisionFree && typeof input.expectedRevision !== 'number') {
        throw new RoomError(
          409,
          'STALE_REVISION',
          'An expected revision is required; refresh your snapshot'
        );
      }
      if (
        !revisionFree &&
        typeof input.expectedRevision === 'number' &&
        input.expectedRevision !== room.revision
      ) {
        throw new RoomError(409, 'STALE_REVISION', 'The room moved on; refresh your snapshot');
      }

      settleFinale(room);
      advanceFinaleAi(room);

      // settleFinale/advanceFinaleAi may have moved the authoritative clock or
      // applied a scripted AI step after the caller sampled its revision. Never
      // execute a stale command against the resulting state.
      if (
        !revisionFree &&
        typeof input.expectedRevision === 'number' &&
        input.expectedRevision !== room.revision
      ) {
        throw new RoomError(409, 'STALE_REVISION', 'The room moved on; refresh your snapshot');
      }

      const generation = room.generation;
      let resolveRun: (value: RoomSnapshot) => void = () => undefined;
      let rejectRun: (reason: unknown) => void = () => undefined;
      const promise = new Promise<RoomSnapshot>((resolve, reject) => {
        resolveRun = resolve;
        rejectRun = reject;
      });
      room.inFlight.set(input.actionId, { seatId: input.seat, promise });

      void (async () => {
        try {
          const snapshot = await executeAction(room, seat, input);
          if (room.generation === generation) {
            room.actionResponses.set(input.actionId, { seatId: input.seat, snapshot });
            if (room.actionResponses.size > MAX_ACTION_HISTORY) {
              const oldest = room.actionResponses.keys().next().value;
              if (oldest !== undefined) room.actionResponses.delete(oldest);
            }
          }
          resolveRun(snapshot);
        } catch (error) {
          rejectRun(error);
        } finally {
          room.inFlight.delete(input.actionId);
        }
      })();

      return promise;
    },

    async replay(roomId, seatId, token) {
      const room = roomOf(roomId);
      auth(room, seatId, token);
      if (room.phase !== 'finished') {
        throw new RoomError(409, 'ROOM_NOT_FINISHED', 'A replay needs a finished match');
      }
      if (room.hostSeat !== seatId) {
        throw new RoomError(403, 'ACTOR_MISMATCH', 'Only the host can replay');
      }
      buildMatch(room);
      room.revision += 1;
      room.lastActivity = now();
      await advanceAi(room);
      return buildSnapshot(room, seatId, now());
    },

    async leave(roomId, seatId, token) {
      const room = roomOf(roomId);
      const seat = auth(room, seatId, token);
      if (seat.connected) {
        seat.connected = false;
        if (room.hostSeat === seatId) {
          const nextHost = room.seats
            .filter((entry) => entry.kind === 'human' && entry.connected)
            .sort((a, b) => a.id - b.id)[0];
          if (nextHost) room.hostSeat = nextHost.id;
        }
        touch(room);
      }
      return { ok: true };
    },

    roomCount() {
      purgeExpired();
      return rooms.size;
    },
  };

  return store;
}
