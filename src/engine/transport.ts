import { GoogleGenerativeAI } from '@google/generative-ai';
import type { LlmRequestPayload } from './llm';

export const LIVE_MODEL = 'gemini-2.5-flash';

/** Provider-facing seam. Tests inject a deterministic spy instead. */
export interface LlmTransport {
  readonly name: string;
  generate(payload: LlmRequestPayload): Promise<string>;
}

export class GoogleTransport implements LlmTransport {
  readonly name = 'google-generative-ai';
  private readonly model;

  constructor(apiKey: string, model = LIVE_MODEL) {
    const genAI = new GoogleGenerativeAI(apiKey);
    this.model = genAI.getGenerativeModel({
      model,
      generationConfig: { responseMimeType: 'application/json' },
    });
  }

  async generate(payload: LlmRequestPayload): Promise<string> {
    const response = await this.model.generateContent([{ text: payload.prompt }]);
    return response.response.text();
  }
}

/**
 * Deterministic transport for tests and evidence. It records the exact
 * provider-bound payload for every seat request so independence can be
 * asserted without network calls.
 */
export class SpyTransport implements LlmTransport {
  readonly name = 'spy';
  readonly requests: LlmRequestPayload[] = [];
  private readonly responder: (payload: LlmRequestPayload) => string;

  constructor(responder?: (payload: LlmRequestPayload) => string) {
    this.responder =
      responder ??
      (() => JSON.stringify({ thoughts: 'spy: deterministic', chat: null, action: {} }));
  }

  async generate(payload: LlmRequestPayload): Promise<string> {
    this.requests.push(payload);
    return this.responder(payload);
  }

  reset(): void {
    this.requests.length = 0;
  }
}
