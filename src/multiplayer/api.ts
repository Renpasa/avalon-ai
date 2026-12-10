export type RoomPhase = 'lobby' | 'reveal' | 'playing' | 'finished';
export type RoomMode = 'classic' | 'expedition';
export type RoomVariant = 'classic' | 'expedition' | 'experimental';
export type Side = 'good' | 'evil';
export type Role =
  | 'merlin'
  | 'percival'
  | 'loyal_servant'
  | 'assassin'
  | 'morgana'
  | 'mordred'
  | 'oberon'
  | 'minion';

export interface PublicSeat {
  id: number;
  name: string;
  kind: 'human' | 'ai';
  ready: boolean;
  connected: boolean;
  confirmed: boolean;
}

export interface VisiblePlayer {
  id: number;
  name: string;
  label: string;
}

export interface PrivateFact {
  kind: 'lake';
  targetId: number;
  allegiance: Side;
  round: number;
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
  expeditionWitness?: ExpeditionEventView[];
  allRoles?: RoleRevealEntry[];
}

export interface PermittedActions {
  canPropose: boolean;
  canVote: boolean;
  canPlayMission: boolean;
  /** Only present for expedition rooms. */
  canExpedition?: boolean;
  canLake: boolean;
  canAssassinate: boolean;
  canConfirmRole: boolean;
  canClaim: boolean;
  canChat: boolean;
  canReplay: boolean;
  canStart: boolean;
  canFinaleMove: boolean;
  canFinaleProtect: boolean;
  canFinaleAttempt: boolean;
  requiredTeamSize: number | null;
  humanSeats: number;
  waitingFor: string[];
}

/** Which commands a seat may still submit on a fresh snapshot. */
export function isActionPermitted(
  actions: PermittedActions | null | undefined,
  type: string
): boolean {
  switch (type) {
    case 'confirm-role':
    case 'confirmRole':
      return Boolean(actions?.canConfirmRole);
    case 'propose':
      return Boolean(actions?.canPropose);
    case 'vote':
      return Boolean(actions?.canVote);
    case 'mission':
      return Boolean(actions?.canPlayMission);
    case 'expedition':
      return Boolean(actions?.canExpedition);
    case 'lake':
      return Boolean(actions?.canLake);
    case 'assassinate':
      return Boolean(actions?.canAssassinate);
    case 'claim':
      return Boolean(actions?.canClaim);
    case 'chat':
      return Boolean(actions?.canChat);
    case 'finale-move':
      return Boolean(actions?.canFinaleMove);
    case 'finale-protect':
      return Boolean(actions?.canFinaleProtect);
    case 'finale-attempt':
      return Boolean(actions?.canFinaleAttempt);
    default:
      return false;
  }
}

export interface PublicClaim {
  id: string;
  round: number;
  actorId: number;
  kind: 'accuse' | 'defend';
  targetId: number;
  text: string;
}

export interface ExpeditionParticipantView {
  seatId: number;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  ap: number;
  maxAp: number;
  down: boolean;
  cooldown: number;
}

export interface ExpeditionEventView {
  turn: number;
  kind:
    | 'spawn'
    | 'move'
    | 'attack'
    | 'interact'
    | 'wait'
    | 'guardian'
    | 'down'
    | 'turn'
    | 'end';
  seatId?: number;
  target?: 'guardian' | number;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  damage?: number;
  note?: string;
  outcome?: 'success' | 'fail';
  reason?: string;
  clarity?: 'clear' | 'ambiguous';
}

export interface ExpeditionView {
  active: boolean;
  turn: number;
  maxTurns: number;
  team: number[];
  grid: { width: number; height: number };
  objective: { x: number; y: number };
  ambush: boolean;
  guardian: { x: number; y: number; hp: number; maxHp: number };
  participants: ExpeditionParticipantView[];
  events: ExpeditionEventView[];
  returning: boolean;
  self: ExpeditionParticipantView & { canAct: boolean; canReturn: boolean };
  legalMoves: { x: number; y: number }[];
  canAttackGuardian: boolean;
  canAttackTeammate: boolean;
  adjacentTeammateIds: number[];
  attackableTeammateIds: number[];
  hostileSeatIds: number[];
  canInteractObjective: boolean;
  canInteractGuardian: boolean;
  canWait: boolean;
}

export interface ExpeditionResult {
  outcome: 'success' | 'fail';
  turnCount: number;
  round: number;
  team: number[];
  injuredSeatIds: number[];
  injuredNames: string[];
  returnedSeatIds: number[];
  returnedNames: string[];
  absentSeatIds: number[];
  absentNames: string[];
  note: string;
}

export interface FinaleSeatView {
  seatId: number;
  x: number;
  y: number;
}

export interface FinaleEventView {
  at: number;
  kind: 'start' | 'move' | 'attempt' | 'end';
  seatId?: number;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  reason?: string;
}

export interface FinaleSelfView {
  seatId: number;
  x: number;
  y: number;
  protected: boolean;
  hasProtected: boolean;
  legalMoves: { x: number; y: number }[];
  protectTargets: number[];
  attemptTargets: number[];
}

export interface FinaleView {
  active: boolean;
  status: 'active' | 'good' | 'evil';
  durationMs: number;
  remainingMs: number;
  grid: { width: number; height: number };
  obstacles: { x: number; y: number }[];
  seats: FinaleSeatView[];
  attemptMade: boolean;
  events: FinaleEventView[];
  result: { winner: Side; reason: string } | null;
  self: FinaleSelfView | null;
}

