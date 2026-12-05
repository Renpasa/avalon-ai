import type { Player } from '../types/avalon';
import type {
  GameState,
  LlmAction,
  LlmMode,
  LlmReceipt,
  PublicClaim,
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

/** Mock lines are prefixed so ChatPanel visibly badges them as simulated. */
const MOCK_CHAT_PREFIX = '[Mock Mode]';

interface MockPersonaLines {
  propose: string;
  voteApprove: string;
  voteReject: string;
  mission: string;
  assassinate: string;
}

/**
 * Persona voice for the deterministic fixture. Every placeholder may only be
 * filled from the frozen public snapshot or from this seat's own action; no
 * line may mention another seat's role, side, trust row, private fact or card.
 */
const MOCK_PERSONA_LINES: Record<string, MockPersonaLines> = {
  bulwark: {
    propose: '先看證據再站邊：我提名 [{team}]。',
    voteApprove: '這份名單目前說得通，我投贊成。',
    voteReject: '證據不足，我投反對。',
    mission: '任務卡我照程序交了，結果讓桌面說話。',
    assassinate: '所有公開線索都指向 {target}，我刺他。',
  },
  ember: {
    propose: '我要帶 [{team}] 上場，這一局就該主動出擊！',
    voteApprove: '衝了，這隊我贊成！',
    voteReject: '這名單我不買帳，反對！',
    mission: '我的牌已經出了，這一手我不多說！',
    assassinate: '就是 {target}，燃起來吧！',
  },
  veil: {
    propose: '我想先試試 [{team}]，也許能看出些什麼。',
    voteApprove: '姑且信一次，我贊成。',
    voteReject: '我保留，投反對。',
    mission: '我把牌放進去了，剩下的看大家怎麼讀。',
    assassinate: '我想 {target} 最像那個人。',
  },
  lynx: {
    propose: '[{team}] 這幾位，我要你們等等表態。',
    voteApprove: '好，我就看你們敢不敢，贊成。',
    voteReject: '這組合有鬼，我反對。',
    mission: '我的牌交了，你們要懷疑就明說。',
    assassinate: '{target}，你藏不住了。',
  },
  abbot: {
    propose: '按秩序來，這一輪由 [{team}] 出任務。',
    voteApprove: '程序上可行，我贊成。',
    voteReject: '秩序上說不通，我反對。',
    mission: '我依職責完成交付，牌面由結算揭曉。',
    assassinate: '依全局推斷，目標是 {target}。',
  },
  jester: {
    propose: '哈，那就 [{team}] 吧，看看誰會心虛。',
    voteApprove: '反正都要輸，不如贊成。',
    voteReject: '這戲碼太假，我反對。',
    mission: '牌我出了，猜猜看？',
    assassinate: '我猜 {target}，賭一把。',
  },
  gale: {
    propose: '快點決定，[{team}]，別再拖了。',
    voteApprove: '別廢話，贊成！',
    voteReject: '不行，反對，換人。',
    mission: '交了，快點結算。',
    assassinate: '{target}，結束這局。',
  },
  oath: {
    propose: '我承諾派 [{team}]，並且為這個名單負責。',
    voteApprove: '我信守判斷，贊成。',
    voteReject: '這違背我的判斷，反對。',
    mission: '我履行了任務義務，牌面由結算揭曉。',
    assassinate: '我指認 {target}，願承擔後果。',
  },
  mask: {
    propose: '[{team}]？先這樣吧，反正總有人會露出破綻。',
    voteApprove: '看起來還行，贊成吧。',
    voteReject: '我突然不太確定，反對。',
    mission: '我出了張牌，信不信隨你。',
    assassinate: '也許是 {target}，誰知道呢。',
  },
  lantern: {
    propose: '我把線索整理了一下，先推 [{team}]。',
    voteApprove: '綜合公開線索，我傾向贊成。',
    voteReject: '線索對不上，我反對。',
    mission: '我把牌交出去了，留個紀錄。',
    assassinate: '線索匯到 {target}，我下這個判斷。',
  },
};

const DEFAULT_MOCK_LINES: MockPersonaLines = {
  propose: '我提名 [{team}]，請大家檢視這個名單。',
  voteApprove: '我對這份名單投下贊成。',
  voteReject: '我對這份名單投下反對。',
  mission: '我的任務卡已提交，結果由結算公布。',
  assassinate: '我懷疑 {target}，因此選擇他。',
};

function namesFor(snapshot: PublicSnapshot, ids: readonly number[]): string {
  return ids
    .map((id) => snapshot.players.find((player) => player.id === id)?.name ?? `玩家 ${id}`)
    .join('、');
}

interface HumanRemark {
  text: string;
  /** True when this is the most recent message of any kind at the table. */
  latest: boolean;
}

/** The human seat is public table identity, not hidden role information. */
function latestHumanRemark(
  chat: readonly { readonly senderId: number | 'system'; readonly text: string }[],
  humanId: number | null
): HumanRemark | null {
  if (humanId === null) return null;

  // Public chat only. Using the live ledger lets a mock seat answer a message
  // the human posted after this simultaneous action window froze; board facts
  // still come strictly from the frozen snapshot.
  for (let index = chat.length - 1; index >= 0; index -= 1) {
    const message = chat[index];
    if (message.senderId !== humanId) continue;
    const text = message.text.trim();
    if (!text) continue;
    return { text, latest: index === chat.length - 1 };
  }

  return null;
}

function clipQuote(text: string): string {
  return text.length > 20 ? `${text.slice(0, 20)}…` : text;
}

/** Latest structured public claim made by the human seat, if any. */
function latestHumanClaim(snapshot: PublicSnapshot, humanId: number | null): PublicClaim | null {
  if (humanId === null) return null;
  const claims = snapshot.publicClaims;
  for (let index = claims.length - 1; index >= 0; index -= 1) {
    if (claims[index].actorId === humanId) return claims[index];
  }
  return null;
}

/**
 * Public acknowledgement of the human's latest structured claim. It only
 * reports this seat's own public trust stance and never names a role or side.
 */
function claimAcknowledgement(
  context: SeatContext,
  claim: PublicClaim,
  targetName: string
): string {
  const verb = claim.kind === 'accuse' ? '公開指控' : '公開辯護';
  if (context.seatId === claim.actorId) return ` 你${verb} ${targetName}，我維持自己的立場。`;
  if (context.seatId === claim.targetId) {
    return ` 你${verb}我，但我不會因此改變對自己的判斷。`;
  }
  const score = context.trust.find((entry) => entry.id === claim.targetId)?.score ?? 0.5;
  if (score <= 0 || score >= 1) {
    return ` 你${verb} ${targetName}，但我對此已有確定判斷，公開表態不會改變它。`;
  }
  const direction = claim.kind === 'accuse' ? '下調' : '上調';
  return ` 你${verb} ${targetName}，我因此把對 ${targetName} 的公開信任${direction}了一點。`;
}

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

    const snapshot = context.public;
    const lines = MOCK_PERSONA_LINES[context.persona.id] ?? DEFAULT_MOCK_LINES;
    const human = snapshot.players.find((player) => !player.isAI);
    const remark = latestHumanRemark(request.state.chatHistory, human?.id ?? null);
    const quote = remark ? clipQuote(remark.text) : '';
    const claim = latestHumanClaim(snapshot, human?.id ?? null);
    const claimTargetName = claim
      ? snapshot.players.find((player) => player.id === claim.targetId)?.name ?? `玩家 ${claim.targetId}`
      : '';
    const claimNote = claim ? claimAcknowledgement(context, claim, claimTargetName) : '';
    const humanTiming = remark?.latest ? '剛剛' : '稍早';
    const roundLabel = `第 ${snapshot.round + 1} 回合`;
    const scoreLine = `目前任務 ${snapshot.goodWins} 成功 / ${snapshot.evilWins} 失敗`;
    const action: LLMResponse['action'] = {};
    let chat: string;

    if (request.action === 'propose') {
      const required = MISSION_SIZES[request.players.length]?.[request.state.round] ?? 2;
      const team = aiProposeTeam(request.state, context.seatId, required);
      action.propose = team;
      const teamNames = namesFor(snapshot, team);
      const humanNote = remark
        ? ` 你${humanTiming}說「${quote}」，我把這句列入組隊考量。`
        : '';
      chat = `${lines.propose.replace('{team}', teamNames)}（${roundLabel}｜${scoreLine}）${humanNote}${claimNote}`;
    } else if (request.action === 'vote') {
      const approve = aiVote(request.state, player, request.state.proposedTeam, context.persona);
      action.vote = approve;
      const stance = approve ? lines.voteApprove : lines.voteReject;
      const teamNames = namesFor(snapshot, snapshot.proposedTeam);
      const humanNote = remark
        ? ` 你${humanTiming}說「${quote}」，我把它視為你對這隊的指控或辯護。`
        : '';
      chat = `${stance} 名單是 [${teamNames}]；目前連續否決 ${snapshot.rejectCount} 次。${humanNote}${claimNote}`;
    } else if (request.action === 'mission') {
      const card = aiPlayCard(request.state, player, context.persona);
      action.mission = card;
      const humanNote = remark ? ` 你${humanTiming}說「${quote}」，我記下了。` : '';
      chat = `${lines.mission}（只說我自己的立場，不代表其他隊員。）${humanNote}`;
    } else {
      const target = aiAssassinate(request.state, player, request.players, context.persona);
      action.assassinate = target;
      const targetName = namesFor(snapshot, [target]);
      const humanNote = remark
        ? ` 你${humanTiming}說「${quote}」，我反而更懷疑 ${targetName}。`
        : '';
      chat = `${lines.assassinate.replace('{target}', targetName)}${humanNote}`;
    }

    return {
      thoughts: `${MOCK_CHAT_PREFIX} ${context.persona.name} 只依公開桌面資訊與本座位授權做出決定。`,
      chat: `${MOCK_CHAT_PREFIX} ${chat}`,
      action,
    };
  }
}

export const llmManager = new LlmManager();
