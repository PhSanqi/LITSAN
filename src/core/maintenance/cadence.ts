import type { DistillationJob } from '../../contracts/distillation.js';
import type { MaintenanceOpportunity, MaintenanceLogEntry, MaintenanceReadonly, MaintenanceCard, MaintenanceCardSet, L2ChunkInput } from '../../contracts/maintenance.js';
import { estimateTokens } from './estimate.js';

/** Count each source once, including coalesced/requeued jobs; only canonical commits count as digestion. */
export function sourceDemand(jobs: readonly MaintenanceReadonly<DistillationJob>[], since: number) {
  const sources = new Map<string, { admitted: number; committed?: number; tokens: number; pending: boolean }>();
  for (const job of jobs.filter(j => j.target === 'l2')) for (const item of job.evidence) {
    if (item.kind !== 'turn' || !item.ref.startsWith('l1:')) continue;
    const tokens = estimateTokens([item.user_text, item.assistant_text, item.tool_summary, item.reasoning_summary, item.content].filter(Boolean).join('\n'));
    const value = sources.get(item.ref) ?? { admitted: Infinity, tokens: 0, pending: false };
    value.admitted = Math.min(value.admitted, Date.parse(job.created_at));
    value.tokens = Math.max(value.tokens, tokens);
    value.pending ||= ['pending', 'leased'].includes(job.status);
    if (job.status === 'completed' && job.result_kind === 'l2' && job.completed_at)
      value.committed = Math.min(value.committed ?? Infinity, Date.parse(job.completed_at));
    sources.set(item.ref, value);
  }
  const values = [...sources.values()], pending = values.filter(v => v.pending && v.committed === undefined);
  return { pending_sources: pending.length, pending_source_tokens: pending.reduce((n, v) => n + v.tokens, 0),
    incoming_sources: values.filter(v => v.admitted > since).length,
    incoming_source_tokens: values.filter(v => v.admitted > since).reduce((n, v) => n + v.tokens, 0),
    committed_sources: values.filter(v => v.committed !== undefined && v.committed > since).length };
}

/** Two passes for new evidence, plus bounded repayment of old debt. Freeze this allowance per user turn. */
export function cadenceAllowance(incomingTokens: number, pendingTokens: number, pendingGroups = 0) {
  const newWork = Math.max(0, incomingTokens), debt = Math.max(0, pendingTokens - newWork);
  const totalTokens = Math.min(32000, Math.max(pendingGroups >= 4 ? 20000 : pendingGroups >= 2 ? 16000 : 12000, Math.ceil((2 * newWork + Math.min(12000, debt / 4) + 4000) / 1000) * 1000));
  return { limit: totalTokens > 20000 ? 8 : totalTokens >= 20000 ? 6 : totalTokens >= 16000 ? 4 : 2, totalTokens, timeMs: totalTokens > 20000 ? 360000 : 240000 };
}

export function cadenceSummary(opportunities: readonly MaintenanceOpportunity[], jobs: readonly MaintenanceReadonly<DistillationJob>[], logs: readonly MaintenanceLogEntry[], now: number) {
  const eligible = opportunities.filter(o => !['setting_off', 'opted_out'].includes(o.reason)).sort((a,b) => a.started_at.localeCompare(b.started_at));
  const recent = eligible.filter(o => Date.parse(o.started_at) >= now - 86400000);
  const window = recent.slice(-20), since = window.length ? Date.parse(window[0]!.started_at) : now - 86400000;
  const sourceSince = window[0]?.source_window_since ? Date.parse(window[0].source_window_since) : since;
  const sources = sourceDemand(jobs, sourceSince), owners = new Set(window.map(o => 'memhub-in-turn:' + o.event_id));
  const activity = logs.filter(l => owners.has(l.harness)), settled = window.filter(o => Date.parse(o.at) <= now - 900000);
  const lastThree = settled.slice(-3), pending = jobs.filter(j => j.target === 'l2' && ['pending','leased'].includes(j.status));
  const commits = jobs.filter(j => j.target === 'l2' && j.status === 'completed' && j.result_kind === 'l2' && Date.parse(j.completed_at ?? '') >= since);
  const stalled = lastThree.length === 3 && lastThree.every(o => o.parent_jobs > 0) &&
    !commits.some(j => Date.parse(j.completed_at!) >= Date.parse(lastThree[0]!.started_at));
  const state = !pending.length ? 'clear' : !window.length ? 'waiting_for_conversation'
    : stalled ? (lastThree.every(o => o.issued === 0) ? 'dispatch_blocked' : 'no_commit_after_opportunities')
    : window.some(o => Date.parse(o.at) > now - 900000) ? 'in_progress' : commits.length ? 'progress_observed' : 'observing';
  return { state, coverage: 'instrumented_litsan_turns_only', observed_since: eligible[0]?.started_at ?? null,
    window_since: new Date(since).toISOString(), source_window_since: new Date(sourceSince).toISOString(), opportunities_24h: recent.length, window_opportunities: window.length,
    issued_cards: activity.filter(l => l.outcome === 'leased').length, accepted_cards: activity.filter(l => l.outcome === 'accepted').length,
    rejected_attempts: activity.filter(l => l.outcome === 'rejected').length,
    committed_l2_revisions: commits.length, ...sources, net_sources: sources.committed_sources - sources.incoming_sources,
    stop_reasons: Object.fromEntries([...new Set(window.map(o => o.reason))].map(reason => [reason, window.filter(o => o.reason === reason).length])),
    oldest_parent_age_h: pending.length ? Math.round((now - Math.min(...pending.map(j => Date.parse(j.created_at)))) / 36000) / 100 : 0 };
}