export interface GameEvent {
  type: 'propose' | 'vote' | 'mission' | 'lake';
  round: number;
  leaderId?: number;
  team?: number[];
  proposedTeam?: number[];
  votes?: Record<string, boolean>;
  fails?: number;
  successes?: number;
  holderId?: number;
  targetId?: number;
}

export interface PublicGame {
  phase?: string;
  round?: number;
  leaderIndex?: number;
  rejectCount?: number;
  goodWins?: number;
  evilWins?: number;
  proposedTeam?: number[];
  lakeHolder?: number | null;
  lakeHistory?: number[];
  missionResults?: string[];
  winner?: Side | null;
  endReason?: string | null;
  history?: GameEvent[];
  chat?: { senderId: number | 'system'; text: string }[];
  publicClaims?: PublicClaim[];
  players?: { id: number; name: string; isAI: boolean }[];
  expedition?: { active: boolean; team: number[] };
  expeditionResult?: ExpeditionResult;
  injuredSeatIds?: number[];
  seats: PublicSeat[];
  pending: { ballots: number; missions: number };
}

export interface RoomSnapshot {
  roomId: string;
  revision: number;
  phase: RoomPhase;
  joinCode: string;
  hostSeat: number;
  mode: RoomMode;
  playerCount: number;
  variant: RoomVariant;
  variantLabel: string;
  composition: { good: number; evil: number };
  missionSizes: number[];
  matchId: string | null;
  seats: PublicSeat[];
  public: PublicGame;
  private: PrivateView;
  permittedActions: PermittedActions;
  expedition?: ExpeditionView;
  finale?: FinaleView;
}

export interface JoinResult extends RoomSnapshot {
  seatId: number;
  token: string;
}

export interface Session {
  roomId: string;
  seatId: number;
  token: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const BASE_URL = import.meta.env.VITE_ROOM_SERVER ?? 'http://127.0.0.1:3101';

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const payload = body as { error?: { code?: unknown; message?: unknown } } | null;
    const code = typeof payload?.error?.code === 'string' ? payload.error.code : 'HTTP_ERROR';
    const message =
      typeof payload?.error?.message === 'string'
        ? payload.error.message
        : `Request failed with status ${response.status}`;
    throw new ApiError(response.status, code, message);
  }
  return body as T;
}

export async function createRoom(
  name: string,
  mode: RoomMode = 'classic',
  seats = 5
): Promise<JoinResult> {
  return request<JoinResult>('/api/rooms', {
    method: 'POST',
    body: JSON.stringify({ name, mode, seats }),
  });
}

export async function joinRoom(joinCode: string, name: string): Promise<JoinResult> {
  return request<JoinResult>(
    `/api/rooms/${encodeURIComponent(joinCode.trim().toUpperCase())}/join`,
    {
      method: 'POST',
      body: JSON.stringify({ name }),
    }
  );
}

export async function getSnapshot(
  roomId: string,
  seatId: number,
  token: string
): Promise<RoomSnapshot> {
  return request<RoomSnapshot>(
    `/api/rooms/${encodeURIComponent(roomId)}/snapshot?seat=${seatId}&token=${encodeURIComponent(token)}`
  );
}

export async function setReady(
  session: Session,
  ready: boolean
): Promise<RoomSnapshot> {
  return request<RoomSnapshot>(`/api/rooms/${encodeURIComponent(session.roomId)}/ready`, {
    method: 'POST',
    body: JSON.stringify({ seat: session.seatId, token: session.token, ready }),
  });
}

export async function startRoom(session: Session): Promise<RoomSnapshot> {
  return request<RoomSnapshot>(`/api/rooms/${encodeURIComponent(session.roomId)}/start`, {
    method: 'POST',
    body: JSON.stringify({ seat: session.seatId, token: session.token }),
  });
}

export async function sendAction(
  session: Session,
  expectedRevision: number,
  actionId: string,
  type: string,
  payload: Record<string, unknown>
): Promise<RoomSnapshot> {
  return request<RoomSnapshot>(`/api/rooms/${encodeURIComponent(session.roomId)}/action`, {
    method: 'POST',
    body: JSON.stringify({
      seat: session.seatId,
      token: session.token,
      expectedRevision,
      actionId,
      type,
      payload,
    }),
  });
}

export async function replayRoom(session: Session): Promise<RoomSnapshot> {
  return request<RoomSnapshot>(`/api/rooms/${encodeURIComponent(session.roomId)}/replay`, {
    method: 'POST',
    body: JSON.stringify({ seat: session.seatId, token: session.token }),
  });
}

export async function leaveRoom(session: Session): Promise<{ ok: true }> {
  return request<{ ok: true }>(`/api/rooms/${encodeURIComponent(session.roomId)}/leave`, {
    method: 'POST',
    body: JSON.stringify({ seat: session.seatId, token: session.token }),
  });
}

export const SESSION_KEY = 'avalon.sprint03.room';

export function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.roomId !== 'string' ||
      typeof record.token !== 'string' ||
      typeof record.seatId !== 'number'
    ) {
      return null;
    }
    return { roomId: record.roomId, seatId: record.seatId, token: record.token };
  } catch {
    return null;
  }
}

export function saveSession(session: Session): void {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  sessionStorage.removeItem(SESSION_KEY);
}
