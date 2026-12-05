export type RulesErrorCode =
  | 'PHASE'
  | 'ACTOR'
  | 'TEAM_SIZE'
  | 'TEAM_DUPLICATE'
  | 'TEAM_UNKNOWN'
  | 'VOTE_MISSING'
  | 'VOTE_UNKNOWN'
  | 'VOTE_INVALID'
  | 'VOTE_DUPLICATE'
  | 'BALLOT_CLOSED'
  | 'CARD_MISSING'
  | 'CARD_UNKNOWN'
  | 'CARD_INVALID'
  | 'CARD_DUPLICATE'
  | 'GOOD_ONLY_SUCCESS'
  | 'CLAIM_INVALID'
  | 'CLAIM_UNKNOWN'
  | 'CLAIM_SELF'
  | 'TARGET_INVALID'
  | 'TARGET_SELF';

/**
 * Deterministic engine rejection. The deterministic engine is the sole rules
 * authority, so every illegal transition or seat submission surfaces here
 * instead of being silently coerced.
 */
export class RulesError extends Error {
  readonly code: RulesErrorCode;

  constructor(code: RulesErrorCode, message: string) {
    super(message);
    this.name = 'RulesError';
    this.code = code;
  }
}
