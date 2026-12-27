import type { ClientProfile } from '../../contracts/maintenance.js';

/** Queue demand sets the allowance; legacy AI availability reports cannot veto the first card. */
export function inlineDispatchBudget(input: {
  profile?: unknown; pending: number; oldestHours: number; usedCards: number; usedTokens: number;
  dailyCardsLeft: number; dailyTokensLeft: number; elapsedMs: number; stopped: boolean;
  allowance?: { limit: number; totalTokens: number; timeMs: number };
}) {
  const p = (input.profile && typeof input.profile === 'object' ? input.profile : {}) as Partial<ClientProfile>;
  const demand = input.pending + input.usedCards;
  // A single source still needs extraction and independent review.
  const limit = input.allowance?.limit ?? (demand >= 8 ? 6 : demand >= 3 || input.oldestHours >= 24 ? 3 : 2);
  const perCard = typeof p.max_card_tokens === 'number' && Number.isFinite(p.max_card_tokens)
    ? Math.max(500, Math.min(8000, Math.trunc(p.max_card_tokens))) : 5000;
  const first = input.usedCards === 0;
  // Review inputs grow; their arrival must not shrink the same turn's total allowance.
  const totalTokens = input.allowance?.totalTokens ?? (limit === 6 ? 20000 : 12000);
  const remainingTokens = Math.max(0, Math.min(totalTokens - input.usedTokens, first ? totalTokens : input.dailyTokensLeft));
  const reason = input.stopped ? 'backoff' : input.usedCards >= limit ? 'turn_cap'
    : !first && input.elapsedMs >= (input.allowance?.timeMs ?? (limit === 6 ? 240000 : limit === 3 ? 180000 : 90000)) ? 'time_budget'
    : !first && (input.dailyCardsLeft <= 0 || input.dailyTokensLeft < 500) ? 'daily_cap'
    : remainingTokens < 500 ? 'token_budget' : 'ready';
  return { limit, totalTokens, maxCardTokens: Math.min(perCard, remainingTokens), reason };
}

/** Completed captures may finish only the short window granted by the server on commit. */
export function inlineMaintenanceTurnEligible(event: { capture_status?: string; provenance?: Record<string, unknown> }, now = Date.now()): boolean {
  const p = event.provenance;
  if (![undefined, 'user'].includes(p?.origin as string | undefined) ||
    ![undefined, 'user_prompt'].includes(p?.trigger as string | undefined)) return false;
  return event.capture_status === 'open' || event.capture_status === 'partial' ||
    event.capture_status === 'complete' && typeof p?.inline_maintenance_until === 'string' && Date.parse(p.inline_maintenance_until) > now;
}
