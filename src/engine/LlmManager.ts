import type { Player } from '../types/avalon';
import type {
  GameState,
  LlmAction,
  LlmMode,
  LlmReceipt,
  PublicSnapshot,
  SeatContext,
} from '../types/game';
import { MISSION_SIZES } from '../types/game';
import { aiAssassinate, aiPlayCard, aiProposeTeam, aiVote } from './ai';
import { createSeatContext } from './context';
import { buildSeatPrompt, parseRobustJson, type LLMResponse, type LlmRequestPayload } from './llm';
import { GoogleTransport, LIVE_MODEL, type LlmTransport } from './transport';

export interface SeatRequest {
  seatId: number;
  action: LlmAction;
  state: GameState;
  players: Player[];
  config?: { playerCount: number };
  /** Frozen snapshot all simultaneous seats must share. */
  snapshot?: PublicSnapshot;
}

export interface LlmOutcome {
  data: LLMResponse;
  receipt: LlmReceipt;
}

export interface LlmManagerOptions {
  transport?: LlmTransport;
  mode?: LlmMode | (() => LlmMode);
  model?: string;
  mockDelayMs?: number;
  liveCooldownMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One seat per request. There is deliberately no batch/multi-seat path: each
 * provider call carries exactly one seat's authorized context.
 */
export class LlmManager {
  private readonly transport?: LlmTransport;
  private readonly fixedMode?: LlmMode;
  private readonly modeResolver?: () => LlmMode;
  private readonly model: string;
  private readonly mockDelayMs: number;
  private readonly liveCooldownMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private chain: Promise<void> = Promise.resolve();

  lastReceipt: LlmReceipt | null = null;

  constructor(options: LlmManagerOptions = {}) {
    this.transport = options.transport;
    if (typeof options.mode === 'function') {
      this.modeResolver = options.mode;
    } else {
      this.fixedMode = options.mode;
    }
    this.model = options.model ?? LIVE_MODEL;
    this.mockDelayMs = options.mockDelayMs ?? 200;
    this.liveCooldownMs = options.liveCooldownMs ?? 3000;
    this.sleep = options.sleep ?? defaultSleep;
  }

  get mode(): LlmMode {
    if (this.modeResolver) return this.modeResolver();
    if (this.fixedMode) return this.fixedMode;
    const mock =
      typeof sessionStorage !== 'undefined' &&
      sessionStorage.getItem('USE_MOCK_LLM') === 'true';
    return mock ? 'mock' : 'live';
  }

  get useMock(): boolean {
    return this.mode === 'mock';
  }

  get modelId(): string {
    return this.model;
  }

  requestSeat(request: SeatRequest): Promise<LlmOutcome> {
    const run = this.chain.then(
      () => this.execute(request),
      () => this.execute(request)
    );
    const cooldown = this.mode === 'live' ? this.liveCooldownMs : 0;
    this.chain = run.then(
      async () => {
        if (cooldown > 0) await this.sleep(cooldown);
      },
      async () => {
        if (cooldown > 0) await this.sleep(cooldown);
      }
    );
    return run;
  }

  private async execute(request: SeatRequest): Promise<LlmOutcome> {
    const context = createSeatContext(
      request.seatId,
      request.state,
      request.players,
      request.snapshot
    );
    const prompt = buildSeatPrompt(context, request.action);
    const mode = this.mode;

    if (mode === 'mock') {
      await this.sleep(this.mockDelayMs);
      const data = this.mockResponse(context, request);
      const receipt: LlmReceipt = {
        mode: 'mock',
        model: 'mock:deterministic',
        seatId: request.seatId,
        action: request.action,
        transport: 'in-process',
      };
      this.lastReceipt = receipt;
      return { data, receipt };
    }

    const apiKey =
      typeof sessionStorage !== 'undefined'
        ? sessionStorage.getItem('avalon_gemini_api_key')
        : null;
    const transport = this.transport ?? (apiKey ? new GoogleTransport(apiKey, this.model) : null);
    if (!transport) throw new Error('API Key missing');

    const model = transport.name === 'spy' ? 'spy:deterministic' : this.model;
    const payload: LlmRequestPayload = {
      seatId: request.seatId,
      action: request.action,
      model,
      prompt,
      route: 'live',
    };

    const text = await transport.generate(payload);
    const data = parseRobustJson<LLMResponse>(text);
    const receipt: LlmReceipt = {
      mode: 'live',
      model,
      seatId: request.seatId,
      action: request.action,
      transport: transport.name,
    };
    this.lastReceipt = receipt;
    return { data, receipt };
  }

  /** Deterministic in-process fixture. Never calls a provider. */
  private mockResponse(context: SeatContext, request: SeatRequest): LLMResponse {
    const player = request.players.find((p) => p.id === context.seatId);
    if (!player) throw new Error(`Unknown seat ${context.seatId}`);

    const action: LLMResponse['action'] = {};

    if (request.action === 'propose') {
      const required = MISSION_SIZES[request.players.length]?.[request.state.round] ?? 2;
      action.propose = aiProposeTeam(request.state, context.seatId, required);
    } else if (request.action === 'vote') {
      action.vote = aiVote(request.state, player, request.state.proposedTeam, context.persona);
    } else if (request.action === 'mission') {
      action.mission = aiPlayCard(request.state, player, context.persona);
    } else {
      action.assassinate = aiAssassinate(request.state, player, request.players, context.persona);
    }

    return {
      thoughts: `[Mock · ${context.persona.name}] 依授權資訊做的決定。`,
      chat: `[Mock · ${context.persona.name}] 這是可辨識的模擬發言，不是真實模型。`,
      action,
    };
  }
}

export const llmManager = new LlmManager();