export const DEFAULT_HOT_WINDOW_DAYS = 14;
export type MaintenanceCardLane = 'all' | 'hot' | 'debt';
export type MaintenanceCardOrder = 'default' | 'hot_first' | 'oldest';

/** Latest real activity timestamp for a card (evidence item time for l2_chunk, fallback to card/set creation). */
export function cardActivityTimestamp(card: MaintenanceCard, sets: readonly MaintenanceCardSet[] = []): number {
  if (card.kind === 'l2_chunk') {
    const items = (card.input as L2ChunkInput | undefined)?.items ?? [];
    let latest = Number.NEGATIVE_INFINITY;
    for (const item of items) {
      const ts = Date.parse(item.timestamp ?? '');
      if (Number.isFinite(ts) && ts > latest) latest = ts;
    }
    if (Number.isFinite(latest)) return latest;
    const set = sets.find(s => s.status === 'open' && s.card_ids.includes(card.card_id));
    const setAt = Date.parse(set?.created_at ?? '');
    if (Number.isFinite(setAt)) return setAt;
  }
  const created = Date.parse(card.created_at);
  return Number.isFinite(created) ? created : 0;
}

export function jobActivityTimestamp(job: MaintenanceReadonly<DistillationJob>): number {
  let latest = Number.NEGATIVE_INFINITY;
  for (const item of job.evidence ?? []) {
    const ts = Date.parse(item.timestamp ?? '');
    if (Number.isFinite(ts) && ts > latest) latest = ts;
  }
  if (Number.isFinite(latest)) return latest;
  const created = Date.parse(job.created_at);
  return Number.isFinite(created) ? created : 0;
}

export function isHotCard(card: MaintenanceCard, now: number, hotWindowDays = DEFAULT_HOT_WINDOW_DAYS, sets: readonly MaintenanceCardSet[] = []): boolean {
  const ts = cardActivityTimestamp(card, sets);
  return Number.isFinite(ts) && now - ts <= hotWindowDays * 86_400_000;
}

export function isHotJob(job: MaintenanceReadonly<DistillationJob>, now: number, hotWindowDays = DEFAULT_HOT_WINDOW_DAYS): boolean {
  const ts = jobActivityTimestamp(job);
  return Number.isFinite(ts) && now - ts <= hotWindowDays * 86_400_000;
}

/** Review first; default retains aged-group precedence, while hot_first prioritizes started sets and newest conversations. */
export function compareL2Completion(a: MaintenanceCard, b: MaintenanceCard, cards: readonly MaintenanceCard[], sets: readonly MaintenanceCardSet[], now: number, order: MaintenanceCardOrder = 'default') {
  if (a.kind !== 'l2_chunk' || b.kind !== 'l2_chunk') return 0;
  const review = Number((b.input as L2ChunkInput).stage === 'review') - Number((a.input as L2ChunkInput).stage === 'review');
  if (review) return review;
  const score = (card: MaintenanceCard) => {
    const set = sets.find(s => s.status === 'open' && s.card_ids.includes(card.card_id));
    const at = Date.parse(set?.created_at ?? card.created_at);
    const setCards = set ? cards.filter(c => set.card_ids.includes(c.card_id)) : [card];
    const remaining = setCards.filter(c => ['pending','leased'].includes(c.status)).length;
    const started = setCards.some(c => c.status === 'accepted');
    const activityAt = Math.max(cardActivityTimestamp(card, sets), ...setCards.map(c => cardActivityTimestamp(c, sets)));
    return { at, remaining, started, activityAt, aged: now - at >= 48 * 3600000 };
  };
  const x = score(a), y = score(b);
  if (order === 'hot_first') {
    return Number(y.started) - Number(x.started) || y.activityAt - x.activityAt || x.remaining - y.remaining || y.at - x.at;
  }
  if (order === 'oldest') {
    return x.activityAt - y.activityAt || x.remaining - y.remaining || x.at - y.at;
  }
  return Number(y.aged) - Number(x.aged) || (x.aged && y.aged ? x.at - y.at : 0) || x.remaining - y.remaining || x.at - y.at;
}
